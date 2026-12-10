// The app's actions (acde.config.jsonc "actions"): what the Dopame system agent and other agents can ask of PeerTube
// (`acdev action peertube <name> '<json>'`). The page answers them with acde:actions handle(); every handler calls
// PeerTube's own REST API (/api/v1/…) on this origin with the token of the person signed in in this window (the client
// keeps it in localStorage: access_token, refresh_token, token_type). No other way in: nobody signed in means
// "not_signed_in", never an anonymous write.
//
// Where it runs (window.__dopameActionsMode, set by the page before this script):
//   - "app" (default): PeerTube's own pages, this file inlined by scripts/head-fixes.ts like the other head fixes. Not
//     in the embed players' pages (/videos/embed/, /video-playlists/embed/) or an <iframe>.
//   - "starting": the "PeerTube is starting" page (src/backend/starting.ts). A call that starts the app lands here
//     (the window opens on this page, PeerTube needs seconds more): the handler waits until PeerTube answers, then
//     runs; the page keeps itself (no location.replace) until no call is running.
//   - "setup": the first-start page (src/setup/index.html): there is no user yet, so every action but get_status
//     answers "not_set_up".
// Arguments are checked against the same input schemas as in acde.config.jsonc (test/actions.test.ts compares them).
// test/actions.test.ts runs this file with a `module` object: it then exports its parts instead of installing anything.
(function () {
  'use strict';

  // --- the input schemas (the same as acde.config.jsonc "actions"[].inputSchema) -----------------------------------
  var VIDEO_REF = { type: 'string', minLength: 1, maxLength: 300,
    description: 'The video: its id, UUID, short UUID, or its watch link (/w/<short UUID>)' };
  var PRIVACY = { type: 'string', enum: ['public', 'unlisted', 'private', 'internal'] };
  var COUNT = { type: 'integer', minimum: 1, maximum: 50, description: 'How many to return (default 10)' };
  // The keys are quoted: acdev's check looks for every declared action's name, as a string, in the built code.
  var SCHEMAS = {
    'get_status': { type: 'object', properties: {}, additionalProperties: false },
    'list_videos': { type: 'object', additionalProperties: false, properties: {
      scope: { type: 'string', enum: ['recent', 'mine'], description: 'recent: the newest published videos of this PeerTube; mine: the signed-in user\'s own videos, every state and privacy (default recent)' },
      count: COUNT,
      start: { type: 'integer', minimum: 0, maximum: 100000, description: 'How many to skip, for the next page (default 0)' } } },
    'search_videos': { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 200, description: 'Words to look for in titles, descriptions and tags' },
      count: COUNT } },
    'get_video': { type: 'object', additionalProperties: false, required: ['video'], properties: { video: VIDEO_REF } },
    'upload_video': { type: 'object', additionalProperties: false, required: ['file'], properties: {
      file: { type: 'string', minLength: 1, maxLength: 1000, description: 'The video file, as a path inside the folder (e.g. "holiday/clip.mp4"); no absolute path, no ".."' },
      folder: { type: 'string', enum: ['videos', 'downloads'], description: 'The user\'s folder the file is in (default videos)' },
      name: { type: 'string', minLength: 3, maxLength: 120, description: 'The title (default: the file name without its extension)' },
      description: { type: 'string', minLength: 3, maxLength: 10000 },
      channel: { type: 'string', minLength: 1, maxLength: 50, description: 'The channel\'s handle or id (default: the user\'s first channel)' },
      privacy: { type: 'string', enum: ['public', 'unlisted', 'private', 'internal'], description: 'Who can see it (default private)' },
      wait: { type: 'boolean', description: 'Wait until the transcoding is done and answer its final state (default true; at most 10 minutes)' } } },
    'list_channels': { type: 'object', additionalProperties: false, properties: {
      scope: { type: 'string', enum: ['mine', 'all'], description: 'mine: the signed-in user\'s channels; all: every channel of this PeerTube (default mine)' },
      count: COUNT } },
    'create_channel': { type: 'object', additionalProperties: false, required: ['name', 'displayName'], properties: {
      name: { type: 'string', minLength: 1, maxLength: 50, pattern: '^[a-z0-9_]+([a-z0-9_.-]+[a-z0-9_]+)?$', description: 'The handle: lower case letters, digits, _ (and . - inside)' },
      displayName: { type: 'string', minLength: 1, maxLength: 120 },
      description: { type: 'string', minLength: 3, maxLength: 1000 } } },
    'list_playlists': { type: 'object', additionalProperties: false, properties: { count: COUNT } },
    'create_playlist': { type: 'object', additionalProperties: false, required: ['name'], properties: {
      name: { type: 'string', minLength: 1, maxLength: 120, description: 'The playlist\'s display name' },
      description: { type: 'string', minLength: 3, maxLength: 1000 },
      privacy: { type: 'string', enum: ['public', 'unlisted', 'private'], description: 'Who can see it (default private)' },
      channel: { type: 'string', minLength: 1, maxLength: 50, description: 'The channel\'s handle or id (needed for a public playlist; default for one: the user\'s first channel)' } } },
    'add_to_playlist': { type: 'object', additionalProperties: false, required: ['playlist', 'video'], properties: {
      playlist: { type: 'string', minLength: 1, maxLength: 300, description: 'The playlist: its id, UUID, short UUID or link (/w/p/<short UUID>)' },
      video: VIDEO_REF } },
    'list_comments': { type: 'object', additionalProperties: false, required: ['video'], properties: { video: VIDEO_REF, count: COUNT } },
    'post_comment': { type: 'object', additionalProperties: false, required: ['video', 'text'], properties: {
      video: VIDEO_REF,
      text: { type: 'string', minLength: 1, maxLength: 10000, description: 'The comment (Markdown)' } } }
  };
  var PRIVACY_ID = { public: 1, unlisted: 2, private: 3, internal: 4 };
  var VIDEO_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mkv: 'video/x-matroska',
    mov: 'video/quicktime', avi: 'video/x-msvideo', flv: 'video/x-flv', mpg: 'video/mpeg', mpeg: 'video/mpeg',
    '3gp': 'video/3gpp', ts: 'video/mp2t', mts: 'video/mp2t', wmv: 'video/x-ms-wmv' };
  var CHUNK = 8 * 1024 * 1024;
  var WAIT_PUBLISHED_MS = 10 * 60 * 1000;
  var WAIT_START_MS = 120 * 1000;

  // --- argument checks ---------------------------------------------------------------------------------------------
  function typeOk(type, v) {
    if (type === 'string') return typeof v === 'string';
    if (type === 'integer') return typeof v === 'number' && Number.isInteger(v);
    if (type === 'boolean') return typeof v === 'boolean';
    if (type === 'object') return v !== null && typeof v === 'object' && !Array.isArray(v);
    return false;
  }
  // The JSON schema keywords these schemas use. Returns null, or what is wrong ("count: at most 50").
  function check(schema, value, path) {
    var at = path || 'arguments';
    if (!typeOk(schema.type, value)) return at + ': must be ' + (schema.type === 'integer' ? 'an integer' : 'a ' + schema.type);
    if (schema.enum && schema.enum.indexOf(value) < 0) return at + ': must be one of ' + schema.enum.join(', ');
    if (schema.type === 'string') {
      var n = Array.from(value).length;
      if (schema.minLength != null && n < schema.minLength) return at + ': at least ' + schema.minLength + ' character(s)';
      if (schema.maxLength != null && n > schema.maxLength) return at + ': at most ' + schema.maxLength + ' characters';
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) return at + ': does not match ' + schema.pattern;
    }
    if (schema.type === 'integer') {
      if (schema.minimum != null && value < schema.minimum) return at + ': at least ' + schema.minimum;
      if (schema.maximum != null && value > schema.maximum) return at + ': at most ' + schema.maximum;
    }
    if (schema.type === 'object') {
      var props = schema.properties || {};
      var req = schema.required || [];
      for (var i = 0; i < req.length; i++) if (value[req[i]] === undefined) return req[i] + ': required';
      for (var k in value) {
        if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
        if (!props[k]) { if (schema.additionalProperties === false) return k + ': unknown argument'; continue; }
        if (value[k] === undefined) continue;
        var e = check(props[k], value[k], k);
        if (e) return e;
      }
    }
    return null;
  }

  // "123", a UUID, a short UUID, or a link whose last part is one of them (/w/abc, /videos/watch/<uuid>, /w/p/abc,
  // http://acde.local/w/abc?start=10). Returns the id or null.
  function refOf(value) {
    var s = String(value).trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
    var id = s.split('/').pop();
    if (/^[0-9]{1,10}$/.test(id)) return id;
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id)) return id.toLowerCase();
    if (/^[1-9A-HJ-NP-Za-km-z]{16,24}$/.test(id)) return id;
    return null;
  }

  // A path inside a folder: relative, "/"-separated, no "." or ".." part, a video file name. Returns the reason or null.
  function badFilePath(p) {
    if (/^[\\/]|^[a-zA-Z]:|^~/.test(p)) return 'file: a path inside the folder, not an absolute one (e.g. "clip.mp4")';
    var parts = p.split('/');
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i] || parts[i] === '.' || parts[i] === '..') return 'file: no empty, "." or ".." part in the path';
      if (/[\u0000-\u001f\\]/.test(parts[i])) return 'file: no control characters or backslashes';
    }
    if (!VIDEO_TYPES[extOf(p)]) return 'file: not a video file (' + Object.keys(VIDEO_TYPES).join(', ') + ')';
    return null;
  }
  function extOf(p) {
    var m = /\.([A-Za-z0-9]+)$/.exec(p);
    return m ? m[1].toLowerCase() : '';
  }
  function baseName(p) { return p.split('/').pop(); }
  function titleOf(p) {
    var t = Array.from(baseName(p).replace(/\.[A-Za-z0-9]+$/, '').replace(/_+/g, ' ').trim()).slice(0, 120).join('').trim();
    return Array.from(t).length >= 3 ? t : ('Video ' + t).trim();
  }

  function fail(code, message) { return { error: { code: code, message: message } }; }
  function ActionFailure(code, message) { this.code = code; this.message = message; }

  // --- PeerTube's API ----------------------------------------------------------------------------------------------
  // env: { fetch, storage (localStorage), mode, fs (a function returning acde:fs's fs), sleep, now }
  function api(env) {
    function tokens() {
      var access = env.storage && env.storage.getItem('access_token');
      return access ? { access: access, refresh: env.storage.getItem('refresh_token'),
        type: env.storage.getItem('token_type') || 'Bearer' } : null;
    }

    async function errorOf(res) {
      var text = '';
      try { text = await res.text(); } catch (e) { /* none */ }
      var body = null;
      try { body = JSON.parse(text); } catch (e) { /* not JSON */ }
      var detail = body && (body.detail || body.error || body.title) || text.slice(0, 200) || res.statusText;
      if (res.status === 401) return new ActionFailure('session_expired', 'The PeerTube sign-in in this app has expired.');
      if (res.status === 404) return new ActionFailure('not_found', 'PeerTube: ' + detail);
      if (res.status === 403) return new ActionFailure('forbidden', 'PeerTube refused: ' + detail);
      if (res.status === 400 || res.status === 409 || res.status === 413 || res.status === 422) return new ActionFailure('rejected', 'PeerTube refused: ' + detail);
      if (res.status === 503) return new ActionFailure('starting', 'PeerTube is starting; try again in a few seconds.');
      return new ActionFailure('peertube_error', 'PeerTube answered ' + res.status + ': ' + detail);
    }

    // Renews the tokens with the refresh token, as the client does, and keeps them in localStorage. Only before
    // PeerTube's client runs in this page (the starting page): the running client keeps the old refresh token in
    // memory, and PeerTube revokes it on renewal, which would sign the window out.
    async function renew(t) {
      if (env.mode !== 'starting' || !t.refresh) return false;
      var client = await env.fetch('/api/v1/oauth-clients/local', { cache: 'no-store' });
      if (!client.ok) return false;
      var c = await client.json();
      var body = new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, response_type: 'code',
        grant_type: 'refresh_token', refresh_token: t.refresh });
      var res = await env.fetch('/api/v1/users/token', { method: 'POST', body: body,
        headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      if (!res.ok) return false;
      var n = await res.json();
      env.storage.setItem('access_token', n.access_token);
      env.storage.setItem('refresh_token', n.refresh_token);
      env.storage.setItem('token_type', n.token_type);
      return true;
    }

    // A request; `auth`: 'required' (nobody signed in: not_signed_in), 'optional' (sent when there is a token) or
    // undefined. `raw`: answer the Response (any status) instead of the JSON.
    async function call(method, path, opts) {
      opts = opts || {};
      var t = opts.auth ? tokens() : null;
      if (opts.auth === 'required' && !t) {
        throw new ActionFailure('not_signed_in', 'Nobody is signed in to PeerTube in this app. Ask the person to sign in in the PeerTube window first.');
      }
      for (var attempt = 0; ; attempt++) {
        var headers = Object.assign({}, opts.headers || {});
        if (t) headers.authorization = t.type + ' ' + t.access;
        var body = opts.body;
        if (opts.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.json); }
        var res = await env.fetch(path, { method: method, headers: headers, body: body, cache: 'no-store', signal: opts.signal });
        if (res.status === 401 && t) {
          if (attempt === 0 && await renew(t)) { t = tokens(); continue; }
          if (opts.auth === 'optional') { t = null; if (attempt < 2) continue; }
          throw new ActionFailure('session_expired', 'The PeerTube sign-in in this app has expired. Ask the person to use the PeerTube window once (it renews its sign-in) or sign in again, then try again.');
        }
        if (opts.raw) return res;
        if (!res.ok) throw await errorOf(res);
        if (res.status === 204) return null;
        return res.json();
      }
    }

    async function me() { return call('GET', '/api/v1/users/me', { auth: 'required' }); }

    function channelOf(user, wanted) {
      var list = user.videoChannels || [];
      if (!list.length) throw new ActionFailure('not_found', 'The user ' + user.username + ' has no channel; create one first (create_channel).');
      if (wanted == null) return list[0];
      var found = list.find(function (c) { return String(c.id) === String(wanted) || c.name === wanted; });
      if (!found) throw new ActionFailure('not_found', 'No channel "' + wanted + '" of ' + user.username + '; theirs: ' + list.map(function (c) { return c.name; }).join(', '));
      return found;
    }

    return { call: call, me: me, tokens: tokens, channelOf: channelOf, errorOf: errorOf };
  }

  // --- what the answers say ----------------------------------------------------------------------------------------
  function videoOut(v, full) {
    var o = {
      id: v.id, uuid: v.uuid, shortUUID: v.shortUUID, name: v.name,
      watchPath: '/w/' + (v.shortUUID || v.uuid),
      channel: v.channel ? { id: v.channel.id, name: v.channel.name, displayName: v.channel.displayName } : undefined,
      account: v.account ? v.account.name : undefined,
      privacy: v.privacy ? v.privacy.label : undefined,
      state: v.state ? v.state.label : undefined,
      published: v.state ? v.state.id === 1 : undefined,
      isLive: v.isLive || undefined,
      duration: v.duration, views: v.views,
      publishedAt: v.publishedAt, createdAt: v.createdAt
    };
    if (full) {
      o.description = v.description;
      o.tags = v.tags;
      o.likes = v.likes;
      o.comments = v.comments;
      o.files = (v.files || []).map(function (f) { return { resolution: f.resolution && f.resolution.label, size: f.size }; });
    }
    return o;
  }
  function playlistOut(p) {
    return { id: p.id, uuid: p.uuid, shortUUID: p.shortUUID, displayName: p.displayName,
      watchPath: '/w/p/' + (p.shortUUID || p.uuid), privacy: p.privacy && p.privacy.label, videos: p.videosLength,
      type: p.type && p.type.label, channel: p.videoChannel ? p.videoChannel.name : null };
  }
  function channelOut(c) {
    return { id: c.id, name: c.name, displayName: c.displayName, description: c.description || undefined,
      owner: c.ownerAccount ? c.ownerAccount.name : undefined };
  }

  // --- the handlers ------------------------------------------------------------------------------------------------
  function handlers(env) {
    var pt = api(env);
    var call = pt.call;

    async function video(ref, signal) {
      var id = refOf(ref);
      if (!id) throw new ActionFailure('invalid_arguments', 'video: not a video id, UUID, short UUID or watch link: ' + ref);
      return call('GET', '/api/v1/videos/' + encodeURIComponent(id), { auth: 'optional', signal: signal });
    }

    // Transcoding jobs of a video (only an administrator may read the job list; others get null).
    async function transcoding(v, signal) {
      try {
        var res = await call('GET', '/api/v1/jobs/active?jobType=video-transcoding&count=100', { auth: 'optional', raw: true, signal: signal });
        if (!res.ok) return null;
        var jobs = ((await res.json()).data || []).filter(function (j) { return j.data && j.data.videoUUID === v.uuid; });
        return { activeJobs: jobs.length, progress: jobs.length ? jobs.map(function (j) { return j.progress || 0; }) : [] };
      } catch (e) { return null; }
    }

    async function waitPublished(v, call0, startPct) {
      var end = env.now() + WAIT_PUBLISHED_MS;
      var shown = startPct; // never goes back when one transcoding job ends and the next starts at 0
      for (;;) {
        var cur = await call('GET', '/api/v1/videos/' + v.uuid, { auth: 'optional', signal: call0.signal });
        var s = cur.state ? cur.state.id : 1;
        // 1 published, 7 transcoding failed, 8 move to file system failed, 5 live ended… anything not "to transcode"
        // (2), "to import" (3), "to move" (6, 9), "to edit" (10) is final.
        if ([2, 3, 6, 9, 10].indexOf(s) < 0) return cur;
        if (env.now() > end) return cur;
        var t = await transcoding(cur, call0.signal);
        var p = t && t.progress.length ? Math.max.apply(null, t.progress) : 0;
        shown = Math.max(shown, Math.min(99, startPct + (100 - startPct) * p / 100));
        call0.progress(shown, 'PeerTube: ' + (cur.state && cur.state.label) + (t && t.progress.length ? ' ' + p + '%' : ''));
        if (call0.signal && call0.signal.aborted) throw new ActionFailure('cancelled', 'cancelled');
        await env.sleep(2000);
      }
    }

    var H = {
      get_status: async function () {
        var cfg = await call('GET', '/api/v1/config');
        var t = pt.tokens();
        var user = null;
        var expired = false;
        if (t) {
          try {
            var u = await pt.me();
            user = { username: u.username, role: u.role && u.role.label, channels: (u.videoChannels || []).map(function (c) { return c.name; }) };
          } catch (e) {
            if (!(e instanceof ActionFailure) || e.code !== 'session_expired') throw e;
            expired = true; // someone is signed in, but their sign-in has to be renewed in the window first
          }
        }
        var out = { state: 'ready', instance: cfg.instance && cfg.instance.name, version: cfg.serverVersion,
          signedIn: !!t, user: user };
        if (expired) {
          out.sessionExpired = true;
          out.hint = 'The sign-in in the PeerTube window has expired: ask the person to use the window once (it renews it) or to sign in again.';
        }
        return out;
      },

      list_videos: async function (a, c) {
        var count = a.count || 10;
        var start = a.start || 0;
        var r = (a.scope || 'recent') === 'mine'
          ? await call('GET', '/api/v1/users/me/videos?sort=-createdAt&count=' + count + '&start=' + start, { auth: 'required', signal: c.signal })
          : await call('GET', '/api/v1/videos?sort=-publishedAt&count=' + count + '&start=' + start, { auth: 'optional', signal: c.signal });
        return { total: r.total, videos: r.data.map(function (v) { return videoOut(v); }) };
      },

      search_videos: async function (a, c) {
        var r = await call('GET', '/api/v1/search/videos?search=' + encodeURIComponent(a.query) + '&count=' + (a.count || 10) + '&sort=-match',
          { auth: 'optional', signal: c.signal });
        return { total: r.total, videos: r.data.map(function (v) { return videoOut(v); }) };
      },

      get_video: async function (a, c) {
        var v = await video(a.video, c.signal);
        var o = videoOut(v, true);
        if (v.state && [2, 3, 6, 9, 10].indexOf(v.state.id) >= 0) o.transcoding = await transcoding(v, c.signal);
        return o;
      },

      upload_video: async function (a, c) {
        var bad = badFilePath(a.file);
        if (bad) throw new ActionFailure('invalid_arguments', bad);
        var folder = a.folder || 'videos';
        var user = await pt.me();
        var channel = pt.channelOf(user, a.channel);
        var fs = await env.fs();
        var st;
        try {
          st = await fs.stat(folder, a.file);
        } catch (e) {
          if (e && e.code === 'ENOENT') throw new ActionFailure('file_not_found', 'No file "' + a.file + '" in the ' + folder + ' folder.');
          throw new ActionFailure('file_error', 'Cannot read "' + a.file + '" in the ' + folder + ' folder: ' + (e && e.message));
        }
        if (st.kind !== 'file') throw new ActionFailure('file_not_found', '"' + a.file + '" in the ' + folder + ' folder is not a file.');
        if (!st.size) throw new ActionFailure('invalid_arguments', '"' + a.file + '" is empty.');
        var wait = a.wait !== false;
        var upPct = wait ? 80 : 100;
        c.progress(0, 'Starting the upload of ' + baseName(a.file));
        var meta = { name: a.name || titleOf(a.file), channelId: channel.id, privacy: PRIVACY_ID[a.privacy || 'private'], filename: baseName(a.file) };
        if (a.description) meta.description = a.description;
        var init = await call('POST', '/api/v1/videos/upload-resumable', { auth: 'required', raw: true, signal: c.signal, json: meta,
          headers: { 'x-upload-content-length': String(st.size), 'x-upload-content-type': VIDEO_TYPES[extOf(a.file)] } });
        if (init.status !== 201) throw await pt.errorOf(init);
        var location = init.headers.get('location') || '';
        var q = location.indexOf('?');
        if (q < 0) throw new ActionFailure('peertube_error', 'PeerTube started no upload session (no Location).');
        var uploadPath = '/api/v1/videos/upload-resumable' + location.slice(q);
        var version = st.version;
        var created = null;
        try {
          for (var offset = 0; offset < st.size;) {
            if (c.signal && c.signal.aborted) throw new ActionFailure('cancelled', 'The upload was cancelled.');
            var part = await fs.readRange(folder, a.file, offset, Math.min(CHUNK, st.size - offset), version ? { ifVersion: version } : undefined);
            var bytes = part.data;
            if (!bytes || !bytes.length) throw new ActionFailure('file_error', 'The file got shorter while it was read.');
            var res = await call('PUT', uploadPath, { auth: 'required', raw: true, body: bytes, signal: c.signal,
              headers: { 'content-type': 'application/octet-stream',
                'content-range': 'bytes ' + offset + '-' + (offset + bytes.length - 1) + '/' + st.size } });
            offset += bytes.length;
            if (res.status === 308 && offset < st.size) {
              c.progress(upPct * offset / st.size, 'Uploaded ' + mb(offset) + ' of ' + mb(st.size));
              continue;
            }
            if (!res.ok) throw await pt.errorOf(res);
            created = (await res.json()).video;
          }
        } catch (e) {
          // Give the session up (PeerTube deletes the partial file); its answer does not matter.
          call('DELETE', uploadPath, { auth: 'required', raw: true }).catch(function () {});
          if (e && e.name === 'AbortError') throw new ActionFailure('cancelled', 'The upload was cancelled.');
          if (e && e.code === 'ECONFLICT') throw new ActionFailure('file_error', 'The file changed while it was uploaded.');
          throw e;
        }
        if (!created) throw new ActionFailure('peertube_error', 'PeerTube did not confirm the upload.');
        c.progress(upPct, 'Uploaded; PeerTube is processing it');
        var v = await call('GET', '/api/v1/videos/' + created.uuid, { auth: 'optional', signal: c.signal });
        if (wait) v = await waitPublished(v, c, upPct);
        return videoOut(v);
      },

      list_channels: async function (a, c) {
        if ((a.scope || 'mine') === 'mine') {
          var u = await pt.me();
          var r = await call('GET', '/api/v1/accounts/' + encodeURIComponent(u.username) + '/video-channels?sort=-createdAt&count=' + (a.count || 10), { auth: 'required', signal: c.signal });
          return { total: r.total, channels: r.data.map(channelOut) };
        }
        var all = await call('GET', '/api/v1/video-channels?sort=-createdAt&count=' + (a.count || 10), { auth: 'optional', signal: c.signal });
        return { total: all.total, channels: all.data.map(channelOut) };
      },

      create_channel: async function (a, c) {
        var body = { name: a.name, displayName: a.displayName };
        if (a.description) body.description = a.description;
        var r = await call('POST', '/api/v1/video-channels', { auth: 'required', json: body, signal: c.signal });
        var ch = await call('GET', '/api/v1/video-channels/' + encodeURIComponent(a.name), { auth: 'optional', signal: c.signal });
        return { id: r.videoChannel.id, name: ch.name, displayName: ch.displayName, path: '/c/' + ch.name };
      },

      list_playlists: async function (a, c) {
        var u = await pt.me();
        var r = await call('GET', '/api/v1/accounts/' + encodeURIComponent(u.username) + '/video-playlists?sort=-createdAt&count=' + (a.count || 10),
          { auth: 'required', signal: c.signal });
        return { total: r.total, playlists: r.data.map(playlistOut) };
      },

      create_playlist: async function (a, c) {
        var privacy = a.privacy || 'private';
        var user = await pt.me();
        var channel = a.channel != null || privacy === 'public' ? pt.channelOf(user, a.channel) : null;
        var form = new FormData();
        form.append('displayName', a.name);
        form.append('privacy', String(PRIVACY_ID[privacy]));
        if (a.description) form.append('description', a.description);
        if (channel) form.append('videoChannelId', String(channel.id));
        var r = await call('POST', '/api/v1/video-playlists', { auth: 'required', body: form, signal: c.signal });
        var p = await call('GET', '/api/v1/video-playlists/' + r.videoPlaylist.uuid, { auth: 'required', signal: c.signal });
        return playlistOut(p);
      },

      add_to_playlist: async function (a, c) {
        var pid = refOf(a.playlist);
        if (!pid) throw new ActionFailure('invalid_arguments', 'playlist: not a playlist id, UUID, short UUID or link: ' + a.playlist);
        var p = await call('GET', '/api/v1/video-playlists/' + encodeURIComponent(pid), { auth: 'required', signal: c.signal });
        var v = await video(a.video, c.signal);
        var r = await call('POST', '/api/v1/video-playlists/' + p.uuid + '/videos', { auth: 'required', json: { videoId: v.id }, signal: c.signal });
        return { playlist: playlistOut(Object.assign({}, p, { videosLength: (p.videosLength || 0) + 1 })), video: videoOut(v),
          elementId: r.videoPlaylistElement && r.videoPlaylistElement.id };
      },

      list_comments: async function (a, c) {
        var v = await video(a.video, c.signal);
        var r = await call('GET', '/api/v1/videos/' + v.uuid + '/comment-threads?sort=-createdAt&count=' + (a.count || 10), { auth: 'optional', signal: c.signal });
        return { total: r.total, video: v.name, comments: r.data.map(function (m) {
          return { id: m.id, text: m.text, account: m.account ? m.account.name + '@' + m.account.host : null,
            createdAt: m.createdAt, replies: m.totalReplies, deleted: m.isDeleted || undefined };
        }) };
      },

      post_comment: async function (a, c) {
        var v = await video(a.video, c.signal);
        var r = await call('POST', '/api/v1/videos/' + v.uuid + '/comment-threads', { auth: 'required', json: { text: a.text }, signal: c.signal });
        return { id: r.comment.id, video: videoOut(v), text: r.comment.text };
      }
    };

    return H;
  }

  function mb(n) { return (n / 1048576).toFixed(1) + ' MB'; }

  // Runs one action: checks the arguments, waits for PeerTube on the starting page, answers {ok, output} or {error}.
  // `call`: acde:actions' call (signal, progress); progress() only counts for longRunning actions, so it is guarded.
  // The handlers count progress in percent; acde:actions takes the part done as a fraction (0 to 1).
  function runner(env) {
    var H = handlers(env);
    var running = 0;
    async function ready(call) {
      if (env.mode !== 'starting') return;
      var end = env.now() + WAIT_START_MS;
      for (var first = true; ; first = false) {
        var res = null;
        try { res = await env.fetch('/api/v1/config', { cache: 'no-store' }); } catch (e) { /* backend restarting */ }
        if (res && res.ok) return;
        if (res && res.status === 409) throw new ActionFailure('not_set_up', NOT_SET_UP);
        if (env.now() > end) throw new ActionFailure('starting', 'PeerTube did not finish starting within ' + WAIT_START_MS / 1000 + ' s; try again later.');
        if (first) call.progress(0, 'PeerTube is starting');
        if (call.signal && call.signal.aborted) throw new ActionFailure('cancelled', 'cancelled');
        await env.sleep(500);
      }
    }
    async function run(name, args, call) {
      var safeCall = {
        signal: call && call.signal,
        progress: function (done, text) { try { if (call && call.progress) call.progress(Math.max(0, Math.min(100, Math.round(done))) / 100, text); } catch (e) { /* not long-running */ } }
      };
      var schema = SCHEMAS[name];
      if (!schema || !H[name]) return fail('no_action', 'PeerTube has no action "' + name + '".');
      var a = args == null ? {} : args;
      var bad = check(schema, a);
      if (bad) return fail('invalid_arguments', bad);
      if (env.mode === 'setup') {
        return name === 'get_status' ? { ok: true, output: { state: 'setup', signedIn: false, user: null } } : fail('not_set_up', NOT_SET_UP);
      }
      running++;
      try {
        await ready(safeCall);
        return { ok: true, output: await H[name](a, safeCall) };
      } catch (e) {
        if (e instanceof ActionFailure) return fail(e.code, e.message);
        if (e && e.name === 'AbortError') return fail('cancelled', 'cancelled');
        return fail('failed', String(e && e.message || e));
      } finally {
        running--;
      }
    }
    return { run: run, busy: function () { return running; } };
  }
  var NOT_SET_UP = 'PeerTube is not set up yet: the person has to choose the administrator password in the PeerTube window first.';

  var parts = { SCHEMAS: SCHEMAS, check: check, refOf: refOf, badFilePath: badFilePath, titleOf: titleOf, runner: runner, videoOut: videoOut };
  if (typeof module === 'object' && module && module.exports) { module.exports = parts; return; }

  // --- in the page -------------------------------------------------------------------------------------------------
  if (!/\bacde\//.test(navigator.userAgent)) return;
  if (window.top !== window || /^\/(videos|video-playlists)\/embed\//.test(location.pathname)) return;
  var nativeFetch = window.fetch.bind(window);
  var storage = null;
  try { storage = window.localStorage; } catch (e) { /* none */ }
  var mode = window.__dopameActionsMode || 'app';
  var fsName = 'acde:fs';
  var fsModule = null;
  var r = runner({
    mode: mode, storage: storage, fetch: nativeFetch,
    fs: function () { return fsModule || (fsModule = import(fsName).then(function (m) { return m.fs; })); },
    sleep: function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); },
    now: function () { return Date.now(); }
  });
  window.__dopameActions = { busy: r.busy };
  var name = 'acde:actions';
  import(name).then(function (m) {
    Object.keys(SCHEMAS).forEach(function (action) {
      m.actions.handle(action, function (args, call) { return r.run(action, args, call); });
    });
  }).catch(function (err) {
    console.warn('[dopame] acde:actions is not available: ' + (err && err.message));
  });
})();
