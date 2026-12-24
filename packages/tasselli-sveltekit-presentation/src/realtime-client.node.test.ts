import { afterEach, assert, beforeEach, test, vi } from 'vitest';
import { AppRequestError } from './client.ts';
import { realtimeConnectionOptions, type RealtimeConnection, type RealtimeHelperOptions } from './realtime-client.ts';

// The waits of the helper while the host's access policy refuses the prepare: minutes, so on fake timers (which the workerd
// run of realtime-client.test.ts lacks).

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
  // Jitter at its middle: a factor of exactly one.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const seconds = (value: number) => vi.advanceTimersByTimeAsync(value * 1000);
const denied = () => new AppRequestError('Authentication.AccessDenied', 'backend', 403);
const unavailable = () => new AppRequestError('Authentication.AccessPolicyUnavailable', 'backend', 503);
const down = () => new AppRequestError('Bff.BackendUnavailable', 'bff', 503);

// A connection whose prepares answer from a script (the last step repeats), and which hides why a start failed, as the end
// of SignalR's own reconnects does.
function open(steps: Array<Error | undefined>, options: Partial<RealtimeHelperOptions> = {}) {
  const prepares: Array<{ verify: boolean; at: number }> = [];
  const seen: string[] = [];
  const started = Date.now();
  const helper = realtimeConnectionOptions('notices', {
    prepare: async (body) => {
      prepares.push({ verify: body.verify === true, at: (Date.now() - started) / 1000 });
      const next = steps.length > 1 ? steps.shift() : steps[0];
      if (next) throw next;
      return { expiresAt: null };
    },
    onReconnected: () => void seen.push('reconnected'),
    onSignedOut: () => void seen.push('signedOut'),
    onFailed: () => void seen.push('failed'),
    ...options,
  });
  const closers: Array<(error?: Error) => void> = [];
  const connection: RealtimeConnection = {
    start: () => helper.accessTokenFactory().then(() => undefined, () => Promise.reject(new Error('The connection failed to start.'))),
    stop: async () => undefined,
    onclose: (callback) => void closers.push(callback),
    onreconnecting: () => undefined,
    onreconnected: () => undefined,
  };
  helper.attach(connection);
  return { helper, connection, prepares, seen, close: () => closers.forEach((callback) => callback(new Error('WebSocket closed with status code: 1006 ().'))) };
}

test('while the access policy refuses the prepare the helper waits longer each time, never gives up and comes back', async () => {
  const refusals = [denied(), unavailable(), denied(), denied(), denied(), denied(), denied()];
  const { connection, prepares, seen, close } = open([undefined, ...refusals, undefined]);
  await connection.start();
  close();
  await seconds(3_600);
  // The first round after the close, then 30 s doubling to 5 minutes; the last one passes.
  assert.deepEqual(prepares.map(({ at }) => at), [0, 2, 32, 92, 212, 452, 752, 1_052, 1_352]);
  assert.isTrue(prepares.slice(1).every(({ verify }) => verify));
  assert.deepEqual(seen, ['reconnected']);
});

test('a refusal uses no round: after it an ordinary failure still has the ones left, and then gives up', async () => {
  const { connection, prepares, seen, close } = open([undefined, denied(), denied(), denied(), denied(), down()]);
  await connection.start();
  close();
  await seconds(3_600);
  // Round one, four refused waits, then rounds two and three.
  assert.deepEqual(prepares.map(({ at }) => at), [0, 2, 32, 92, 212, 452, 462, 492]);
  assert.deepEqual(seen, ['failed']);
});

test('any other 403 or 503 gives up after its rounds, as before', async () => {
  for (const error of [down(), new AppRequestError('Bff.Forbidden', 'bff', 403), new AppRequestError('Authentication.AccessPolicyUnavailable', 'backend', 403)]) {
    const { connection, prepares, seen, close } = open([undefined, error]);
    await connection.start();
    close();
    await seconds(3_600);
    assert.deepEqual([prepares.length, seen], [4, ['failed']], error.code);
  }
});

test('the waits are jittered, start over after a prepare that passed, and end with stop; an empty ladder gives up at once', async () => {
  const again = open([undefined, denied(), denied(), undefined, denied(), denied()]);
  await again.connection.start();
  again.close();
  await seconds(92);
  assert.deepEqual(again.seen, ['reconnected']);
  await seconds(60);
  vi.mocked(Math.random).mockReturnValue(0);
  again.close();
  await seconds(1 + 15);
  assert.strictEqual(again.prepares.length, 6, 'half of 2 seconds, then half of 30');
  assert.isAbove(vi.getTimerCount(), 0);
  await again.helper.stop();
  assert.strictEqual(vi.getTimerCount(), 0, 'stop leaves no timer behind');
  await seconds(3_600);
  assert.strictEqual(again.prepares.length, 6, 'nothing after stop');

  const none = open([undefined, denied()], { restartDelaysMs: [] });
  await none.connection.start();
  await none.connection.start().catch(() => undefined);
  none.close();
  await seconds(3_600);
  assert.deepEqual([none.prepares.length, none.seen], [2, ['failed']]);
});

test('a session that ended while the person was away signs out, and does not wait', async () => {
  const { connection, prepares, seen, close } = open([undefined, denied(), new AppRequestError('Bff.SessionExpired', 'bff', 401)]);
  await connection.start();
  close();
  await seconds(3_600);
  assert.deepEqual([prepares.length, seen], [3, ['signedOut']]);
});
