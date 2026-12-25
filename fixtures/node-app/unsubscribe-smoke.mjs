// The one-click unsubscribe forwarder on the real adapter-node build (node server.js): a mailbox provider's form POST
// without Origin reaches the stand-in backend over TLS with the BFF secret and the client address and no cookie,
// while the same form POST to any other path is refused by SvelteKit's own check before a hook runs.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const directory = mkdtempSync(join(tmpdir(), 'fixture-node-unsubscribe-'));
const [keyFile, certFile] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });

const seen = [];
const backend = createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { server: 'Kestrel', 'set-cookie': 'backend=1' }).end();
  });
});
backend.listen(0, '127.0.0.1');
await once(backend, 'listening');

const secret = 'fixture-secret-'.padEnd(40, 'x');
const env = {
  ...process.env,
  HOST: '127.0.0.1',
  PORT: '0',
  ORIGIN: 'https://app.example',
  FIXTURE_PUBLIC_ORIGIN: 'https://app.example',
  FIXTURE_BACKEND_ORIGIN: `https://127.0.0.1:${backend.address().port}`,
  FIXTURE_BFF_SECRET: secret,
  FIXTURE_STATE_DIRECTORY: join(directory, 'contexts'),
  FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'),
  FIXTURE_SINGLE_NODE: 'true',
  FIXTURE_REALTIME_CA: certFile,
};
const child = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));
const exit = new Promise((resolve) => child.once('exit', resolve));

function post(base, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, base), { method: 'POST', headers: { host: 'app.example', 'content-type': 'application/x-www-form-urlencoded', cookie: '__Host-app-context=abc', ...headers } }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: text }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

try {
  const base = await new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const match = /Listening on (http:\/\/\S+)/.exec(output);
      if (match) {
        clearInterval(timer);
        // server.js is ready once the realtime probe answered: give it a moment after the listen line.
        setTimeout(() => resolve(match[1]), 300);
      }
    }, 20);
    void exit.then((code) => reject(new Error(`server.js exited ${code}: ${output}`)));
  });
  const token = `u1.${'A'.repeat(35)}.${'b'.repeat(43)}`;

  // Without the forwarder SvelteKit refuses this exact request before any hook (checkOrigin stays on).
  const refused = await post(base, '/api/state', 'List-Unsubscribe=One-Click');
  assert.equal(refused.status, 403, refused.body);
  assert.match(refused.body, /Cross-site POST form submissions are forbidden/);

  const answer = await post(base, `/notifications/unsubscribe/${token}`, 'List-Unsubscribe=One-Click');
  assert.deepEqual([answer.status, answer.body], [200, '']);
  assert.equal(answer.headers['set-cookie'], undefined);
  assert.equal(answer.headers.server, undefined);
  assert.equal(seen.length, 1);
  const forwarded = seen[0];
  assert.deepEqual([forwarded.method, forwarded.url, forwarded.body], ['POST', `/notifications/unsubscribe/${token}`, 'List-Unsubscribe=One-Click']);
  assert.equal(forwarded.headers['x-bff-secret'], secret);
  assert.equal(forwarded.headers['x-bff-client-ip'], '127.0.0.1');
  assert.equal(forwarded.headers['content-type'], 'application/x-www-form-urlencoded');
  for (const name of ['cookie', 'origin', 'x-forwarded-for']) assert.equal(forwarded.headers[name], undefined, name);

  const multipart = await post(base, `/notifications/unsubscribe/${token}`, '--b\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--b--\r\n', { 'content-type': 'multipart/form-data; boundary=b' });
  assert.equal(multipart.status, 200);
  assert.equal(seen.at(-1).headers['content-type'], 'multipart/form-data; boundary=b');
  assert.doesNotMatch(output, new RegExp(token.slice(3, 20)), 'the token is never logged');
  console.log('unsubscribe smoke: a form POST without Origin is forwarded by server.js; SvelteKit refuses it elsewhere');
} finally {
  child.kill('SIGKILL');
  backend.close();
}
