import { AppError } from './app-error.ts';
import { withSignal } from './request-signal.ts';

/**
 * The request with its body counted while it is read: past `limit` bytes the read fails with 413 `Bff.InputTooLarge`, and
 * so does the first read of a body that declares more. The rest is left alone: to cancel it would close the connection of
 * some servers before the client sees the answer. `exceeded` tells whether that happened, for a route whose own reader
 * wrapped the error. A GET or HEAD goes on without its body, which only Workers let through: no request can be made with it.
 */
export function limitBody(request: Request, limit: number): { request: Request; exceeded(): boolean } {
  const { body } = request;
  if (!body) return { request, exceeded: () => false };
  if (request.method === 'GET' || request.method === 'HEAD') {
    // `cf` is what Workers know of the connection.
    const { method, headers, signal, cf } = request as Request & { cf?: unknown };
    return { request: withSignal(new Request(request.url, { method, headers, signal, ...(cf === undefined ? {} : { cf }) } as RequestInit), signal), exceeded: () => false };
  }
  const declared = Number(request.headers.get('content-length') ?? 0);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let size = 0;
  let over = false;
  const counted = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (declared <= limit) {
          reader ??= body.getReader();
          const { done, value } = await reader.read();
          if (done) return controller.close();
          size += value.byteLength;
          if (size <= limit) return controller.enqueue(value);
        }
        over = true;
        controller.error(new AppError('Bff.InputTooLarge', 413));
      },
      cancel: (reason) => (reader ?? body).cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { request: new Request(request, { body: counted, duplex: 'half' } as RequestInit), exceeded: () => over };
}
