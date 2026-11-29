// A TLS front for the browser tests that need the app's public https origin: a write is admitted only with an Origin
// equal to it, and the context cookie is a __Host- Secure cookie. It terminates TLS with a self-signed certificate
// made for this run and forwards every request unchanged to the app. Test-only.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [listen, target] = [Number(process.env.FRONT_PORT), Number(process.env.FIXTURE_PORT)];
const directory = mkdtempSync(join(tmpdir(), 'fixture-node-tls-'));
const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=app.example', '-addext', 'subjectAltName=DNS:app.example'], { stdio: 'ignore' });

createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (incoming, outgoing) => {
  const forward = request({ host: '127.0.0.1', port: target, method: incoming.method, path: incoming.url, headers: incoming.headers }, (answer) => {
    outgoing.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
    answer.pipe(outgoing);
  });
  forward.on('error', () => outgoing.destroy());
  incoming.pipe(forward);
}).listen(listen, '127.0.0.1');
