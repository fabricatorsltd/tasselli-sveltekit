import { once } from 'node:events';
import { Agent, createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { getRequest, setResponse } from '@sveltejs/kit/node';
import { afterEach, assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { forwardUpload } from './files.ts';
import { requestEvent } from './testing.ts';
import { createTransport, errorResponse, type TransportOptions } from './transport.ts';

// An upload over real connections: a browser, the BFF behind SvelteKit's own Node adapter code, and a backend.

const MiB = 1_048_576;
const servers: Server[] = [];
// Browsers keep their connections: with `Connection: close` Node would end one while the body still arrives.
const agents: Agent[] = [];
afterEach(() => {
  for (const agent of agents.splice(0)) agent.destroy();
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

async function setup(extra: Partial<TransportOptions> = {}, bodySizeLimit?: number) {
  const received: { headers: IncomingMessage['headers']; body: Buffer }[] = [];
  const started: string[] = [];
  const ended: number[] = [];
  const origin = await listen(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    received.push({ headers: request.headers, body: Buffer.concat(chunks) });
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"id":1}');
  });
  const config = defineBffConfig(() => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en' }));
  const transport = createTransport({
    config,
    routes: [{ method: 'POST', path: /^\/files$/, upload: { types: ['multipart/form-data', 'image/png'], maxBytes: 10 * MiB } }],
    send: () => ({ origin, fetch: (input, init) => fetch(input, init) }),
    ...extra,
  });
  const app = await listen(async (request, response) => {
    const event = Object.assign(requestEvent({ url: 'https://app.example/files', method: 'POST' }), { request: getRequest({ request, response, base: 'https://app.example', bodySizeLimit }) });
    started.push(request.url!);
    const answer = await forwardUpload(transport, event, '/files', async (file) => Response.json((await transport.upstream(event, '/files', { method: 'POST', ...file })).data)).catch((error: unknown) => errorResponse(error, event));
    ended.push(answer.status);
    await setResponse(response, answer);
  });
  return { app, received, started, ended };
}

// A browser that sends as it is told, and says what it got while it was still sending.
function browser(app: string, headers: Record<string, string | number>) {
  const agent = new Agent({ keepAlive: true });
  agents.push(agent);
  const request: ClientRequest = httpRequest(app, { method: 'POST', agent, headers });
  // What the end of the test does to a request that is still open.
  request.on('error', () => undefined);
  const answer = once(request, 'response').then(async ([response]: IncomingMessage[]) => {
    const sending = !request.writableEnded;
    let text = '';
    for await (const chunk of response!) text += chunk;
    return { status: response!.statusCode, code: (JSON.parse(text) as { code?: string }).code, sending };
  });
  return { request, answer };
}

test('a form arrives byte for byte, with its boundary and its length', async () => {
  const { app, received } = await setup();
  const bytes = randomBytes(700_000);
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: 'image/png' }), 'a.png');
  const sent = new Request(app, { method: 'POST', body: form });
  const type = sent.headers.get('content-type')!;
  const raw = Buffer.from(await sent.arrayBuffer());
  const answer = await fetch(app, { method: 'POST', body: raw, headers: { 'content-type': type } });
  assert.deepEqual([answer.status, await answer.json()], [200, { id: 1 }]);
  assert.isTrue(received[0]!.body.equals(raw));
  assert.deepEqual([received[0]!.headers['content-type'], received[0]!.headers['content-length']], [type, String(raw.length)]);
});

test('a browser that leaves half way sends nothing to the backend', async () => {
  const { app, received, ended } = await setup();
  const { request, answer } = browser(app, { 'content-type': 'image/png', 'content-length': 1_000_000 });
  answer.catch(() => undefined);
  request.write(randomBytes(100_000), () => request.destroy());
  await until(() => ended.length);
  assert.deepEqual([ended, received.length], [[400], 0]);
});

test('a refusal reaches a browser that is still sending', async () => {
  const { app, received, started } = await setup({ uploadBudgetBytes: 60 * MiB });
  const png = { 'content-type': 'image/png' };
  const type = browser(app, { 'content-type': 'text/html', 'content-length': MiB });
  type.request.write(randomBytes(100_000));
  assert.deepEqual(await type.answer, { status: 415, code: 'Bff.UnsupportedMediaType', sending: true });

  const long = browser(app, png);
  for (let sent = 0; sent <= 10; sent++) long.request.write(randomBytes(MiB));
  assert.deepEqual(await long.answer, { status: 413, code: 'Bff.InputTooLarge', sending: true }, 'found out while it reads');

  const first = browser(app, png);
  first.request.write(randomBytes(10));
  await until(() => started.length === 3);
  let second = browser(app, { ...png, 'content-length': MiB });
  second.request.write(randomBytes(100_000));
  const refused = await second.answer;
  assert.deepEqual(refused, { status: 429, code: 'Bff.RateLimited', sending: true });
  first.request.end();
  assert.strictEqual((await first.answer).status, 200);
  second = browser(app, { ...png, 'content-length': MiB });
  second.request.end(randomBytes(MiB));
  assert.strictEqual((await second.answer).status, 200);
  assert.deepEqual(received.map(({ body }) => body.length), [10, MiB]);
});

test('a file over BODY_SIZE_LIMIT of the adapter is 413, not an incomplete one', async () => {
  const { app, received } = await setup({}, 1_000);
  for (const headers of [{ 'content-type': 'image/png', 'content-length': 2_000 }, { 'content-type': 'image/png' }] as Record<string, string | number>[]) {
    const { request, answer } = browser(app, headers);
    request.end(randomBytes(2_000));
    const { status, code } = await answer;
    assert.deepEqual([status, code], [413, 'Bff.InputTooLarge']);
  }
  assert.strictEqual(received.length, 0);
});
