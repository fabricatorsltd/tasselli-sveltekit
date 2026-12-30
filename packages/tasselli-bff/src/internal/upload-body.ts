import { AppError, isAppError } from './app-error.ts';
import { bodyError } from './json-body.ts';

const blockSize = 65_536;
const idleMs = 30_000;
const totalMs = 5 * 60_000;
// A file keeps its part of the memory while it is read, so one that cannot arrive in the 5 minutes ends early: it falls behind
// a quarter of the average speed it needs. For 10 MiB that is about 70 kbit/s, and in proportion less for a smaller file.
// A slow phone that may still finish is let on: only one that would have to become four times faster is not.
const slowest = 4;

const incomplete = () => new AppError('Bff.BodyIncomplete', 400);

export const onWorkers = (): boolean => typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair === 'function';

// Workers alone: the body of a request is a byte stream there and not from the Node adapter, and other runtimes fail a read
// that asks for more than is left (`min`), as the standard says.
function byteReader(body: ReadableStream<Uint8Array>): ReadableStreamBYOBReader | undefined {
  if (!onWorkers()) return undefined;
  try {
    return body.getReader({ mode: 'byob' });
  } catch {
    return undefined;
  }
}

/**
 * The whole body of a request as a `Blob`: at most `declared` bytes, or `maxBytes` when the request declares no length. The
 * bytes go into blocks of one size and no chunk is kept, so a file in tiny chunks costs no more. `arrived` runs with every
 * read that brought bytes. 413 for a body over `maxBytes`, 400 `Bff.BodyIncomplete` for one that stops for 30 seconds, takes over 5
 * minutes or falls far behind the speed that needs, breaks off or does not have the length it declared.
 *
 * A read that fails leaves the rest of the body alone: to cancel it closes the connection on Node, and the browser would
 * never see the answer.
 */
export function readUploadBody(request: Request, maxBytes: number, declared: number | undefined, arrived: () => void): Promise<Blob> {
  const { body, signal } = request;
  if (!body) return Promise.resolve(new Blob([]));
  const limit = declared ?? maxBytes;
  let blocks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let over = false;
  let last = Date.now();
  const begun = last;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const count = (bytes: number) => {
    if (bytes === 0) return;
    size += bytes;
    if (size > limit) throw declared === undefined ? new AppError('Bff.InputTooLarge', 413) : incomplete();
    last = Date.now();
    arrived();
  };
  // A small file takes a small block, and a full one leaves room for the byte that is too much.
  const room = () => new ArrayBuffer(Math.min(blockSize, Math.max(1, limit - size)));

  // The runtime writes straight into the block. A read ends when the block is full (`min`): one for each chunk would leave
  // more to collect than the file itself.
  async function fill(reader: ReadableStreamBYOBReader) {
    let buffer = room();
    let used = 0;
    for (;;) {
      const rest = buffer.byteLength - used;
      const { value, done } = await reader.read(new Uint8Array(buffer, used, rest), { min: rest });
      if (over) return;
      if (value) {
        buffer = value.buffer;
        used += value.byteLength;
        count(value.byteLength);
      }
      if (done || used === buffer.byteLength) {
        if (used > 0) blocks.push(new Uint8Array(buffer, 0, used));
        if (done) return;
        buffer = room();
        used = 0;
      }
    }
  }

  async function copy(reader: ReadableStreamDefaultReader<Uint8Array>) {
    let block: Uint8Array<ArrayBuffer> | undefined;
    let used = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (over) return;
      if (done) break;
      const before = size;
      count(value.byteLength);
      for (let from = 0; from < value.byteLength; ) {
        block ??= new Uint8Array(Math.min(blockSize, limit - before - from));
        const part = value.subarray(from, from + block.byteLength - used);
        block.set(part, used);
        used += part.byteLength;
        from += part.byteLength;
        if (used === block.byteLength) {
          blocks.push(block);
          block = undefined;
          used = 0;
        }
      }
    }
    if (block) blocks.push(block.subarray(0, used));
  }

  const bytes = byteReader(body);
  const reading = bytes ? fill(bytes) : copy(body.getReader());

  // One promise for the whole body: a race for each read would leave a reaction behind each time.
  return new Promise<Blob>((resolve, reject) => {
    const end = () => {
      over = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', leave);
      blocks = [];
    };
    const fail = (error: unknown) => {
      if (over) return;
      end();
      reject(error);
    };
    const leave = () => fail(incomplete());
    const watch = () => {
      // When what has arrived is too little. A block of tolerance, since Workers tells of whole blocks only.
      const tooSlow = begun + Math.max(idleMs, ((size + blockSize) / limit) * slowest * totalMs);
      const left = Math.min(last + idleMs, begun + totalMs, tooSlow) - Date.now();
      if (left <= 0) return fail(incomplete());
      timer = setTimeout(watch, left);
      (timer as { unref?: () => void }).unref?.();
    };
    watch();
    if (signal.aborted) leave();
    else signal.addEventListener('abort', leave, { once: true });
    reading.then(
      () => {
        if (over) return;
        if (declared !== undefined && size !== declared) return fail(incomplete());
        const blob = new Blob(blocks);
        end();
        resolve(blob);
      },
      (error: unknown) => {
        const failure = bodyError(error);
        fail(isAppError(failure) ? failure : incomplete());
      },
    );
  });
}
