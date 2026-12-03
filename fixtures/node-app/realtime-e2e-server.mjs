// The browser tests' app server: the stand-in hub (realtime-hub.mjs) over TLS with a certificate made for this run,
// then the built app through startNodeServer (node server.js), whose backend origin is the hub. Test-only.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHub } from './realtime-hub.mjs';

const directory = mkdtempSync(join(tmpdir(), 'fixture-node-hub-'));
const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
const [hubPort, controlPort] = [Number(process.env.FIXTURE_HUB_PORT), Number(process.env.FIXTURE_HUB_CONTROL_PORT)];
startHub({ key: readFileSync(key), cert: readFileSync(cert), port: hubPort, controlPort });

const app = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, FIXTURE_BACKEND_ORIGIN: `https://127.0.0.1:${hubPort}`, FIXTURE_REALTIME_CA: cert },
  stdio: 'inherit',
});
app.on('exit', (code) => process.exit(code ?? 1));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.kill(signal));
