export interface CallLimit {
  /** For the fetch: aborts at the time limit and on a browser abort. */
  readonly signal: AbortSignal;
  /** Rejects when `signal` aborts, and stays pending otherwise. */
  readonly aborted: Promise<never>;
  /** True once the time ran out; a browser abort alone leaves it false. */
  timedOut(): boolean;
  /** Gives the call its full time again: a file that streams has it between two chunks. */
  restart(): void;
  /** Ends the call as a browser abort does, for a browser that leaves while it receives a file. */
  abandon(): void;
  /** Clears the timer and the listener. Until then they hold the answer, its body and the headers sent. */
  release(): void;
}

// The time limit of one backend call and, where the route asks for it, the browser's abort. Not `AbortSignal.timeout`:
// that one cannot be cleared, so every finished call would stay in memory until its time limit.
export function callLimit(timeoutMs: number, browser: AbortSignal | undefined): CallLimit {
  const controller = new AbortController();
  let timedOut = false;
  let reject!: (error: unknown) => void;
  const aborted = new Promise<never>((_, fail) => (reject = fail));
  aborted.catch(() => undefined);
  // Rejected before the fetch hears of it, so the call ends with this error and not with the fetch's own.
  const stop = (error: unknown, reason: unknown) => {
    reject(error);
    controller.abort(reason);
  };
  const abandon = () => stop(new DOMException('The request was aborted by the browser.', 'AbortError'), browser?.reason);
  const arm = () => {
    const timer = setTimeout(() => {
      timedOut = true;
      const reason = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      stop(reason, reason);
    }, timeoutMs);
    // On Node a pending call does not keep the process alive; a Workers timer is a number.
    (timer as { unref?: () => void }).unref?.();
    return timer;
  };
  let timer = arm();
  if (browser?.aborted) abandon();
  else browser?.addEventListener('abort', abandon, { once: true });
  return {
    signal: controller.signal,
    aborted,
    timedOut: () => timedOut,
    restart() {
      clearTimeout(timer);
      timer = arm();
    },
    abandon,
    release() {
      clearTimeout(timer);
      browser?.removeEventListener('abort', abandon);
    },
  };
}
