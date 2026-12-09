// What requests from the Dopame runtime lack, put back before PeerTube sees them.
import type { Server } from 'node:http';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function fixRuntimeRequests(server: Server): void {
  // Requests reach PeerTube over a unix socket, without a peer address: express's req.ip would be undefined and
  // PeerTube's rate limiters (express-rate-limit) throw ERR_ERL_UNDEFINED_IP_ADDRESS on every request. The runtime
  // on this machine is the only peer: call it loopback (trust_proxy: loopback).
  server.prependListener('connection', (socket: { remoteAddress?: string }) => {
    if (!socket.remoteAddress) {
      Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1', configurable: true });
      Object.defineProperty(socket, 'remoteFamily', { value: 'IPv4', configurable: true });
    }
  });
  // The runtime forwards the page's requests with Host: localhost, while the page's origin (and PeerTube's
  // webserver.hostname) is acde.local. PeerTube compares the two where it matters (the front end's OAuth client,
  // /api/v1/oauth-clients/local, answers 403 otherwise): requests from the runtime get the page's host back.
  server.prependListener('request', req => {
    const host = req.headers.host;
    if (!host || LOCAL_HOST.test(host)) req.headers.host = 'acde.local';
  });
}
