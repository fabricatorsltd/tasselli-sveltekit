// A TLS front for the browser tests that need the app's public https origin: a write is admitted only with an Origin
// equal to it, and the context cookie is a __Host- Secure cookie. It terminates TLS with a self-signed certificate
// made for this run and forwards every request unchanged to the app, WebSocket upgrades included as raw bytes. For the
// cross-site handshake check it also serves a page of another site (evil.example) and notes what each upgrade carried
// (`GET /__front/upgrades`). Test-only.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [listen, target] = [Number(process.env.FRONT_PORT), Number(process.env.FIXTURE_PORT)];
const directory = mkdtempSync(join(tmpdir(), 'fixture-node-tls-'));
const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=app.example', '-addext', 'subjectAltName=DNS:app.example'], { stdio: 'ignore' });

const upgrades = [];
const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (incoming, outgoing) => {
  if (incoming.url === '/__front/upgrades') return outgoing.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(upgrades));
  // A page of another site that tries to open the app's hub.
  if (incoming.headers.host === 'evil.example' && incoming.url === '/__cross-site') {
    return outgoing
      .writeHead(200, { 'content-type': 'text/html' })
      .end(`<script>const s = new WebSocket('wss://app.example/realtime/notices'); s.onopen = () => (document.title = 'open'); s.onerror = () => (document.title = 'refused');</script>`);
  }
  const forward = request({ host: '127.0.0.1', port: target, method: incoming.method, path: incoming.url, headers: incoming.headers }, (answer) => {
    outgoing.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
    answer.pipe(outgoing);
  });
  forward.on('error', () => outgoing.destroy());
  incoming.pipe(forward);
});
server.on('upgrade', (incoming, socket, head) => {
  upgrades.push({ path: incoming.url, origin: incoming.headers.origin ?? null, contextCookie: /(?:^|;\s*)__Host-app-context=/.test(incoming.headers.cookie ?? '') });
  const upstream = connect(target, '127.0.0.1', () => {
    const lines = [`${incoming.method} ${incoming.url} HTTP/1.1`];
    for (let index = 0; index < incoming.rawHeaders.length; index += 2) lines.push(`${incoming.rawHeaders[index]}: ${incoming.rawHeaders[index + 1]}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  const close = () => {
    socket.destroy();
    upstream.destroy();
  };
  socket.on('error', close);
  upstream.on('error', close);
  socket.on('close', close);
  upstream.on('close', close);
});
server.listen(listen, '127.0.0.1');
