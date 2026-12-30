/**
 * A request made from another one, or from a connection, with the signal of the original: a copy follows it through a weak
 * reference only, so after a garbage collection it no longer aborts when the client disconnects.
 */
export function withSignal(request: Request, signal: AbortSignal): Request {
  if (request.signal !== signal) Object.defineProperty(request, 'signal', { value: signal, configurable: true });
  return request;
}
