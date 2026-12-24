// A minimal client of SignalR's JSON hub protocol, enough for the notification and presence streams (NT 10.2, RT 2.3):
// the handshake, one invocation and its completion, pushed invocations, pings and the close message. Runtime-neutral: it
// speaks over a message socket that the Workers upstream (fetch with Upgrade) or the Node one (/node-server) provides.

/** A WebSocket to the hub, as text messages. Each listener is registered once. */
export interface HubSocket {
  send(text: string): void;
  close(): void;
  onText(listener: (text: string) => void): void;
  /** Called once, when the socket ends for any reason. */
  onClose(listener: () => void): void;
}

/**
 * How the stream reached the hub: a 101 with its socket, or the status (0: no answer), with the backend's `code` when a
 * refused handshake named one. The stream acts on the access policy's codes only.
 */
export type HubConnectResult = { status: 101; socket: HubSocket } | { status: number; code?: string };

export interface HubConnectRequest {
  /** The absolute hub URL. */
  url: string;
  /** The handshake headers, built by the BFF from scratch. */
  headers: Readonly<Record<string, string>>;
  timeoutMs: number;
}

/** Opens the upstream hub WebSocket; `nodeHubConnector` from `/node-server` is the Node one. */
export type HubConnector = (request: HubConnectRequest) => Promise<HubConnectResult>;

/** How a hub conversation ended or answered: watching, stop for good, or reconnect later. */
export type HubOutcome = 'watching' | 'denied' | 'retry';

const separator = '\u001e';

export interface HubClient {
  /** Runs the handshake and the watch invocation; answers once the completion arrives, the socket ends or the time runs out. */
  watch(timeoutMs: number): Promise<HubOutcome>;
  /** Sends a ping (type 6); the server drops a client that sends nothing for its client timeout (30 s by default). */
  ping(): void;
  /** When the last message arrived from the hub (ms since the epoch). */
  lastSeen(): number;
  close(): void;
}

export interface HubClientOptions {
  messageBytes: number;
  /** The hub method `watch` invokes, with its string arguments: `Watch` and the scope, or the type and id. */
  method: string;
  arguments: readonly string[];
  /** The pushed invocation that carries a notice: `inbox` or `changed`. */
  target: string;
  /** What a refusal's message ends with when it must stop the stream: `Notifications.Denied` or `Presence.Denied`. */
  deniedCode: string;
  /** A pushed invocation that tells the client the hub dropped the watch; the hub has none when it is left out. */
  deniedTarget?: string;
  /** Runs for each pushed notice, its arguments never read (D14: the browser gets no value). */
  pushed: () => void;
  /**
   * Runs once, after `watch` answered `watching`, when the hub closes, sends a close message, sends something malformed
   * or too large, pushes `deniedTarget`, or the socket ends: `denied` for a close message naming `deniedCode` and for
   * `deniedTarget`, else `retry`.
   */
  ended: (outcome: Exclude<HubOutcome, 'watching'>) => void;
}

/** Wraps a socket. */
export function hubClient(socket: HubSocket, options: HubClientOptions): HubClient {
  // A HubException reaches the client as "... HubException: <message>" with detailed errors off.
  const verdict = (error: string): Exclude<HubOutcome, 'watching'> => (error.endsWith(options.deniedCode) ? 'denied' : 'retry');
  let buffered = '';
  let handshaken = false;
  let watching = false;
  let finished = false;
  let seen = Date.now();
  let settle: ((outcome: HubOutcome) => void) | undefined;
  const invocationId = '1';

  const finish = (outcome: Exclude<HubOutcome, 'watching'>) => {
    if (finished) return;
    finished = true;
    if (settle) {
      settle(outcome);
      settle = undefined;
    } else if (watching) {
      options.ended(outcome);
    }
    socket.close();
  };

  const message = (record: string) => {
    let value: unknown;
    try {
      value = JSON.parse(record);
    } catch {
      return finish('retry');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return finish('retry');
    const body = value as { type?: unknown; target?: unknown; invocationId?: unknown; error?: unknown };
    if (!handshaken) {
      // The handshake answer is {} or {"error": ...}.
      if (body.error !== undefined) return finish('retry');
      handshaken = true;
      socket.send(`${JSON.stringify({ type: 1, invocationId, target: options.method, arguments: options.arguments })}${separator}`);
      return;
    }
    if (body.type === 1 && body.target === options.target) {
      if (watching) options.pushed();
      return;
    }
    if (body.type === 1 && options.deniedTarget !== undefined && body.target === options.deniedTarget) return finish('denied');
    if (body.type === 3 && body.invocationId === invocationId && settle) {
      if (typeof body.error === 'string') return finish(verdict(body.error));
      watching = true;
      settle('watching');
      settle = undefined;
      return;
    }
    if (body.type === 7) return finish(typeof body.error === 'string' ? verdict(body.error) : 'retry');
    // Pings (6) and anything else: only the time seen counts.
  };

  socket.onText((text) => {
    if (finished) return;
    seen = Date.now();
    buffered += text;
    if (buffered.length > options.messageBytes) return finish('retry');
    let index: number;
    while (!finished && (index = buffered.indexOf(separator)) >= 0) {
      const record = buffered.slice(0, index);
      buffered = buffered.slice(index + 1);
      message(record);
    }
  });
  socket.onClose(() => finish('retry'));

  return {
    watch(timeoutMs) {
      if (finished) return Promise.resolve('retry');
      return new Promise<HubOutcome>((resolve) => {
        const timer = setTimeout(() => finish('retry'), timeoutMs);
        settle = (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        };
        socket.send(`{"protocol":"json","version":1}${separator}`);
      });
    },
    ping() {
      if (!finished) socket.send(`{"type":6}${separator}`);
    },
    lastSeen: () => seen,
    close() {
      if (finished) return;
      finished = true;
      settle?.('retry');
      settle = undefined;
      socket.close();
    },
  };
}

/** The Workers WebSocket of an upgraded fetch answer, as a HubSocket. A binary message ends it. */
export interface WorkersHubSocketSource {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close' | 'error', listener: () => void): void;
}

export function workersHubSocket(source: WorkersHubSocketSource): HubSocket {
  let closed = false;
  const closeListeners: Array<() => void> = [];
  const ended = () => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener();
  };
  source.accept();
  source.addEventListener('close', ended);
  source.addEventListener('error', ended);
  return {
    send(text) {
      if (!closed && source.readyState === 1) source.send(text);
    },
    close() {
      if (source.readyState === 1) {
        try {
          source.close(1000, 'Bff.StreamEnded');
        } catch {
          // Already closing.
        }
      }
      ended();
    },
    onText(listener) {
      source.addEventListener('message', (event) => {
        if (closed) return;
        if (typeof event.data !== 'string') {
          // The JSON hub protocol is text only.
          try {
            source.close(1003, 'Bff.BinaryRefused');
          } catch {
            // Already closing.
          }
          ended();
          return;
        }
        listener(event.data);
      });
    },
    onClose(listener) {
      closeListeners.push(listener);
      if (closed) listener();
    },
  };
}
