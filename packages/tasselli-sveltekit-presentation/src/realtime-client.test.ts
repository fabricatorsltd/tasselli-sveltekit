import { assert, test } from 'vitest';
import { realtimeConnectionOptions, type RealtimeConnection, type RealtimeConnectionOptions, type RealtimeLocks, type RealtimePrepare } from './realtime-client.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// One lock manager shared by the tabs of a browser: callbacks of one name run one at a time.
function browserLocks() {
  let running = 0;
  let most = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const locks: RealtimeLocks = {
    request(_name, callback) {
      const run = tail.then(async () => {
        running++;
        most = Math.max(most, running);
        try {
          return await callback();
        } finally {
          running--;
        }
      });
      tail = run.catch(() => undefined);
      return run;
    },
  };
  return { locks, most: () => most };
}

// A HubConnection in miniature: start runs the token factory, stop fires onclose as SignalR does.
function connection(options: RealtimeConnectionOptions, init: { stop?: () => Promise<void> } = {}) {
  const handlers = { close: [] as Array<(error?: Error) => void>, reconnecting: [] as Array<(error?: Error) => void>, reconnected: [] as Array<() => void> };
  const calls: string[] = [];
  const target: RealtimeConnection & { calls: string[]; reconnecting(error: Error): void; close(error?: Error): void } = {
    calls,
    async start() {
      calls.push('start');
      await options.accessTokenFactory();
    },
    stop() {
      calls.push('stop');
      if (init.stop) return init.stop();
      for (const handler of handlers.close) handler();
      return Promise.resolve();
    },
    onclose: (handler) => void handlers.close.push(handler),
    onreconnecting: (handler) => void handlers.reconnecting.push(handler),
    onreconnected: (handler) => void handlers.reconnected.push(handler),
    reconnecting: (error) => handlers.reconnecting.forEach((handler) => handler(error)),
    close: (error) => handlers.close.forEach((handler) => handler(error)),
  };
  options.attach(target);
  return target;
}

function conflict() {
  return Object.assign(new Error('Bff.ContextConflict'), { status: 409 });
}

test('the options: WebSockets only, no negotiate, an empty token, the same-origin hub URL', async () => {
  const options = realtimeConnectionOptions('notices', { prepare: async () => ({ expiresAt: null }) });
  assert.deepEqual([options.url, options.transport, options.skipNegotiation], ['/realtime/notices', 1, true]);
  assert.strictEqual(await options.accessTokenFactory(), '', 'no access_token reaches the URL');
  assert.throws(() => realtimeConnectionOptions('Notices', { prepare: async () => ({ expiresAt: null }) }), TypeError);
});

test('two tabs prepare one at a time through the browser lock', async () => {
  const shared = browserLocks();
  const sent: string[] = [];
  const prepare: RealtimePrepare = async () => {
    sent.push('prepare');
    await sleep(20);
    return { expiresAt: null };
  };
  const first = realtimeConnectionOptions('notices', { prepare, locks: shared.locks });
  const second = realtimeConnectionOptions('notices', { prepare, locks: shared.locks });
  await Promise.all([first.accessTokenFactory(), second.accessTokenFactory(), first.accessTokenFactory()]);
  assert.strictEqual(sent.length, 3);
  assert.strictEqual(shared.most(), 1, 'never two prepares at once');
});

test('a 409 is retried at most twice', async () => {
  let failures = 2;
  const recovering = realtimeConnectionOptions('notices', {
    prepare: async () => {
      if (failures-- > 0) throw conflict();
      return { expiresAt: null };
    },
  });
  assert.strictEqual(await recovering.accessTokenFactory(), '');
  let attempts = 0;
  const stuck = realtimeConnectionOptions('notices', {
    prepare: async () => {
      attempts++;
      throw conflict();
    },
  });
  const error = await stuck.accessTokenFactory().then(() => undefined, (failure: { status?: number }) => failure);
  assert.deepEqual([error?.status, attempts], [409, 3]);
});

test('a 401 from prepare stops the connection without waiting for it and reports signed out once', async () => {
  const signedOut: string[] = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async () => {
      throw Object.assign(new Error('Bff.SessionExpired'), { status: 401 });
    },
    onSignedOut: () => void signedOut.push('signedOut'),
  });
  // stop() of a reconnecting SignalR connection waits for the pending retry: it never settles here.
  const target = connection(options, { stop: () => new Promise(() => undefined) });
  const failed = await Promise.race([options.accessTokenFactory().then(() => 'connected', () => 'refused'), sleep(200).then(() => 'blocked')]);
  assert.strictEqual(failed, 'refused');
  assert.deepEqual(target.calls, ['stop']);
  assert.deepEqual(signedOut, ['signedOut']);
  assert.strictEqual(await options.accessTokenFactory().then(() => 'connected', () => 'refused'), 'refused', 'no prepare after the sign-out');
});

