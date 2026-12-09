// Links to other sites (joinpeertube.org, the docs, links in video descriptions and comments, a channel's support
// links …) open in the system's default browser through the acde:open module (capability openFiles in
// acde.config.jsonc), as in Habitica's patch 0010. Without it the runtime either navigated the app's own window away
// from PeerTube (a link without target) or handed target=_blank links to a browser app, which a session without one
// (a single-app acdev session) refuses: "window.openUrl is not supported in this session".
// Only in the Dopame OS page runtime (user agent "… acde/<version>"); left clicks and middle clicks (auxclick, which
// would ask for a new tab) on such links are taken; clicks a page handler already cancelled, other buttons and
// modifier clicks are left alone. When acde:open is missing or refuses, the link goes to window.open() as before; if
// that throws too, it is logged (a click never ends in an unhandled error).
(function () {
  if (!/\bacde\//.test(navigator.userAgent)) return;
  var nativeOpen = window.open;

  function externalUrl(href) {
    try {
      var u = new URL(String(href), location.href);
      if (u.protocol === 'mailto:') return u.href;
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== location.origin) return u.href;
    } catch (e) { /* not a URL */ }
    return null;
  }

  function openOutside(url) {
    var name = 'acde:open';
    return import(name).then(function (m) { return m.open({ kind: 'open-link', url: url }); })
      .catch(function (err) {
        console.warn('[dopame] acde:open could not open ' + url + ': ' + (err && err.message));
        try {
          nativeOpen.call(window, url, '_blank');
        } catch (e) {
          console.warn('[dopame] window.open could not open ' + url + ': ' + (e && e.message));
        }
      });
  }

  // button 0 comes as 'click', button 1 (middle) as 'auxclick'.
  function onLinkClick(button) {
    return function (event) {
      if (event.defaultPrevented || event.button !== button) return;
      if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
      var a = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!a || a.hasAttribute('download')) return;
      var url = externalUrl(a.href);
      if (!url) return;
      event.preventDefault();
      openOutside(url);
    };
  }
  document.addEventListener('click', onLinkClick(0));
  document.addEventListener('auxclick', onLinkClick(1));

  window.open = function (url) {
    var external = url ? externalUrl(url) : null;
    if (!external) return nativeOpen.apply(window, arguments);
    openOutside(external);
    return null;
  };
})();
