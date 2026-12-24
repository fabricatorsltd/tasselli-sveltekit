import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, assert, test } from 'vitest';
import { nodeHubConnector, websocketAccept } from './node-server.ts';

// The notification stream's Node upstream: openUpstreamSocket's handshake, then client frames over the raw socket,
// against a server that writes frames by hand.

const servers: Server[] = [];
// Upgraded sockets are outside the server's connection tracking.
const upgraded: Socket[] = [];
afterEach(async () => {
  for (const socket of upgraded.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

function serverFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const header = payload.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length]) : Buffer.from([(fin ? 0x80 : 0) | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

// Client frames: masked, as RFC 6455 requires.
function clientFrames(onFrame: (opcode: number, payload: Buffer, masked: boolean) => void) {
  let buffer: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const masked = (buffer[1]! & 0x80) !== 0;
      let length = buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        length = buffer.readUInt16BE(2);
        offset = 4;
      }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length).map((byte, index) => byte ^ mask[index % 4]!));
      onFrame(buffer[0]! & 0x0f, payload, masked);
      buffer = buffer.subarray(offset + 4 + length);
    }
  };
}

async function hub(onSocket: (socket: Socket, frames: Array<[number, string, boolean]>) => void, head: Buffer = Buffer.alloc(0)) {
  const frames: Array<[number, string, boolean]> = [];
  const seen: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on('upgrade', (req, socket: Socket) => {
    seen.push(req.headers);
    upgraded.push(socket);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${websocketAccept(String(req.headers['sec-websocket-key']))}\r\n\r\n`);
    if (head.length) socket.write(head);
    socket.on('data', clientFrames((opcode, payload, masked) => frames.push([opcode, payload.toString('latin1'), masked])));
    onSocket(socket, frames);
  });
  server.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hubs/notifications`, frames, seen };
}

const until = async (check: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  return check();
};

test('the Node connector sends masked text frames, assembles fragments, answers pings and reads the bytes of the 101', async () => {
  let server: Socket | undefined;
  const early = serverFrame(1, Buffer.from('first'));
  const { url, frames, seen } = await hub((socket) => (server = socket), early);
  const answer = await nodeHubConnector()({ url, headers: { Cookie: 'a=1', Origin: 'https://app.example' }, timeoutMs: 2_000 });
  assert.strictEqual(answer.status, 101);
  assert.ok('socket' in answer);
  assert.strictEqual(seen[0]!.cookie, 'a=1');
  const texts: string[] = [];
  answer.socket.onText((text) => texts.push(text));
  answer.socket.send('{"protocol":"json","version":1}\u001e');
  server!.write(Buffer.concat([serverFrame(1, Buffer.from('hel'), false), serverFrame(9, Buffer.from('p')), serverFrame(0, Buffer.from('lo è'))]));
  assert.ok(await until(() => texts.length === 2 && frames.length === 2), JSON.stringify({ texts, frames }));
  assert.deepEqual(texts, ['first', 'hello è']);
  assert.deepEqual(frames[0], [1, '{"protocol":"json","version":1}\u001e', true]);
  assert.deepEqual(frames[1], [10, 'p', true], 'a pong with the ping payload');
  let closed = 0;
  answer.socket.onClose(() => closed++);
  answer.socket.close();
  assert.ok(await until(() => frames.length === 3));
  assert.strictEqual(frames[2]![0], 8);
  assert.strictEqual(closed, 1);
});

test('a binary or masked server frame and a server close end the socket once', async () => {
  for (const frame of [serverFrame(2, Buffer.from('x')), Buffer.from([0x81, 0x81, 1, 2, 3, 4, 5]), serverFrame(8, Buffer.from([3, 232]))]) {
    let server: Socket | undefined;
    const { url } = await hub((socket) => (server = socket));
    const answer = await nodeHubConnector()({ url, headers: {}, timeoutMs: 2_000 });
    assert.ok('socket' in answer);
    let closed = 0;
    answer.socket.onClose(() => closed++);
    server!.write(frame);
    assert.ok(await until(() => closed === 1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(closed, 1);
  }
});

test('a refused handshake answers its status and no socket', async () => {
  const server = createServer((_req, res) => res.writeHead(401).end());
  server.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const answer = await nodeHubConnector()({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hubs/notifications`, headers: {}, timeoutMs: 2_000 });
  assert.deepEqual(answer, { status: 401 });
});

test('a refused handshake answers the access policy code its body names, and its status whatever the body does', async () => {
  const denied = '{"code":"Authentication.AccessDenied","traceId":"a"}';
  const cases: Array<[string, number, (res: ServerResponse) => void, { status: number; code?: string }]> = [
    ['flat', 403, (res) => res.end(denied), { status: 403, code: 'Authentication.AccessDenied' }],
    ['envelope', 503, (res) => res.end('{"isSuccess":false,"error":{"code":"Authentication.AccessPolicyUnavailable"}}'), { status: 503, code: 'Authentication.AccessPolicyUnavailable' }],
    ['split', 403, (res) => (res.write(denied.slice(0, 20)), setTimeout(() => res.end(denied.slice(20)), 30)), { status: 403, code: 'Authentication.AccessDenied' }],
    ['another code', 403, (res) => res.end('{"code":"Authentication.SessionRestricted"}'), { status: 403 }],
    ['the code of the other status', 503, (res) => res.end(denied), { status: 503 }],
    ['a status whose body is not read', 401, (res) => res.end(denied), { status: 401 }],
    ['no body', 403, (res) => res.end(), { status: 403 }],
    ['not JSON', 403, (res) => res.end('<html>'), { status: 403 }],
    ['too large', 403, (res) => res.end(`${denied}${' '.repeat(5_000)}`), { status: 403 }],
    ['cut off', 403, (res) => (res.write(denied), setTimeout(() => res.destroy(), 30)), { status: 403 }],
    // Past the handshake's own limit too: the status had arrived.
    ['stalled', 403, (res) => res.write(denied), { status: 403 }],
  ];
  await Promise.all(
    cases.map(async ([label, status, write, expected]) => {
      const server = createServer((_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.flushHeaders();
        write(res);
      });
      server.listen(0, '127.0.0.1');
      servers.push(server);
      await once(server, 'listening');
      const answer = await nodeHubConnector()({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hubs/notifications`, headers: {}, timeoutMs: 1_000 });
      assert.deepEqual(answer, expected, label);
    }),
  );
});
