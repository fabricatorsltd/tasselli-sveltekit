import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '../../tasselli-sveltekit-presentation/src/client.js';
import type { CeremonyAuthState } from './ceremony.js';
import { createSessionEndWatch, leftParts, type SessionEndChannel, type SessionEndClient, type SessionEndLocks, type SessionEndView, type SessionEndWatchOptions } from './session-end.js';

const minute = 60_000;
const hour = 60 * minute;
const ada = '0f8fad5b-d9cb-469f-a165-70867728950e';
const grace = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

// The host's clock runs apart from the browser's, which can be wrong by hours and is moved by the tests.
let hostAhead = 0;
let endsAt = 0;
let session: { id: string; userId: string } | null;
let lapsed = false;
let older = false;
let offline = false;
let reads = 0;
let true0 = 0;
const hostNow = () => true0 + performance.now() + slept + hostAhead;
let slept = 0;

function hostState(renew = false): CeremonyAuthState {
  if (!session) return { status: 'anonymous', csrf: 'c' };
  if (lapsed && !renew) return { status: 'unavailable', error: { code: 'Bff.SessionNotRenewed', status: 401 }, csrf: 'c', binding: `b-${session.id}`, serverTime: new Date(hostNow()).toISOString() };
  return {
    status: 'authenticated',
    csrf: 'c',
    binding: `b-${session.id}`,
    identity: {
      userId: session.userId,
      session: { id: session.id, assurance: 'primary', ...(older ? {} : { endsAt: new Date(endsAt).toISOString() }) },
      ...(older ? {} : { serverTime: new Date(hostNow()).toISOString() }),
    },
  } as unknown as CeremonyAuthState;
}

function tab(extra: Partial<SessionEndWatchOptions> = {}, client?: SessionEndClient) {
  let visible = true;
  const listeners = { visible: new Set<() => void>(), focus: new Set<() => void>(), back: new Set<() => void>() };
  const on = (set: Set<() => void>) => (listener: () => void) => (set.add(listener), () => void set.delete(listener));
  const views: SessionEndView[] = [];
  const ends: string[] = [];
  const options = {
    warnAtMs: [2 * minute, 10 * minute],
    onEnd: (reason: string) => ends.push(reason),
    page: { visible: () => visible, onVisible: on(listeners.visible), onFocus: on(listeners.focus), onReturn: on(listeners.back) },
    locks: undefined,
    channel: undefined,
    ...extra,
  };
  const watch = createSessionEndWatch(client ?? { state: async (asked) => {
    expect(asked).toEqual({ renew: false });
    reads += 1;
    if (offline) throw new Error('offline');
    return hostState();
  } }, options, (view) => views.push(view));
  const fire = (set: Set<() => void>) => [...set].forEach((listener) => listener());
  return {
    watch,
    ends,
    view: () => views.at(-1)!,
    stages: () => views.map((view) => view.stage).filter((stage, index, all) => index === 0 || stage !== all[index - 1]),
    show: () => ((visible = true), fire(listeners.visible)),
    hide: () => void (visible = false),
    focus: () => fire(listeners.focus),
    back: () => fire(listeners.back),
  };
}

// The BroadcastChannel of one browser.
function channels() {
  const open = new Set<SessionEndChannel>();
  return (): SessionEndChannel => {
    const mine: SessionEndChannel = {
      onmessage: null,
      close: () => void open.delete(mine),
      postMessage: (data) => {
        for (const other of open) if (other !== mine) queueMicrotask(() => other.onmessage?.({ data: structuredClone(data) } as MessageEvent));
      },
    };
    open.add(mine);
    return mine;
  };
}

// A client whose answers the test gives by hand, in the order of the questions.
function byHand() {
  const asked: ((answer: CeremonyAuthState) => void)[] = [];
  return { asked, client: { state: () => new Promise<CeremonyAuthState>((resolve) => asked.push(resolve)) } };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  true0 = Date.now() - performance.now();
  hostAhead = 0;
  slept = 0;
  endsAt = hostNow() + hour;
  session = { id: 's1', userId: ada };
  lapsed = older = offline = false;
  reads = 0;
});
afterEach(() => vi.useRealTimers());

