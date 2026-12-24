/// <reference types="node" />
// The start-up warning of the Node server wrapper when ADDRESS_HEADER is unset and a request comes from a peer that is
// not this machine, or from a proxy on it. Each run is a child process on a stand-in adapter-node build that listens on every interface, and
// the peer is made by connecting to one of this machine's own non-loopback addresses.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assert, test } from 'vitest';

const directory = mkdtempSync(join(tmpdir(), 'kit-node-address-'));
writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
writeFileSync(
  join(directory, 'index.js'),
  `import { createServer } from 'node:http';
import { handler } from './handler.js';
export const server = createServer((req, res) => handler(req, res, () => res.writeHead(404).end()));
server.listen(0, '0.0.0.0', () => console.log('Listening on ' + server.address().port));
`,
);
writeFileSync(join(directory, 'handler.js'), `export const handler = (req, res) => res.writeHead(200).end('page');\n`);
const script = join(directory, 'server.mjs');
writeFileSync(
  script,
  `import { startNodeServer } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'node-server.ts')).href)};
await startNodeServer({ build: ${JSON.stringify(directory)}, realtime: false, envPrefix: process.env.FAKE_PREFIX ?? '' });
console.log('READY');
`,
);

const external = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry !== undefined && entry.family === 'IPv4' && !entry.internal)?.address;

interface Running {
  child: ChildProcess;
  port: number;
  output: () => string;
}

function start(env: Record<string, string> = {}): Promise<Running> {
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  const strip = major === 22 && minor < 18 ? ['--experimental-strip-types'] : [];
  const child = spawn(process.execPath, [...strip, script], { env: { ...process.env, ADDRESS_HEADER: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const port = /Listening on (\d+)/.exec(output)?.[1];
      if (port && output.includes('READY')) {
        clearInterval(timer);
        resolve({ child, port: Number(port), output: () => output });
      }
    }, 20);
    child.once('exit', (code) => {
      clearInterval(timer);
      reject(new Error(`exited ${code}: ${output}`));
    });
  });
}

function get(host: string, port: number, headers: Record<string, string> = {}) {
  return new Promise<number>((resolve, reject) => {
    const request = httpRequest({ host, port, path: '/', method: 'GET', headers }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode!));
    });
    request.on('error', reject);
    request.end();
  });
}

// The child's output reaches this process through a pipe, after the response: wait for it, or for nothing to come.
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
async function until(server: Running, pattern: RegExp) {
  for (let waited = 0; waited < 5_000 && !pattern.test(server.output()); waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
}

const warning = /\[address\] .*ADDRESS_HEADER is not set/;

test('a loopback peer without ADDRESS_HEADER logs nothing', async () => {
  const server = await start();
  try {
    assert.strictEqual(await get('127.0.0.1', server.port), 200);
    assert.strictEqual(await get('127.0.0.1', server.port), 200);
    await settle();
    assert.notMatch(server.output(), warning);
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('a proxy on this machine without ADDRESS_HEADER logs one warning, told by a header it adds or by the host it asks for', async () => {
  for (const headers of [{ 'x-forwarded-for': '203.0.113.9' }, { host: 'app.example' }] as Array<Record<string, string>>) {
    const server = await start();
    try {
      for (const host of ['localhost', 'app.localhost:3000', '[::1]:3000', '127.0.0.1']) assert.strictEqual(await get('127.0.0.1', server.port, { host }), 200);
      await settle();
      assert.notMatch(server.output(), warning, 'a request of this machine');
      assert.strictEqual(await get('127.0.0.1', server.port, headers), 200);
      assert.strictEqual(await get('127.0.0.1', server.port, headers), 200);
      await until(server, warning);
      await settle();
      assert.strictEqual(server.output().match(/\[address\] /g)?.length, 1);
      assert.match(server.output(), /through a proxy on this machine/);
      assert.notMatch(server.output(), /203\.0\.113\.9|app\.example/, 'the warning names no address');
    } finally {
      server.child.kill('SIGKILL');
    }
  }
});

test.skipIf(external === undefined)('the first request from another peer without ADDRESS_HEADER logs one warning and the page still answers', async () => {
  const server = await start();
  try {
    assert.strictEqual(await get(external!, server.port), 200);
    assert.strictEqual(await get(external!, server.port), 200);
    await until(server, warning);
    await settle();
    assert.strictEqual(server.output().match(/\[address\] /g)?.length, 1);
    assert.match(server.output(), warning);
    assert.notInclude(server.output(), external!, 'the warning names no address');
    assert.notInclude(server.output(), 'Without a proxy', 'said over HTTPS only');
  } finally {
    server.child.kill('SIGKILL');
  }
});

test.skipIf(external === undefined)('ADDRESS_HEADER set, even to a header the request lacks, keeps a non-loopback peer quiet', async () => {
  const server = await start({ ADDRESS_HEADER: 'X-Forwarded-For', XFF_DEPTH: '1' });
  try {
    assert.strictEqual(await get(external!, server.port), 200);
    await settle();
    assert.notMatch(server.output(), warning);
  } finally {
    server.child.kill('SIGKILL');
  }
});

test.skipIf(external === undefined)('the warning names the prefixed variable when the build sets an envPrefix', async () => {
  const server = await start({ FAKE_PREFIX: 'APP_' });
  try {
    assert.strictEqual(await get(external!, server.port), 200);
    await until(server, /APP_ADDRESS_HEADER is not set/);
    assert.include(server.output(), 'APP_ADDRESS_HEADER is not set');
  } finally {
    server.child.kill('SIGKILL');
  }
});
