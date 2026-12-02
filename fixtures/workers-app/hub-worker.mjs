// A stand-in Tasselli backend as a Worker behind the realtime fixture's service binding: the browser session routes
// the login needs, and a hub at /hubs/notices that speaks enough of the SignalR JSON protocol for the smoke test (a
// handshake answer, `info` with what the handshake carried, and an echo). Test-only.
const cookie = (name, value) => `__Host-tasselli-${name}=${value}; expires=${new Date(Date.now() + 3_600_000).toUTCString()}; path=/; secure; samesite=lax; httponly`;
const envelope = (value, cookies = []) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const line of cookies) headers.append('set-cookie', line);
  return new Response(JSON.stringify({ isSuccess: true, value, error: null }), { headers });
};
const separator = '\u001e';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const sent = request.headers.get('cookie') ?? '';
    if (url.pathname === '/auth/session/browser/context') {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', cookie('client', 'binding-1'));
      return new Response(JSON.stringify({ csrfToken: 'backend-csrf-1', requestId: 'r'.repeat(43) }), { headers });
    }
    if (url.pathname === '/auth/identity/login/browser/password') {
      const now = Date.now();
      const session = { id: '8f0c1e2a-0000-4000-8000-000000000001', userId: '0f8fad5b-d9cb-469f-a165-70867728950e', authority: 'app', assurance: 1, authenticatedAt: new Date(now).toISOString(), absoluteExpiresAt: new Date(now + 86_400_000).toISOString() };
      return envelope({ status: 'signedIn', session, csrfToken: 'backend-csrf-2' }, [cookie('access', 'a1'), cookie('refresh', 'r1'), cookie('client', 'binding-2')]);
    }
    if (url.pathname === '/auth/session/browser/logout') return new Response(null, { status: 204 });
    if (url.pathname === '/hubs/notices') {
      if (request.headers.get('upgrade') !== 'websocket') return new Response(null, { status: 400 });
      if (!sent.includes('__Host-tasselli-access=a1')) return new Response('Kestrel detail', { status: 401, headers: { server: 'Kestrel' } });
      const info = {
        cookie: sent,
        origin: request.headers.get('origin'),
        secret: request.headers.get('x-bff-secret'),
        extensions: request.headers.get('sec-websocket-extensions'),
        key: request.headers.get('sec-websocket-key'),
        authorization: request.headers.get('authorization'),
      };
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener('message', (event) => {
        const text = String(event.data);
        if (text.startsWith('{"protocol"')) server.send(`{}${separator}`);
        else if (text === 'info') server.send(JSON.stringify(info));
        else server.send(`echo:${text.length}`);
      });
      return new Response(null, { status: 101, webSocket: client, headers: { server: 'Kestrel' } });
    }
    return new Response(null, { status: 404 });
  },
};