describe('the session end watch', () => {
  it('warns at each threshold and says when the time is up, with a read before each and none after', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    const stop = page.watch.start();
    await pass(49 * minute);
    expect([page.view().stage, reads]).toEqual([undefined, 0]);
    await pass(1.1 * minute);
    expect(page.view()).toMatchObject({ stage: 10 * minute, urgent: false, said: 1 });
    expect(reads).toBe(1);
    await pass(8 * minute);
    expect(page.view()).toMatchObject({ stage: 2 * minute, urgent: true, said: 2 });
    await pass(2 * minute);
    expect(page.view()).toMatchObject({ stage: 'time', urgent: true, said: 3 });
    expect(page.ends).toEqual(['time']);
    const before = reads;
    await pass(5 * hour);
    expect(reads).toBe(before);
    stop();
  });

  it('counts by the host\'s clock when the one of the computer is hours wrong', async () => {
    for (const wrong of [-7 * hour, 7 * hour]) {
      hostAhead = wrong;
      endsAt = hostNow() + hour;
      const page = tab();
      page.watch.observe(hostState(true));
      const stop = page.watch.start();
      await pass(45 * minute);
      expect(page.view().stage).toBeUndefined();
      await pass(6 * minute);
      expect(page.view().stage).toBe(10 * minute);
      expect(page.view().leftMs).toBeGreaterThan(8.9 * minute);
      expect(page.view().leftMs).toBeLessThanOrEqual(10 * minute);
      stop();
    }
  });

  it('is right after the clock of the computer was set back, or forward', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    vi.setSystemTime(Date.now() - 3 * hour);
    await pass(51 * minute);
    expect(page.view().stage).toBe(10 * minute);
    vi.setSystemTime(Date.now() + 30 * hour);
    await pass(minute);
    expect(page.view().stage).toBe(10 * minute);
    expect(page.ends).toEqual([]);
  });

  it('works for an end past the 32-bit limit of a timer', async () => {
    endsAt = hostNow() + 40 * 24 * hour;
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(hour);
    expect([page.view().stage, reads]).toEqual([undefined, 0]);
    expect(timers.mock.calls.length).toBeLessThan(65);
    slept = 40 * 24 * hour - 70 * minute;
    vi.setSystemTime(Date.now() + slept);
    await pass(1.1 * minute);
    expect(page.view().stage).toBe(10 * minute);
    expect(Math.max(...timers.mock.calls.map(([, ms]) => ms ?? 0))).toBeLessThanOrEqual(minute);
    timers.mockRestore();
  });

  it('reads again after the computer slept, when performance.now() stood still, and announces only the nearest stage', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(minute / 2);
    slept = 57.8 * minute;
    vi.setSystemTime(Date.now() + slept);
    await pass(minute);
    expect(reads).toBeGreaterThan(0);
    expect(page.view()).toMatchObject({ stage: 2 * minute, said: 1 });
    expect(page.stages()).toEqual([undefined, 2 * minute]);
  });

  it('goes on with the last good data when a read fails', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    offline = true;
    await pass(50.2 * minute);
    expect(page.view()).toMatchObject({ stage: 10 * minute, said: 1 });
    await pass(10 * minute);
    expect(page.view().stage).toBe('time');
  });

  it('without the network trusts the clock that ran longer: one was set back, or one stood still during sleep', async () => {
    offline = true;
    for (const change of [-3 * hour, 51 * minute]) {
      const page = tab();
      const stop = page.watch.start();
      page.watch.observe(hostState(true));
      vi.setSystemTime(Date.now() + change);
      await pass(change < 0 ? 51 * minute : minute + 1_000);
      expect(page.view().stage).toBe(10 * minute);
      stop();
      slept += Math.max(0, change);
      endsAt = hostNow() + hour;
    }
  });

  it('takes the time of the BFF when the access credential lapsed, and tells a new sign-in from the binding', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    lapsed = true;
    await pass(50.2 * minute);
    expect(page.view().stage).toBe(10 * minute);
    session = { id: 's2', userId: ada };
    page.show();
    await pass(0);
    expect(page.view().stage).toBeUndefined();
    expect(page.ends).toEqual([]);
    // Nothing says yet when the new session ends: it asks again, now and then, until an answer does.
    lapsed = false;
    endsAt = hostNow() + 9 * minute;
    await pass(6 * minute);
    expect(page.view().stage).toBe(10 * minute);
  });

  it('shows nothing and reads nothing for a host that does not say when the session ends, or when nobody is signed in', async () => {
    older = true;
    for (const known of [hostState(true), { status: 'anonymous', csrf: 'c' } as CeremonyAuthState]) {
      const page = tab();
      page.watch.observe(known);
      page.watch.start();
      await pass(3 * hour);
      page.show();
      page.focus();
      page.back();
      await pass(minute);
      expect([page.stages(), reads, page.ends]).toEqual([[undefined], 0, []]);
    }
  });

  it('reads again when the page is shown, focused or back on the network, one time for events that come together', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    for (const [index, event] of [page.show, page.focus, page.back].entries()) {
      await pass(40_000);
      event();
      page.focus();
      await pass(0);
      page.show();
      await pass(0);
      expect(reads).toBe(index + 1);
    }
  });

  it('does not read while hidden, and announces the stage once the page is shown', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    page.hide();
    await pass(55 * minute);
    expect([page.view().stage, reads]).toEqual([undefined, 0]);
    page.show();
    await pass(0);
    expect(page.view()).toMatchObject({ stage: 10 * minute, said: 1 });
    page.hide();
    await pass(6 * minute);
    expect(page.view()).toMatchObject({ stage: 'time', said: 1 });
    expect(page.ends).toEqual(['time']);
    page.show();
    await pass(0);
    expect(page.view()).toMatchObject({ stage: 'time', said: 2 });
  });

  it('stays closed until the next stage', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(51 * minute);
    page.watch.dismiss();
    expect(page.view().stage).toBeUndefined();
    await pass(5 * minute);
    expect(page.view().stage).toBeUndefined();
    await pass(3 * minute);
    expect(page.view()).toMatchObject({ stage: 2 * minute, said: 2 });
  });

  it('goes away with a new sign-in of the person, also after the end, and warns again for the new session', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(61 * minute);
    expect(page.view().stage).toBe('time');
    session = { id: 's2', userId: ada };
    endsAt = hostNow() + hour;
    page.focus();
    await pass(0);
    expect(page.view().stage).toBeUndefined();
    await pass(51 * minute);
    expect(page.view().stage).toBe(10 * minute);
    await pass(10 * minute);
    expect(page.ends).toEqual(['time', 'time']);
  });

  it('says that the session was closed, and that another person signed in', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(10 * minute);
    session = null;
    page.focus();
    await pass(0);
    expect(page.view().stage).toBe('signedOut');
    session = { id: 's9', userId: grace };
    await pass(10_000);
    page.focus();
    await pass(0);
    expect(page.view().stage).toBe('otherPerson');
    // The page has something else to do for another person, whatever ended before.
    expect(page.ends).toEqual(['signedOut', 'otherPerson']);
    session = { id: 's10', userId: ada };
    await pass(10_000);
    page.focus();
    await pass(0);
    expect(page.view().stage).toBeUndefined();
  });

  it('two tabs share one read and learn of a sign-in and a sign-out without asking', async () => {
    const channel = channels();
    let held: Promise<unknown> = Promise.resolve();
    const locks: SessionEndLocks = {
      request(_name, _options, callback) {
        const run = held.then(async () => {
          await pause(20);
          return callback();
        });
        held = run.catch(() => undefined);
        return run;
      },
    };
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const [one, two] = [tab({ channel, locks }), tab({ channel, locks })];
    for (const page of [one, two]) {
      page.watch.observe(hostState(true));
      page.watch.start();
    }
    await pass(50.5 * minute);
    expect([one.view().stage, two.view().stage, reads]).toEqual([10 * minute, 10 * minute, 1]);
    session = { id: 's2', userId: ada };
    endsAt = hostNow() + hour;
    one.watch.observe(hostState(true));
    await pass(0);
    expect([one.view().stage, two.view().stage, reads]).toEqual([undefined, undefined, 1]);
    await pass(minute);
    session = null;
    one.watch.observe(hostState(true));
    await pass(0);
    expect([one.view().stage, two.view().stage, reads]).toEqual([undefined, 'signedOut', 1]);
  });

  it('follows the states the presentation client sees, its own reads aside', async () => {
    const fetch = (async (url: string) => {
      reads += 1;
      return Response.json(hostState(!url.includes('renew=false')));
    }) as unknown as typeof globalThis.fetch;
    const client = createClient({ fetch, state: hostState(true) as never });
    const page = tab({}, client as SessionEndClient);
    page.watch.start();
    await pass(50.5 * minute);
    expect(page.view().stage).toBe(10 * minute);
    session = { id: 's2', userId: ada };
    endsAt = hostNow() + hour;
    await client.state();
    expect(page.view().stage).toBeUndefined();
    session = null;
    await pass(10_000);
    page.focus();
    await pass(0);
    expect(page.view().stage).toBe('signedOut');
  });

  it('counts what any screen reads as news, and only an operation as the page\'s own doing', async () => {
    for (const [next, end] of [[null, 'signedOut'], [{ id: 's9', userId: grace }, 'otherPerson']] as const) {
      session = { id: 's1', userId: ada };
      const fetch = (async (_url: string, init?: RequestInit) => Response.json(init?.method === 'POST' ? { state: hostState(true) } : hostState(true))) as unknown as typeof globalThis.fetch;
      const client = createClient({ fetch, state: hostState(true) as never });
      const page = tab({}, client as SessionEndClient);
      const stop = page.watch.start();
      session = next;
      await client.state();
      // Nobody signed in is read once more, in case the answer was overtaken by a sign-in.
      await pass(0);
      expect([page.view().stage, page.ends]).toEqual([end, [end]]);
      stop();
      session = { id: 's1', userId: ada };
      const signingOut = createClient({ fetch, state: hostState(true) as never });
      const other = tab({}, signingOut as SessionEndClient);
      const stopOther = other.watch.start();
      session = null;
      vi.useRealTimers();
      await signingOut.operation('/logout');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
      expect([other.view().stage, other.ends]).toEqual([undefined, []]);
      stopOther();
    }
  });

  it('decides with one read when the answer is slow', async () => {
    let asked = 0;
    const page = tab({}, {
      state: async () => {
        asked += 1;
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        return hostState();
      },
    });
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(50 * minute + 30_000);
    expect([page.view().stage, asked]).toEqual([10 * minute, 1]);
  });

  it('a page whose own sign-out ended the session shows nothing', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(51 * minute);
    page.watch.observe({ status: 'anonymous', csrf: 'c' });
    expect([page.view().stage, page.ends]).toEqual([undefined, []]);
  });

  it('does not trust the age of a state that came with the page', async () => {
    const old = hostState(true);
    await pass(52 * minute);
    const page = tab();
    page.watch.observe(old);
    page.watch.start();
    await pass(0);
    expect([page.view().stage, reads]).toEqual([10 * minute, 1]);
    expect(page.view().leftMs).toBeLessThanOrEqual(8 * minute);
  });

  it('does nothing over and over on a page with neither a client nor a usable state', async () => {
    const unavailable = { status: 'unavailable', error: { code: 'Bff.BackendUnavailable', status: 503 }, csrf: 'c' } as CeremonyAuthState;
    for (const state of [null, undefined, unavailable]) {
      let looks = 0;
      const views: SessionEndView[] = [];
      const visible = () => {
        // Without this a loop of microtasks would never let the test fail.
        if ((looks += 1) > 100) throw new Error('loops');
        return true;
      };
      const off = () => () => {};
      const watch = createSessionEndWatch(undefined, { warnAtMs: [minute], onEnd: () => {}, locks: undefined, channel: undefined, page: { visible, onVisible: off, onFocus: off, onReturn: off } }, (view) => views.push(view));
      watch.observe(state);
      const stop = watch.start();
      await pass(20 * minute);
      expect(looks).toBeLessThan(60);
      expect(views.at(-1)!.stage).toBeUndefined();
      stop();
    }
  });

  it.each([['nobody', null], ['the session before', { id: 's1', userId: ada }]])('drops the answer of a read that a sign-in of this tab overtook: %s', async (_name, late) => {
    const { asked, client } = byHand();
    const page = tab({}, client);
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(20 * minute);
    page.focus();
    await pass(100);
    const [before, newer] = [endsAt, hostNow() + 3 * hour];
    session = { id: 's2', userId: ada };
    endsAt = newer;
    page.watch.observe(hostState(true));
    session = late;
    endsAt = before;
    asked[0]!(hostState());
    await pass(0);
    expect([asked.length, page.view().stage, page.ends]).toEqual([1, undefined, []]);
    // What it knows is the new session, not the one of the late answer.
    await pass(50 * minute);
    expect([page.view().stage, page.ends]).toEqual([undefined, []]);
  });

  it('asks once more before it says that nobody is signed in, so a sign-in of another tab is no end, here or there', async () => {
    const channel = channels();
    const { asked, client } = byHand();
    const [one, two] = [tab({ channel }, client), tab({ channel })];
    for (const page of [one, two]) {
      page.watch.observe(hostState(true));
      page.watch.start();
    }
    await pass(20 * minute);
    one.focus();
    await pass(0);
    session = null;
    asked[0]!(hostState());
    await pass(0);
    expect([asked.length, one.view().stage, two.view().stage, one.ends, two.ends]).toEqual([2, undefined, undefined, [], []]);
    session = { id: 's2', userId: ada };
    endsAt = hostNow() + 3 * hour;
    asked[1]!(hostState());
    await pass(0);
    expect([one.view().stage, two.view().stage, one.ends, two.ends]).toEqual([undefined, undefined, [], []]);
    await pass(minute);
    one.focus();
    await pass(0);
    session = null;
    asked[2]!(hostState());
    await pass(0);
    asked[3]!(hostState());
    await pass(0);
    expect([asked.length, one.view().stage, two.view().stage, one.ends, two.ends]).toEqual([4, 'signedOut', 'signedOut', ['signedOut'], ['signedOut']]);
  });

  it('takes back an end that a wrong clock made, once a read shows time left, and says the real one later', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(minute);
    offline = true;
    vi.setSystemTime(Date.now() + 5 * hour);
    await pass(2 * minute);
    expect([page.view().stage, page.ends]).toEqual(['time', ['time']]);
    offline = false;
    page.back();
    await pass(0);
    expect(page.view().stage).toBeUndefined();
    await pass(58 * minute);
    expect([page.view().stage, page.ends]).toEqual(['time', ['time', 'time']]);
  });

  it('keeps the end on show while an answer does not say who signed in', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(61 * minute);
    expect(page.view().stage).toBe('time');
    session = { id: 's9', userId: grace };
    lapsed = true;
    page.focus();
    await pass(0);
    expect(page.view().stage).toBe('time');
    lapsed = false;
    endsAt = hostNow() + hour;
    await pass(10_000);
    page.focus();
    await pass(0);
    expect(page.view().stage).toBe('otherPerson');
  });

  it('reads on a return to the page at most every 30 seconds while nothing is near, also when reads fail', async () => {
    for (const failing of [false, true]) {
      reads = 0;
      const page = tab();
      page.watch.observe(hostState(true));
      const stop = page.watch.start();
      await pass(minute);
      offline = failing;
      for (let turn = 0; turn < 10; turn += 1) {
        page.focus();
        await pass(5_000);
      }
      expect(reads).toBe(2);
      page.back();
      await pass(0);
      expect(reads, 'the network is back').toBe(3);
      await pass(100);
      offline = false;
      // The computer slept, and performance.now() stood still.
      slept += 20 * minute;
      vi.setSystemTime(Date.now() + 20 * minute);
      page.focus();
      await pass(0);
      expect(reads).toBe(4);
      stop();
      endsAt = hostNow() + hour;
    }
  });

  it('ignores a message with a value that is no number', async () => {
    const mine: SessionEndChannel = { onmessage: null, close: () => {}, postMessage: () => {} };
    const page = tab({ channel: () => mine });
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(minute);
    const good = { session: { id: 's1', userId: ada, endsAt }, server: hostNow(), wall: Date.now(), age: 0, binding: undefined };
    const timers = vi.spyOn(globalThis, 'setTimeout');
    for (const bad of [{ ...good, server: NaN }, { ...good, server: '1' }, { ...good, wall: Infinity }, { ...good, age: NaN }, { ...good, binding: 4 }, { ...good, session: { ...good.session, endsAt: NaN } }, { ...good, session: 7 }]) {
      mine.onmessage!({ data: bad } as MessageEvent);
    }
    expect(timers).not.toHaveBeenCalled();
    mine.onmessage!({ data: good } as MessageEvent);
    expect(timers).toHaveBeenCalled();
    timers.mockRestore();
  });

  it('sends nothing for a read that was still waiting for its turn when it stopped', async () => {
    let turn!: () => Promise<unknown>;
    let gone = false;
    const locks: SessionEndLocks = {
      request: (_name, { signal }, callback) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => ((gone = true), reject(signal.reason as Error)));
        turn = () => callback().then(resolve);
      }),
    };
    const page = tab({ locks });
    page.watch.observe(hostState(true));
    const stop = page.watch.start();
    await pass(minute);
    page.focus();
    stop();
    expect(gone).toBe(true);
    await turn();
    await pass(minute);
    expect(reads).toBe(0);
  });

  // The BFF of one browser, for the real client; `next` answers the coming state reads before the host does.
  function bff() {
    const calls: string[] = [];
    const next: CeremonyAuthState[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      calls.push(init?.method === 'POST' ? url : new URL(url, 'https://app.example').search);
      return Response.json(init?.method === 'POST' ? { state: null, value: 'sent' } : (next.shift() ?? hostState(true)));
    }) as unknown as typeof globalThis.fetch;
    return { calls, next, client: createClient({ fetch, state: hostState(true) as never }) };
  }

  it('lets the page write again when another tab says that its person is back, by a read of its own', async () => {
    const channel = channels();
    const { calls, client } = bff();
    const [one, two] = [tab({ channel }, client as SessionEndClient), tab({ channel })];
    one.watch.start();
    two.watch.start();
    session = { id: 's9', userId: grace };
    await pass(minute);
    await client.state();
    expect(one.view().stage).toBe('otherPerson');
    session = { id: 's10', userId: ada };
    endsAt = hostNow() + hour;
    await pass(100);
    calls.length = 0;
    two.watch.observe(hostState(true));
    await pass(100);
    expect([one.view().stage, calls]).toEqual([undefined, ['?renew=false']]);
    vi.useRealTimers();
    expect((await client.operation('/message')).value).toBe('sent');
  });

  it('keeps the end on show until its own read finds the person back', async () => {
    const channel = channels();
    const { calls, client } = bff();
    let down = false;
    const read = client.state;
    client.state = ((options) => (down ? Promise.reject(new Error('offline')) : read(options))) as typeof read;
    const [one, two] = [tab({ channel }, client as SessionEndClient), tab({ channel })];
    one.watch.start();
    two.watch.start();
    session = { id: 's9', userId: grace };
    await pass(minute);
    await client.state();
    session = { id: 's10', userId: ada };
    endsAt = hostNow() + hour;
    await pass(100);
    down = true;
    two.watch.observe(hostState(true));
    await pass(100);
    expect(one.view().stage).toBe('otherPerson');
    down = false;
    calls.length = 0;
    one.focus();
    await pass(100);
    expect([one.view().stage, calls]).toEqual([undefined, ['?renew=false']]);
  });

  it('lets its client read once when another tab tells of another person', async () => {
    const channel = channels();
    const { calls, client } = bff();
    const [one, two] = [tab({ channel }, client as SessionEndClient), tab({ channel })];
    one.watch.observe(hostState(true));
    one.watch.start();
    two.watch.start();
    await pass(100);
    session = { id: 's9', userId: grace };
    calls.length = 0;
    two.watch.observe(hostState(true));
    await pass(100);
    expect([one.view().stage, calls]).toEqual(['otherPerson', ['?renew=false']]);
    two.watch.observe(hostState(true));
    await pass(100);
    expect(calls).toHaveLength(1);
  });

  it('keeps the person of the page when a sign-in is only begun on it, and says when another one signs in', async () => {
    for (const ended of [false, true]) {
      session = { id: 's1', userId: ada };
      endsAt = hostNow() + hour;
      const states = [{ status: 'second-factor-required', csrf: 'c', methods: ['totp'], expiresAt: 1 }, { status: 'anonymous', csrf: 'c' }];
      const fetch = (async (_url: string, init?: RequestInit) => Response.json(init?.method === 'POST' ? { state: states.shift() } : hostState(true))) as unknown as typeof globalThis.fetch;
      const client = createClient({ fetch, state: hostState(true) as never });
      const page = tab({}, client as SessionEndClient);
      const stop = page.watch.start();
      await pass(ended ? 61 * minute : 20 * minute);
      await client.operation('/login/password');
      await client.operation('/cancel');
      expect(page.view().stage).toBe(ended ? 'time' : undefined);
      session = { id: 's9', userId: grace };
      endsAt = hostNow() + 3 * hour;
      page.back();
      await pass(100);
      expect([page.view().stage, page.ends]).toEqual(['otherPerson', ended ? ['time', 'otherPerson'] : ['otherPerson']]);
      stop();
    }
  });

  it('says that nobody is signed in when an operation of the page finds the session gone', async () => {
    const fetch = (async () => Response.json({ state: { status: 'anonymous', csrf: 'new', sessionError: 'expired-or-revoked' } })) as unknown as typeof globalThis.fetch;
    const client = createClient({ fetch, state: hostState(true) as never });
    const page = tab({}, client as SessionEndClient);
    page.watch.start();
    await pass(20 * minute);
    await client.operation('/message');
    expect([page.view().stage, page.ends]).toEqual(['signedOut', ['signedOut']]);
  });

  it('asks once more when an ordinary read says that nobody is signed in, also right after a read of its own', async () => {
    for (const recent of [false, true]) {
      for (const really of [false, true]) {
        session = { id: 's1', userId: ada };
        endsAt = hostNow() + hour;
        const { next, client } = bff();
        const page = tab({}, client as SessionEndClient);
        const stop = page.watch.start();
        await pass(40_000);
        if (recent) page.focus();
        await pass(500);
        session = really ? null : { id: 's2', userId: ada };
        next.push({ status: 'anonymous', csrf: 'c' });
        await client.state();
        await pass(0);
        expect([page.view().stage, page.ends]).toEqual(really ? ['signedOut', ['signedOut']] : [undefined, []]);
        stop();
      }
    }
  });

  const form = {};

  it('keeps a write back once the session is over, shows a closed end again, and says when it can be sent again', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(59.5 * minute);
    expect(page.watch.holds({})).toBe(false);
    page.watch.hold(form);
    expect(page.view().stage).toBe(2 * minute);
    await pass(minute);
    page.watch.dismiss();
    expect([page.view().stage, page.watch.holds({})]).toEqual([undefined, true]);
    const { said } = page.view();
    const before = reads;
    page.watch.hold(form);
    expect(page.view()).toMatchObject({ stage: 'time', said: said + 1, back: false });
    await pass(0);
    expect(reads).toBe(before + 1);
    offline = true;
    page.watch.hold(form);
    await pass(0);
    expect(page.view()).toMatchObject({ stage: 'time', back: false });
    offline = false;
    session = { id: 's2', userId: ada };
    endsAt = hostNow() + hour;
    page.watch.hold(form);
    page.watch.hold(form);
    await pass(0);
    expect(page.view()).toMatchObject({ stage: undefined, back: true });
    expect([page.watch.holds({}), page.ends]).toEqual([false, ['time']]);
    page.watch.dismiss();
    expect(page.view().back).toBe(false);
  });

  it('says nothing of a write when none was kept back, or when another person signed in', async () => {
    for (const held of [false, true]) {
      session = { id: 's1', userId: ada };
      endsAt = hostNow() + minute;
      const page = tab();
      page.watch.observe(hostState(true));
      const stop = page.watch.start();
      await pass(1.1 * minute);
      if (held) page.watch.hold(form);
      session = held ? { id: 's2', userId: grace } : { id: 's2', userId: ada };
      endsAt = hostNow() + hour;
      page.focus();
      await pass(3_000);
      page.focus();
      await pass(0);
      expect(page.view()).toMatchObject({ stage: held ? 'otherPerson' : undefined, back: false });
      expect(page.watch.holds({})).toBe(held);
      stop();
    }
  });

  it('is over after a sleep before a timer says so, and stays so until a read names the person', async () => {
    for (const who of ['nobody', 'unknown', 'same', 'other'] as const) {
      session = { id: 's1', userId: ada };
      lapsed = false;
      endsAt = hostNow() + hour;
      const page = tab();
      page.watch.observe(hostState(true));
      const stop = page.watch.start();
      await pass(1_000);
      vi.setSystemTime(Date.now() + 2 * hour);
      slept += 2 * hour;
      if (who !== 'nobody') {
        session = { id: 's2', userId: who === 'same' ? ada : grace };
        endsAt = hostNow() + hour;
        lapsed = who === 'unknown';
      }
      expect(page.watch.holds({})).toBe(true);
      page.watch.hold(form);
      expect(page.view().stage).toBe('time');
      await pass(0);
      expect(page.view()).toMatchObject({ nobody: { stage: 'time' }, unknown: { stage: 'time' }, same: { stage: undefined, back: true }, other: { stage: 'otherPerson', back: false } }[who]);
      expect(page.watch.holds({})).toBe(who !== 'same');
      stop();
    }
  });

  // After Ada's end the page itself changes hands: what she wrote is in `written`, and `fresh` came later.
  it.each(['time', 'signedOut', 'otherPerson'] as const)('keeps the form of the person whose session ended (%s) through new data of the page', async (reason) => {
    const [written, fresh] = [{}, {}];
    const page = tab({ forms: () => [written] });
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(reason === 'time' ? hour : 40_000);
    if (reason !== 'time') {
      session = reason === 'signedOut' ? null : { id: 's2', userId: grace };
      endsAt = hostNow() + 9 * hour;
      page.focus();
      await pass(3_000);
    }
    expect(page.view().stage).toBe(reason);
    if (reason !== 'otherPerson') {
      session = null;
      page.watch.observe(hostState());
      expect(page.watch.holds(written)).toBe(true);
      page.watch.hold(written);
      await pass(3_000);
      expect(page.view()).toMatchObject({ stage: reason, back: false });
      page.watch.dismiss();
    }
    session = { id: 's3', userId: grace };
    endsAt = hostNow() + 9 * hour;
    page.watch.observe(hostState());
    expect(page.view()).toMatchObject({ stage: undefined, back: false });
    expect([page.watch.holds(written), page.watch.holds(fresh)]).toEqual([true, false]);
    const { said } = page.view();
    page.watch.hold(written);
    await pass(3_000);
    expect(page.view()).toMatchObject({ stage: 'otherPerson', back: false, said: said + 1 });
    page.watch.dismiss();
    expect(page.view().stage).toBeUndefined();
    expect(page.watch.holds(written)).toBe(true);
  });

  it.each([null, { id: 's2', userId: grace }])('keeps a form somebody wrote in when the page has news before any read (%j)', async (next) => {
    for (const asleep of [false, true]) {
      const [written, untouched] = [{}, {}];
      session = { id: 's1', userId: ada };
      endsAt = hostNow() + hour;
      const page = tab();
      page.watch.observe(hostState(true));
      const stop = page.watch.start();
      page.watch.wrote(written);
      await pass(1_000);
      expect(page.watch.holds(written)).toBe(false);
      if (asleep) {
        vi.setSystemTime(Date.now() + 2 * hour);
        slept += 2 * hour;
      }
      session = next;
      endsAt = hostNow() + 3 * minute;
      page.watch.observe(hostState());
      expect(page.view().stage).toBe(next ? 10 * minute : undefined);
      expect([page.watch.holds(written), page.watch.holds(untouched)]).toEqual([true, false]);
      page.watch.hold(written);
      await pass(0);
      expect(page.view().stage).toBe(next ? 'otherPerson' : 'signedOut');
      // The time of the person signed in now is running out: that is newer.
      await pass(1.5 * minute);
      if (next) expect(page.view().stage).toBe(2 * minute);
      page.watch.emptied(written);
      expect(page.watch.holds(written)).toBe(false);
      stop();
    }
  });

  it('does not ask to send again a form that has left the page', async () => {
    const form = { isConnected: true };
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(hour);
    page.watch.hold(form);
    await pass(3_000);
    form.isConnected = false;
    session = { id: 's2', userId: ada };
    endsAt = hostNow() + hour;
    page.focus();
    await pass(0);
    expect(page.view()).toMatchObject({ stage: undefined, back: false });
  });

  it('keeps the form after the notice starts again, and lets it go once its person is back', async () => {
    const written = {};
    const page = tab({ forms: () => [written] });
    page.watch.observe(hostState(true));
    const stop = page.watch.start();
    await pass(hour);
    expect(page.view().stage).toBe('time');
    stop();
    session = null;
    const again = tab({ forms: () => [written] });
    again.watch.observe(hostState());
    again.watch.start();
    expect(again.watch.holds(written)).toBe(true);
    again.watch.hold(written);
    expect(again.view().stage).toBe('signedOut');
    await pass(3_000);
    session = { id: 's2', userId: ada };
    endsAt = hostNow() + hour;
    again.focus();
    await pass(0);
    expect(again.view()).toMatchObject({ stage: undefined, back: true });
    expect(again.watch.holds(written)).toBe(false);
  });

  it('keeps the person of a client that refuses its writes, when the notice starts', async () => {
    session = { id: 's2', userId: grace };
    const known = { value: hostState(), wall: Date.now(), mono: performance.now(), from: 'read', person: ada, blocked: true };
    const client = { state: async () => hostState(), [Symbol.for('fabricatorsltd.tasselli-sveltekit-presentation.person')]: { lastState: () => known } };
    const written = {};
    const page = tab({ forms: () => [written] }, client);
    page.watch.start();
    expect(page.view().stage).toBe('otherPerson');
    expect(page.watch.holds(written)).toBe(true);
  });

  it('takes back that the person is signed in when they sign out, or another person signs in on the page', async () => {
    for (const next of [null, { id: 's3', userId: grace }]) {
      const written = {};
      session = { id: 's1', userId: ada };
      endsAt = hostNow() + minute;
      const page = tab({ forms: () => [written] });
      page.watch.observe(hostState(true));
      const stop = page.watch.start();
      await pass(minute);
      page.watch.hold(written);
      await pass(3_000);
      session = { id: 's2', userId: ada };
      endsAt = hostNow() + hour;
      page.focus();
      await pass(3_000);
      expect(page.view().back).toBe(true);
      session = next;
      page.watch.observe(hostState());
      expect(page.view()).toMatchObject({ stage: undefined, back: false });
      expect(page.watch.holds(written)).toBe(true);
      stop();
    }
  });

  it('announces that a form was not sent when the hidden page is shown again', async () => {
    const channel = channels();
    const [page, other] = [tab({ channel }), tab({ channel })];
    page.watch.observe(hostState(true));
    page.watch.start();
    await pass(hour);
    page.watch.hold({});
    await pass(3_000);
    page.hide();
    const { said } = page.view();
    session = { id: 's2', userId: ada };
    endsAt = hostNow() + hour;
    other.watch.observe(hostState());
    other.watch.start();
    await pass(10);
    expect(page.view()).toMatchObject({ back: true, said });
    page.show();
    await pass(0);
    expect(page.view()).toMatchObject({ back: true, said: said + 1 });
  });

  it('stops with its timers and listeners', async () => {
    const page = tab();
    page.watch.observe(hostState(true));
    page.watch.start()();
    page.focus();
    await pass(2 * hour);
    expect([reads, page.ends, vi.getTimerCount()]).toEqual([0, [], 0]);
  });
});

it('leftParts rounds down and reads a threshold as its own number', () => {
  expect(leftParts(10 * minute - 300)).toEqual({ hours: 0, minutes: 10 });
  expect(leftParts(4.5 * minute)).toEqual({ hours: 0, minutes: 4 });
  expect(leftParts(80 * minute)).toEqual({ hours: 1, minutes: 20 });
  expect(leftParts(30_000)).toEqual({ hours: 0, minutes: 0 });
});