test("the BFF's sign-out close and Tasselli's revocation close stop the connection; other closes verify the next prepare", async () => {
  for (const error of [new Error("WebSocket closed with status code: 1008 (Bff.SignedOut)."), new Error('Server returned an error on close: Connection closed with an error. Authentication.SessionRevoked')]) {
    const signedOut: string[] = [];
    const options = realtimeConnectionOptions('notices', { prepare: async () => ({ expiresAt: null }), onSignedOut: () => void signedOut.push('signedOut') });
    const target = connection(options, { stop: () => new Promise(() => undefined) });
    if (error.message.startsWith('WebSocket')) target.reconnecting(error);
    else target.close(error);
    assert.deepEqual([target.calls, signedOut], [['stop'], ['signedOut']], error.message);
  }

  const bodies: Array<{ verify?: boolean }> = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async (body) => {
      bodies.push(body);
      return { expiresAt: null };
    },
  });
  const target = connection(options);
  await target.start();
  target.reconnecting(new Error('WebSocket closed with status code: 1008 (Bff.SessionChanged).'));
  assert.deepEqual(target.calls, ['start'], 'a sign-in on the same browser is no sign-out: the helper reconnects');
  await options.accessTokenFactory();
  target.reconnecting(new Error('WebSocket closed with status code: 1006 (no reason given).'));
  await options.accessTokenFactory();
  await options.accessTokenFactory();
  assert.deepEqual(bodies, [{}, { verify: true }, { verify: true }, {}], 'only the first prepare after each close it did not start verifies');
});

test('the helper restarts before the expiry, and its own restart is not verified', async () => {
  const bodies: Array<{ verify?: boolean }> = [];
  const reconnected: string[] = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async (body) => {
      bodies.push(body);
      return { expiresAt: Date.now() + 120 };
    },
    renewBeforeMs: 100,
    jitterMs: 10,
    onReconnected: () => void reconnected.push('refetch'),
  });
  const target = connection(options);
  await target.start();
  await sleep(150);
  await options.stop();
  assert.includeOrderedMembers(target.calls, ['start', 'stop', 'start']);
  assert.isAtLeast(bodies.length, 2);
  assert.isTrue(bodies.every((body) => body.verify !== true), 'no verified prepare for its own restart');
  assert.include(reconnected, 'refetch', 'the product refetches after the restart');
});

test('a restart whose start fails is retried with a verified prepare, then reported', async () => {
  const bodies: Array<{ verify?: boolean }> = [];
  let refuse = 0;
  const failed: unknown[] = [];
  const reconnected: string[] = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async (body) => {
      bodies.push(body);
      if (refuse-- > 0) throw Object.assign(new Error('Bff.BackendUnavailable'), { status: 503 });
      return { expiresAt: Date.now() + 100 };
    },
    renewBeforeMs: 100,
    jitterMs: 1,
    restartDelaysMs: [10, 10],
    onFailed: (error) => void failed.push(error),
    onReconnected: () => void reconnected.push('refetch'),
  });
  const target = connection(options);
  await target.start();
  refuse = 2;
  await sleep(120);
  assert.deepEqual(failed, [], 'the second retry started it');
  assert.include(reconnected, 'refetch');
  assert.deepEqual(bodies.slice(1, 4).map((body) => body.verify === true), [false, true, true], 'the retries prove the session');
  await options.stop();

  let first = true;
  const giving = realtimeConnectionOptions('notices', {
    prepare: async () => {
      if (!first) throw Object.assign(new Error('Bff.BackendUnavailable'), { status: 503 });
      first = false;
      return { expiresAt: Date.now() + 100 };
    },
    renewBeforeMs: 100,
    jitterMs: 1,
    restartDelaysMs: [10],
    onFailed: (error) => void failed.push((error as { status?: number }).status),
  });
  const stuck = connection(giving);
  await stuck.start();
  await sleep(80);
  assert.deepEqual(failed, [503], 'reported once the retries ran out');
});

// Tasselli 0.32 ends a revoked session's live connection with a plain Close (no error, no allowReconnect), and the
// SignalR JS client then calls onclose(undefined) and never reconnects by itself.
test('after a plain server close the helper starts again with a verified prepare, and stops when prepare answers 401', async () => {
  for (const [answer, outcome] of [
    ['live', 'reconnected'],
    ['revoked', 'signedOut'],
  ] as const) {
    const bodies: Array<{ verify?: boolean }> = [];
    const seen: string[] = [];
    let calls = 0;
    const options = realtimeConnectionOptions('notices', {
      prepare: async (body) => {
        bodies.push(body);
        if (++calls > 1 && answer === 'revoked') throw Object.assign(new Error('Bff.SessionExpired'), { status: 401 });
        return { expiresAt: null };
      },
      onReconnected: () => void seen.push('reconnected'),
      onSignedOut: () => void seen.push('signedOut'),
      restartDelaysMs: [5],
    });
    const target = connection(options, { stop: () => Promise.resolve() });
    await target.start();
    target.close();
    await sleep(20);
    assert.deepEqual(bodies, [{}, { verify: true }], answer);
    assert.deepEqual(seen, [outcome], answer);
    assert.deepEqual(target.calls, answer === 'live' ? ['start', 'start'] : ['start', 'start', 'stop'], answer);
  }
});

