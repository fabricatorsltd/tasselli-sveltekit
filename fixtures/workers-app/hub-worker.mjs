// A stand-in Tasselli backend as a Worker behind the realtime fixture's service binding: the browser session routes
// the login needs, and a hub at /hubs/notices that speaks enough of the SignalR JSON protocol for the smoke test (a
// handshake answer, `info` with what the handshake carried, and an echo), and a notification hub at
// /hubs/notifications that completes Watch and pushes inbox notices. Test-only.
const cookie = (name, value) => `__Host-tasselli-${name}=${value}; expires=${new Date(Date.now() + 3_600_000).toUTCString()}; path=/; secure; samesite=lax; httponly`;
const envelope = (value, cookies = []) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const line of cookies) headers.append('set-cookie', line);
  return new Response(JSON.stringify({ isSuccess: true, value, error: null }), { headers });
};
const separator = '\u001e';
// The notification hub's connections in this isolate: the first one sends two notices and then closes, later ones stay.
let notificationConnections = 0;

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
    if (url.pathname === '/hubs/notifications') {
      if (request.headers.get('upgrade') !== 'websocket') return new Response(null, { status: 400 });
      if (!sent.includes('__Host-tasselli-access=a1')) return new Response(null, { status: 401 });
      const number = ++notificationConnections;
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      const send = (value) => server.send(`${JSON.stringify(value)}${separator}`);
      server.addEventListener('message', (event) => {
        for (const record of String(event.data).split(separator).filter(Boolean)) {
          const message = JSON.parse(record);
          if (message.protocol === 'json') server.send(`{}${separator}`);
          else if (message.type === 1 && message.target === 'Watch') {
            send({ type: 3, invocationId: message.invocationId, result: null });
            setTimeout(() => send({ type: 1, target: 'inbox', arguments: [{ v: 7 }] }), 100);
            if (number === 1) {
              setTimeout(() => send({ type: 1, target: 'inbox', arguments: [{ v: 8 }] }), 300);
              setTimeout(() => server.close(1000, ''), 600);
            }
          }
        }
      });
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response(null, { status: 404 });
  },
};
