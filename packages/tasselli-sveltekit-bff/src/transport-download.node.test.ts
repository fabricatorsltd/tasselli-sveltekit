import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { getRequest, setResponse } from '@sveltejs/kit/node';
import { afterEach, assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { fileResponse } from './files.ts';
import { createHandle } from './hooks.ts';
import { requestEvent } from './testing.ts';
import { createTransport, errorResponse, type UpstreamObservation } from './transport.ts';

// A download over real connections: a backend, the BFF behind SvelteKit's own Node adapter code, and a browser.

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});
async function listen(listener: RequestListener) {
  const server = createServer(listener);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const until = async (check: () => unknown) => {
  for (let turn = 0; turn < 500 && !check(); turn++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.isOk(check(), check.toString());
};

async function setup(backend: RequestListener, timeoutMs = 5_000) {
  const seen: UpstreamObservation[] = [];
  const closed: boolean[] = [];
  const origin = await listen((request, response) => {
    response.on('close', () => closed.push(response.writableFinished));
    backend(request, response);
  });
  const config = defineBffConfig(() => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en' }));
  const transport = createTransport({
    config,
    routes: [{ method: 'GET', path: /^\/file$/, download: true }],
    timeoutMs,
    observe: (observation) => void seen.push(observation),
    send: () => ({ origin, fetch: (input, init) => fetch(input, init) }),
  });
  const handle = createHandle({ config, securityHeaders: { 'Content-Security-Policy': "default-src 'self'" } });
  const app = await listen(async (request, response) => {
    const web = getRequest({ request, response, base: 'https://app.example' });
    const event = requestEvent({ url: web.url, method: web.method, signal: web.signal, headers: { host: 'app.example' } });
    const answer = await handle({
      event,
      resolve: async () => {
        try {
          return fileResponse(await transport.upstream(event, '/file'));
        } catch (error) {
          return errorResponse(error, event);
        }
      },
    });
    setResponse(response, answer);
  });
  return { app, seen, closed, outcomes: () => seen.map(({ outcome }) => outcome) };
}

interface Download {
  answer: IncomingMessage;
  body: () => Buffer;
  /** Whether the file came to its end, once the connection is done with it. */
  complete: Promise<boolean>;
  leave: () => void;
}
const download = (app: string, method = 'GET') =>
  new Promise<Download>((resolve, reject) => {
    const request = httpRequest(app, { method, agent: false }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on('data', (chunk: Buffer) => chunks.push(chunk));
      answer.on('error', () => undefined);
      const complete = new Promise<boolean>((done) => answer.on('close', () => done(answer.complete)));
      resolve({ answer, body: () => Buffer.concat(chunks), complete, leave: () => request.destroy() });
    });
    request.on('error', reject);
    request.end();
  });

test('a large file arrives intact with its length', async () => {
  const bytes = randomBytes(5_000_000);
  const { app, outcomes } = await setup((_request, response) => response.writeHead(200, { 'content-type': 'image/png', 'content-length': bytes.length }).end(bytes));
  const { answer, body, complete } = await download(app);
  assert.isTrue(await complete);
  assert.isTrue(body().equals(bytes));
  assert.deepEqual([answer.headers['content-length'], answer.headers['content-type'], answer.headers['transfer-encoding']], [String(bytes.length), 'image/png', undefined]);
  assert.match(String(answer.headers['content-security-policy']), /; sandbox$/);
  assert.deepEqual(outcomes(), ['ok']);
});

test('a compressed answer arrives unpacked, with no length of the packed one', async () => {
  const bytes = Buffer.from('a,b\n'.repeat(200_000));
  const packed = gzipSync(bytes);
  for (const length of [{}, { 'content-length': packed.length }]) {
    const { app, outcomes } = await setup((_request, response) => response.writeHead(200, { 'content-type': 'text/csv', 'content-encoding': 'gzip', ...length }).end(packed));
    const { answer, body, complete } = await download(app);
    assert.isTrue(await complete);
    assert.isTrue(body().equals(bytes));
    assert.deepEqual([answer.headers['content-length'], answer.headers['content-encoding'], answer.headers['content-type']], [undefined, undefined, 'application/octet-stream']);
    assert.deepEqual(outcomes(), ['ok']);
  }
});

test('a browser that leaves ends the call to the backend, before the file and during it', async () => {
  const slow = await setup((_request, response) => void response.writeHead(200).write('begun'));
  const { leave, body } = await download(slow.app);
  await until(() => body().length);
  leave();
  await until(() => slow.closed.length);
  assert.deepEqual([slow.closed, slow.outcomes()], [[false], ['aborted']]);

  let asked = false;
  const silent = await setup(() => void (asked = true));
  const request = httpRequest(silent.app, { agent: false }).on('error', () => undefined).end();
  await until(() => asked);
  request.destroy();
  await until(() => silent.closed.length && silent.seen.length);
  assert.deepEqual([silent.closed, silent.outcomes()], [[false], ['aborted']]);
});

test('a backend that breaks off breaks the connection, with a length and without one', async () => {
  for (const headers of [{ 'content-length': 100 }, {}]) {
    const { app, outcomes } = await setup((_request, response) => {
      response.writeHead(200, headers).write('half');
      setTimeout(() => response.destroy(), 50);
    });
    const { body, complete } = await download(app);
    assert.isFalse(await complete);
    assert.strictEqual(body().toString(), 'half');
    assert.deepEqual(outcomes(), ['error']);
  }
});

test('a backend that stalls loses the connection to the browser at the time limit', async () => {
  const { app, closed, outcomes } = await setup((_request, response) => void response.writeHead(200).write('half'), 1_000);
  assert.isFalse(await (await download(app)).complete);
  await until(() => closed.length);
  assert.deepEqual([closed, outcomes()], [[false], ['timeout']]);
});

test('a browser that pauses for longer loses the file, and the backend is free at the limit', async () => {
  const { app, closed, outcomes } = await setup((_request, response) => {
    const push = () => {
      while (!response.destroyed && response.write(Buffer.alloc(65_536)));
    };
    response.on('drain', push).writeHead(200);
    push();
  }, 1_000);
  const { answer, complete } = await download(app);
  answer.pause();
  await until(() => closed.length && outcomes().length);
  assert.deepEqual([closed, outcomes()], [[false], ['timeout']]);
  answer.resume();
  assert.isFalse(await complete);
});

test('a HEAD request answers the headers of the file and lets the backend go', async () => {
  const { app, closed, outcomes } = await setup((_request, response) => {
    response.writeHead(200, { 'content-length': 200_000_000 });
    const push = () => {
      while (!response.destroyed && response.write(Buffer.alloc(65_536)));
    };
    response.on('drain', push);
    push();
  });
  const { answer, body, complete } = await download(app, 'HEAD');
  assert.isTrue(await complete);
  assert.deepEqual([answer.statusCode, answer.headers['content-length'], body().length], [200, '200000000', 0]);
  assert.match(String(answer.headers['content-security-policy']), /; sandbox$/);
  await until(() => closed.length);
  assert.deepEqual([closed, outcomes()], [[false], ['aborted']]);
});

test('the backend is asked not to compress, so a file cut short is noticed by its length', async () => {
  const encodings: unknown[] = [];
  const { app } = await setup((request, response) => {
    encodings.push(request.headers['accept-encoding']);
    response.writeHead(200, { 'content-length': 3 }).end('abc');
  });
  const { answer, complete } = await download(app);
  assert.isTrue(await complete);
  assert.deepEqual([encodings, answer.headers['content-length']], [['identity'], '3']);
});