test('a registration close naming Authentication.SessionRevoked stops at once, without a prepare', async () => {
  const bodies: unknown[] = [];
  const seen: string[] = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async (body) => (bodies.push(body), { expiresAt: null }),
    onSignedOut: () => void seen.push('signedOut'),
  });
  const target = connection(options, { stop: () => Promise.resolve() });
  await target.start();
  target.close(new Error("Server returned an error on close: Connection closed with an error. An unexpected error occurred invoking 'OnConnectedAsync' on the server. HubException: Authentication.SessionRevoked"));
  await sleep(20);
  assert.deepEqual([bodies.length, seen, target.calls], [1, ['signedOut'], ['start', 'stop']]);
});

// A connection whose every start the server closes at once: the helper waits longer each round, then gives up.
function closingConnection(options: RealtimeConnectionOptions, closeAfterMs: () => number) {
  const target = connection(options, { stop: () => Promise.resolve() });
  const start = target.start;
  target.start = async () => {
    await start();
    setTimeout(() => target.close(), closeAfterMs());
  };
  return target;
}

test('a server that closes every connection at once meets a growing wait, then onFailed and a stop', async () => {
  const prepared: number[] = [];
  const failed: unknown[] = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async () => (prepared.push(Date.now()), { expiresAt: null }),
    restartDelaysMs: [10, 100, 400],
    onFailed: () => void failed.push('failed'),
  });
  const target = closingConnection(options, () => 0);
  await target.start();
  await sleep(1_200);
  assert.strictEqual(prepared.length, 4, 'the first start and three rounds');
  const gaps = prepared.slice(1).map((at, index) => at - prepared[index]!);
  assert.isTrue(gaps[0]! < gaps[1]! && gaps[1]! < gaps[2]!, `the waits grow: ${gaps.join(', ')}`);
  assert.isAtLeast(gaps[2]!, 200);
  assert.deepEqual(failed, ['failed'], 'reported once, then no more starts');
  assert.strictEqual(target.calls.filter((call) => call === 'stop').length, 1);
});

test('a connection that stayed open resets the wait to its first step', async () => {
  const prepared: number[] = [];
  let lives = [0, 80, 0];
  const options = realtimeConnectionOptions('notices', {
    prepare: async () => (prepared.push(Date.now()), { expiresAt: null }),
    restartDelaysMs: [10, 600],
    stableAfterMs: 50,
    onFailed: () => undefined,
  });
  const target = closingConnection(options, () => lives.shift() ?? 10_000);
  await target.start();
  await sleep(250);
  // First start closed at once (round one, about 10 ms), the second lived 80 ms, past stableAfterMs: the third start
  // again waits the first step, not the 600 ms second one.
  assert.strictEqual(prepared.length, 3, prepared.map((at) => at - prepared[0]!).join(', '));
  assert.isBelow(prepared[2]! - prepared[1]!, 80 + 100);
  lives = [];
  await options.stop();
});

test('stableAfterMs is a finite number of milliseconds, 0 or more', () => {
  for (const stableAfterMs of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    assert.throws(() => realtimeConnectionOptions('notices', { prepare: async () => ({ expiresAt: null }), stableAfterMs }), TypeError);
  }
  assert.doesNotThrow(() => realtimeConnectionOptions('notices', { prepare: async () => ({ expiresAt: null }), stableAfterMs: 0 }));
});

test('stop() during the wait before a start again starts nothing', async () => {
  const failed: unknown[] = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async () => ({ expiresAt: null }),
    restartDelaysMs: [100],
    onFailed: (error) => void failed.push(error),
  });
  const target = connection(options);
  await target.start();
  target.close();
  await sleep(20);
  await options.stop();
  await sleep(200);
  assert.deepEqual(
    target.calls.filter((call) => call === 'start'),
    ['start'],
  );
  assert.deepEqual(failed, []);
});

test('a close with an error after SignalR gave up reconnecting goes through the wait, then a verified prepare', async () => {
  const bodies: Array<{ verify?: boolean }> = [];
  const reconnected: string[] = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async (body) => (bodies.push(body), { expiresAt: null }),
    restartDelaysMs: [60],
    onReconnected: () => void reconnected.push('refetch'),
    onFailed: () => assert.fail('not given up'),
  });
  const target = connection(options);
  await target.start();
  const error = new Error('WebSocket closed with status code: 1006 ().');
  target.reconnecting(error);
  target.close(error);
  await sleep(10);
  assert.strictEqual(bodies.length, 1, 'no start before the wait');
  await sleep(150);
  assert.deepEqual(bodies.slice(1), [{ verify: true }]);
  assert.deepEqual(reconnected, ['refetch']);
  await options.stop();
});
