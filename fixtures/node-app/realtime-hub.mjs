// A stand-in for a Tasselli hub mapped with MapTasselliRealtime, for the browser tests: TLS, a WebSocket handshake
// only for the fixture's signed-in session cookie, and enough of SignalR's JSON hub protocol for @microsoft/signalr
// (the handshake, pings, an `Echo` invocation and a pushed `changed` notice). A plain-HTTP control port lets the test
// publish a notice and read what the hub saw. Test-only.
import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

const separator = '\u001e';
// RFC 6455 section 1.3.
const accept = (key) => createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');

function frame(text) {
  const payload = Buffer.from(text);
  const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

// Client frames are masked; text frames only, the close frame ends the connection.
function reader(onText, onClose) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length).map((byte, index) => byte ^ mask[index % 4]));
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 8) return onClose();
      if (opcode === 1) for (const message of payload.toString().split(separator)) if (message) onText(message);
    }
  };
}

export function startHub({ key, cert, port, controlPort }) {
  const sockets = new Set();
  const seen = [];
  const hub = createHttpsServer({ key, cert }, (_req, res) => res.writeHead(404).end());
  hub.on('upgrade', (req, socket) => {
    socket.on('error', () => undefined);
    seen.push({ url: req.url, origin: req.headers.origin ?? null, cookie: (req.headers.cookie ?? '').includes('__Host-tasselli-access=a1'), authorization: req.headers.authorization ?? null });
    if (req.url !== '/hubs/notices' || !(req.headers.cookie ?? '').includes('__Host-tasselli-access=a1')) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(req.headers['sec-websocket-key'])}\r\n\r\n`);
    let ready = false;
    const send = (message) => socket.writable && socket.write(frame(JSON.stringify(message) + separator));
    const connection = { send: (message) => ready && send(message) };
    sockets.add(connection);
    const ping = setInterval(() => ready && send({ type: 6 }), 5_000);
    const close = () => {
      clearInterval(ping);
      sockets.delete(connection);
      socket.destroy();
    };
    socket.on('close', close);
    socket.on(
      'data',
      reader((text) => {
        const message = JSON.parse(text);
        if (!ready && message.protocol === 'json') {
          ready = true;
          socket.write(frame(`{}${separator}`));
          return;
        }
        if (message.type === 1 && message.target === 'Echo') send({ type: 3, invocationId: message.invocationId, result: `echo:${message.arguments[0]}` });
      }, close),
    );
  });
  hub.listen(port, '127.0.0.1');

  const control = createHttpServer((req, res) => {
    if (req.method === 'POST' && req.url === '/publish') {
      for (const connection of sockets) connection.send({ type: 1, target: 'changed', arguments: [{ eventId: 'e2e-1', type: 'fixture.changed', revision: 1 }] });
      return res.writeHead(204).end();
    }
    if (req.url === '/seen') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ open: sockets.size, handshakes: seen }));
    res.writeHead(404).end();
  });
  control.listen(controlPort, '127.0.0.1');
  return { hub, control };
}
