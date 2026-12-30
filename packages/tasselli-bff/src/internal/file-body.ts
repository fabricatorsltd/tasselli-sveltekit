import { AppError } from './app-error.ts';
import type { CallLimit } from './call-limit.ts';

/** The length of a file as the backend declared it, or null: of a compressed answer it counts other bytes. */
export function fileLength(headers: Headers): number | null {
  const declared = headers.get('content-length');
  return declared !== null && /^[0-9]{1,15}$/.test(declared) && !headers.has('content-encoding') ? Number(declared) : null;
}

/**
 * The body of a download, read from the backend only as fast as the browser takes it. It owns the limit of its call, which
 * starts again with each chunk, so a slow backend, a slow browser and a body nobody reads all end it. `ended` runs once:
 * without a cause when the whole file went through. Any other end fails the stream, so the connection to the browser breaks
 * and half a file never looks complete.
 */
export function fileBody(source: ReadableStream<Uint8Array> | null, length: number | null, limit: CallLimit, ended: ((cause?: unknown) => void) | undefined): ReadableStream<Uint8Array> {
  const reader = source?.getReader();
  let sent = 0;
  let over = false;
  let fail!: (cause: unknown) => void;
  const end = (cause?: unknown) => {
    over = true;
    limit.release();
    ended?.(cause);
  };
  const discard = () => void reader?.cancel().catch(() => undefined);
  const body: UnderlyingDefaultSource<Uint8Array> & { expectedLength?: number } = {
    // Workers sends the Content-Length of a stream only when the stream itself declares it; other runtimes ignore this.
    ...(length === null ? {} : { expectedLength: length }),
    start(controller) {
      fail = (cause) => {
        if (over) return;
        end(cause);
        controller.error(new AppError('Bff.BackendUnavailable', 503));
        discard();
      };
      // One handler for the whole file: a race for each chunk would leave a reaction on this promise each time.
      limit.aborted.catch(fail);
      limit.restart();
    },
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array> | undefined;
      try {
        chunk = await reader?.read();
      } catch (cause) {
        return fail(cause);
      }
      if (over) return;
      sent += chunk?.value?.byteLength ?? 0;
      const last = chunk === undefined || chunk.done;
      // More bytes than declared would run into the next answer of the connection.
      if (length !== null && (sent > length || (last && sent < length))) return fail(new TypeError('The file does not have the length it declared.'));
      if (last) {
        end();
        controller.close();
        return;
      }
      limit.restart();
      controller.enqueue(chunk!.value!);
    },
    cancel() {
      if (over) return;
      limit.abandon();
      end(new DOMException('The browser left the download.', 'AbortError'));
      discard();
    },
  };
  return new ReadableStream(body, { highWaterMark: 0 });
}
