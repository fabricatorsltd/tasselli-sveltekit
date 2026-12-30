// When the session of the page ends, for `SessionEndNotice`: what the last state said, how much of it is left, and when to
// read it again. Plain TypeScript; the browser globals are read only inside functions, so the module loads on the server
// and in workerd.
import type { CeremonyAuthState } from './ceremony.js';
import { browserPageEvents, type NotificationPageEvents } from './notifications.js';

/** The part of the presentation client the notice calls; `createClient()` of `/client` satisfies it. */
export interface SessionEndClient {
  /** The notice reads with `renew: false`, so its reads never renew the session. */
  state(options?: { renew?: false }): Promise<CeremonyAuthState>;
}

/**
 * Why the session of the page is over: its time was up (`time`), it was closed before (`signedOut`: a sign-out in another
 * tab, too long without use), or another person signed in in this browser (`otherPerson`).
 */
export type SessionEndReason = 'time' | 'signedOut' | 'otherPerson';

/** What the notice shows: nothing, a warning (`stage` is the threshold, in ms), or the end. */
export interface SessionEndView {
  readonly stage: number | SessionEndReason | undefined;
  readonly leftMs: number;
  /** The last warning before the end, or the end. */
  readonly urgent: boolean;
  /** Goes up once for each stage, when a visible page reaches it: the moment to announce it. */
  readonly said: number;
  /** The person is signed in again after a write was kept back: it has to be sent again. */
  readonly back?: boolean;
}

/** The browser's events that make the page read again; tests pass their own. */
export interface SessionEndPageEvents extends NotificationPageEvents {
  /** Calls `listener` when the network is back, or the page comes back from the back/forward cache. */
  onReturn(listener: () => void): () => void;
}

export interface SessionEndLocks {
  request<T>(name: string, options: { signal: AbortSignal }, callback: () => Promise<T>): Promise<T>;
}

export interface SessionEndChannel {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

export interface SessionEndWatchOptions {
  warnAtMs: readonly number[];
  onEnd(reason: SessionEndReason): void;
  /** Tells apart the apps of one origin. */
  apiBase?: string;
  page?: SessionEndPageEvents;
  locks?: SessionEndLocks | undefined;
  channel?: ((name: string) => SessionEndChannel) | undefined;
  /** The forms in the page now: when the session ends, what is in them was written by the person of the page. */
  forms?(): Iterable<object>;
}

export interface SessionEndWatch {
  start(): () => void;
  /** A state the page itself holds (its `load` data). */
  observe(state: CeremonyAuthState | null | undefined): void;
  /** Hides the stage on show; the next one shows again. */
  dismiss(): void;
  /** Somebody writes in `form`: the person of the page. */
  wrote(form: object): void;
  /** `form` was emptied: it is nobody's again. */
  emptied(form: object): void;
  /** Whether a form has to stay: the session is over, by a stage or by the clock alone, or the person who wrote in the form,
   * or whose page it was in at the end of the session, is not the one signed in now. */
  holds(form: object): boolean;
  /** The page kept `form` back: shows why, also when the notice was closed, and asks the host once more. */
  hold(form: object): void;
}

// Whose the forms are: of the person who wrote in them, or whose session ended with them in the page. For as long as the form
// is there, whatever the page and its notice do meanwhile: new data, a sign-out or another person's sign-in on the page do
// not empty its fields.
const writers = new WeakMap<object, string>();

// No timer is longer: a longer one could pass the 32-bit limit of setTimeout, and would notice a sleep too late.
const tickMs = 60_000;
// A timer this late, or this early, means that the computer slept or that its clock was changed.
const driftMs = 30_000;
// An answer this recent needs no second look before a stage is shown.
const freshMs = 5_000;
// Tabs, and the events of one return to the page, share an answer this recent.
const sharedMs = 2_000;
// Far from every stage, a return to the page reads this often at most.
const calmMs = 30_000;
const warningReadMs = 120_000;
const unknownReadMs = 300_000;
const readTimeoutMs = 15_000;
// A session gone this close to its end is over because its time was up.
const closeToEndMs = 2_000;

interface Session {
  id: string;
  userId: string;
  /** ms since the epoch, by the host's clock; undefined on a host before Tasselli 0.40. */
  endsAt: number | undefined;
}

interface Seen {
  /** Null when nobody is signed in, undefined when somebody is and the answer does not say who. */
  session: Session | null | undefined;
  /** The server's clock, and both clocks of the browser when it was read. */
  server: number | undefined;
  wall: number;
  mono: number;
  /** How much older than that it may be. */
  age: number;
  binding: string | undefined;
}

// What the presentation client of this Kit version says of the states it saw, read structurally. Without it, the notice
// has the `state` prop and its own reads.
interface ClientSeen {
  value: CeremonyAuthState;
  wall: number;
  mono: number;
  from: 'loaded' | 'page' | 'state' | 'read';
  /** The person of the page after it, and whether the client refuses its writes because another one was seen. */
  person?: string | null;
  blocked?: boolean;
}
interface StateWatch {
  lastState?(): ClientSeen | undefined;
  watchState?(listener: (seen: ClientSeen) => void): () => void;
}
const personKey = Symbol.for('fabricatorsltd.tasselli-sveltekit-presentation.person');

const instant = (value: unknown) => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
};

function seenOf(state: CeremonyAuthState, at: Pick<Seen, 'wall' | 'mono' | 'age'>): Seen | undefined {
  const binding = typeof state.binding === 'string' ? state.binding : undefined;
  if (state.status === 'authenticated') {
    const { userId, session, serverTime } = state.identity;
    const server = instant(serverTime);
    return { ...at, session: { id: session.id, userId, endsAt: server === undefined ? undefined : instant(session.endsAt) }, server, binding };
  }
  if (state.status === 'unavailable') {
    const server = instant(state.serverTime);
    return server === undefined ? undefined : { ...at, session: undefined, server, binding };
  }
  return { ...at, session: null, server: undefined, binding: undefined };
}

/** The document and the window of the browser, or a page that never changes where there is none. */
export function sessionEndPageEvents(): SessionEndPageEvents {
  const win = (globalThis as { window?: Window }).window;
  return {
    ...browserPageEvents(),
    onReturn(listener) {
      if (!win) return () => {};
      const shown = (event: PageTransitionEvent) => {
        if (event.persisted) listener();
      };
      win.addEventListener('online', listener);
      win.addEventListener('pageshow', shown);
      return () => {
        win.removeEventListener('online', listener);
        win.removeEventListener('pageshow', shown);
      };
    },
  };
}

const browserLocks = () => (globalThis as { navigator?: { locks?: SessionEndLocks } }).navigator?.locks;
const browserChannel = () => {
  const Channel = (globalThis as { BroadcastChannel?: new (name: string) => SessionEndChannel }).BroadcastChannel;
  return Channel && ((name: string) => new Channel(name));
};
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createSessionEndWatch(client: SessionEndClient | undefined, options: SessionEndWatchOptions, show: (view: SessionEndView) => void): SessionEndWatch {
  const warnAt = [...new Set(options.warnAtMs)].filter((ms) => Number.isFinite(ms) && ms > 0).sort((a, b) => a - b);
  const page = options.page ?? sessionEndPageEvents();
  const locks = 'locks' in options ? options.locks : browserLocks();
  const openChannel = 'channel' in options ? options.channel : browserChannel();
  const name = `kit-session-end:${options.apiBase ?? '/api'}`;
  const states = (client as { [personKey]?: StateWatch } | undefined)?.[personKey];

  let running = false;
  let seen: Seen | undefined;
  // The person of this page, and why their session is over once it is.
  let owner: string | undefined;
  let over: SessionEndReason | undefined;
  let told: SessionEndReason | undefined;
  let stage: SessionEndView['stage'];
  let hidden: SessionEndView['stage'];
  let said = 0;
  // The person whose form was kept back, until they are signed in again, and then until the notice that says so goes.
  let missed: { person: string; form: { isConnected?: boolean } } | undefined;
  let returned: string | undefined;
  // A form was kept back while no session of the page is over: the notice says why.
  let kept = false;
  // A stage reached while nobody looked at the page is announced when it is shown again.
  let unsaid = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<boolean> | undefined;
  // The start of the last read that was answered, here or in another tab, and of the last attempt.
  let answeredAt = -Infinity;
  let triedAt = -Infinity;
  let triedWall = -Infinity;
  // Gives up the place in the queue of a read that has not started.
  let leave: AbortController | undefined;
  let channel: SessionEndChannel | undefined;

  const now = () => ({ wall: Date.now(), mono: performance.now(), age: 0 });
  // The longer of the two: performance.now() can stop while the computer sleeps, and the system clock can be set back.
  const since = (at: Pick<Seen, 'wall' | 'mono'>) => Math.max(0, Date.now() - at.wall, performance.now() - at.mono);
  // What is left at the earliest, or, with `latest`, at the latest: a state that came with the page has an unknown age.
  function left(of: Seen, latest = false): number {
    if (of.session?.endsAt === undefined || of.server === undefined) return Infinity;
    return of.session.endsAt - of.server - since(of) - (latest ? 0 : of.age);
  }

  // Whether the session has time left, by a host that says so.
  const inTime = (of: Seen) => of.session?.endsAt !== undefined && left(of, true) > closeToEndMs;

  // Whether an answer of about that moment is here already, this tab's or another's.
  const answered = (at: number) => Math.abs(at - answeredAt) < sharedMs || (answeredAt > at && answeredAt <= Date.now());

  // Also by the clock alone: after a sleep a person can be faster than the timer.
  const ended = () => over !== undefined || (!!seen?.session && left(seen, true) <= 0);

  const holds = (form: object) => running && (ended() || (writers.has(form) && writers.get(form) !== seen?.session?.userId));

  function wrote(form: object) {
    if (owner !== undefined && !writers.has(form)) writers.set(form, owner);
  }

  function finish(reason: SessionEndReason) {
    over = reason;
    returned = undefined;
    kept = false;
    for (const form of options.forms?.() ?? []) wrote(form);
    // Another person under the page is news also after an end that was told: the page has something else to do.
    if (told && (reason !== 'otherPerson' || told === reason)) return;
    told = reason;
    options.onEnd(reason);
  }

  // An end by the clock is taken back when a good read shows time left: a clock was wrong.
  function healed() {
    if (over !== 'time' || !seen || left(seen) <= closeToEndMs) return;
    over = undefined;
    told = undefined;
  }

  // `page`: the page's own doing (its load data, an operation of its client); `read`: something a read found out, the
  // notice's or another screen's. `kept`: nobody is signed in, but the page did not sign out: a sign-in only begun on it.
  function take(next: Seen, from: 'page' | 'read', kept = false) {
    const before = seen;
    if (next.session === undefined) {
      const same = before?.session && (before.binding === undefined || next.binding === undefined || before.binding === next.binding);
      if (same) {
        seen = { ...before, server: next.server, wall: next.wall, mono: next.mono, age: 0, binding: before.binding ?? next.binding };
        healed();
      } else {
        // Somebody signed in since, and nothing says yet who, and until when. An end stays on show until a read does.
        seen = next;
        if (!over) told = undefined;
      }
      return;
    }
    if (next.session === null) {
      seen = next;
      if (kept) return;
      if (from === 'page') {
        // Signed out here, and the next person who signs in here is the person of the page.
        owner = undefined;
        if (over !== 'time') over = undefined;
        return;
      }
      if (over || !before || before.session === null || (before.session && before.session.endsAt === undefined)) return;
      finish(left(before, true) <= closeToEndMs ? 'time' : 'signedOut');
      return;
    }
    if (from === 'page') owner = next.session.userId;
    owner ??= next.session.userId;
    const changed = before?.session?.id !== next.session.id || before.session.endsAt !== next.session.endsAt;
    seen = next;
    if (owner !== next.session.userId) {
      finish('otherPerson');
      return;
    }
    // The same session after its end was read again: it is over still, unless its end has moved or a clock was wrong.
    if (changed || over !== 'time') {
      over = undefined;
      told = undefined;
    } else healed();
    if (changed) hidden = undefined;
  }

  function publish(next: SessionEndView['stage'], leftMs = 0) {
    if (next !== stage) {
      stage = next;
      unsaid = false;
      if (next !== undefined && next !== hidden) {
        // A warning for the person signed in now is newer than the press that was kept back.
        kept = false;
        announce();
      }
    }
    const person = seen?.session?.userId;
    if (returned !== person) returned = undefined;
    if (missed && missed.person === person && !over) {
      kept = false;
      // Without the form there is nothing to send again.
      if (missed.form.isConnected !== false) {
        returned = person;
        announce();
      }
      missed = undefined;
    }
    const on = kept ? (seen?.session ? 'otherPerson' : seen?.session === null ? 'signedOut' : 'time') : next === hidden ? undefined : next;
    show({ stage: on, leftMs, urgent: typeof on !== 'number' || on === warnAt[0], said, back: returned !== undefined });
  }

  function announce() {
    if (page.visible()) said += 1;
    else unsaid = true;
  }

  function schedule(ms: number) {
    clearTimeout(timer);
    const delay = Math.min(tickMs, Math.max(250, ms));
    const due = Date.now() + delay;
    timer = setTimeout(() => {
      if (Math.abs(Date.now() - due) > driftMs && page.visible()) void check();
      else evaluate();
    }, delay);
  }

  // `trust`: the state was just read again, or could not be, so what is known decides.
  function evaluate(trust = false) {
    if (!running) return;
    clearTimeout(timer);
    // Once the session is over nothing is read by a timer: only a return to the page looks for a new sign-in.
    if (over) return publish(over);
    if (!seen || seen.session === undefined) {
      publish(undefined);
      if (page.visible() && performance.now() - triedAt >= unknownReadMs) void check();
      else schedule(tickMs);
      return;
    }
    const ms = left(seen);
    if (ms === Infinity) return publish(undefined);
    const fresh = seen.age === 0 && since(seen) < freshMs;
    if (ms <= 0) {
      if (!fresh && !trust) return void check();
      if (left(seen, true) <= 0) {
        finish('time');
        return publish(over);
      }
    }
    const next = warnAt.find((threshold) => ms <= threshold);
    const looked = page.visible();
    if (next !== undefined && next !== stage && !fresh && !trust) {
      if (looked) return void check();
      return schedule(ms);
    }
    if (typeof next === 'number' && looked && !trust && since(seen) >= warningReadMs && performance.now() - triedAt >= warningReadMs) return void check();
    publish(next, Math.max(0, ms));
    if (ms <= 0) return schedule(driftMs);
    const lower = warnAt.filter((threshold) => threshold < ms).pop() ?? 0;
    schedule(next === undefined ? ms - lower : Math.min(ms - lower, minuteChange(ms)));
  }

  async function check(why?: 'nobody' | 'back') {
    await read(why);
    // The answer decides, however long it took; without one, the last good data.
    evaluate(true);
  }

  // What the host says now, or undefined when something newer came in meanwhile: a sign-in replaces the cookie the read was
  // sent with, and its answer is then about nobody.
  async function ask(from: SessionEndClient): Promise<Seen | undefined> {
    const at = now();
    const answer = seenOf(await within(from.state({ renew: false }), readTimeoutMs), at);
    return running && !(seen && seen.mono - seen.age > at.mono) ? answer : undefined;
  }

  // Nobody signed in, before the time was up, is asked once more, with the cookie the browser has then. With `why` an answer
  // that is here already is not enough: `nobody`, an ordinary read has just said so and this is the second question; `back`,
  // the person of the page may have signed in again, and the client writes again only after a read of its own.
  function read(why?: 'nobody' | 'back'): Promise<boolean> {
    if (why && reading) return reading.then(() => read(why));
    triedAt = performance.now();
    triedWall = Date.now();
    if (!client) return Promise.resolve(false);
    const from = client;
    const asked = Date.now();
    reading ??= exclusive(async (waited) => {
      // The tab that held the lock has told its answer: its message may be on its way.
      if (waited) await pause(50);
      if (!running) return false;
      if (!why && answered(asked)) return true;
      let answer = await ask(from);
      if (why !== 'nobody' && answer?.session === null && seen && inTime(seen)) answer = await ask(from);
      if (!answer) return false;
      answeredAt = answer.wall;
      take(answer, 'read');
      tell(answer, true);
      return true;
    })
      .catch(() => false)
      .finally(() => (reading = undefined));
    return reading;
  }

  // One tab reads at a time, where the browser has the Web Locks.
  async function exclusive(task: (waited: boolean) => Promise<boolean>): Promise<boolean> {
    if (!locks) return task(false);
    const asked = performance.now();
    const giveUp = (leave = new AbortController());
    const limit = setTimeout(() => giveUp.abort(), readTimeoutMs + 5_000);
    try {
      return await locks.request(name, { signal: giveUp.signal }, () => {
        clearTimeout(limit);
        return task(performance.now() - asked > 10);
      });
    } finally {
      clearTimeout(limit);
    }
  }

  function within<T>(work: Promise<T>, ms: number): Promise<T> {
    let limit: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([work, new Promise<never>((_resolve, reject) => (limit = setTimeout(() => reject(new Error('timeout')), ms)))]).finally(() => clearTimeout(limit));
  }

  // The other tabs of this browser: they share the answers, and learn of a sign-in or a sign-out without asking.
  function tell(of: Seen, asked: boolean) {
    try {
      channel?.postMessage({ session: of.session, server: of.server, wall: of.wall, age: of.age, binding: of.binding, answered: asked });
    } catch {
      // A closed channel: the others read for themselves.
    }
  }

  const optional = (value: unknown) => value === undefined || Number.isFinite(value);

  function hear(data: unknown) {
    const heard = data as (Omit<Seen, 'mono'> & { answered?: boolean }) | null;
    // From another version of the Kit, maybe: a value that is no number would end in a timer that never waits.
    if (!heard || typeof heard !== 'object' || !Number.isFinite(heard.wall) || !Number.isFinite(heard.age)) return;
    const { session } = heard;
    if (session && (typeof session !== 'object' || typeof session.id !== 'string' || typeof session.userId !== 'string' || !optional(session.endsAt))) return;
    if (!optional(heard.server) || (heard.binding !== undefined && typeof heard.binding !== 'string')) return;
    // What this tab knows is as recent, or the message waited while this tab was frozen.
    if (seen && heard.wall - heard.age <= seen.wall) return;
    // The person of the page is back. The client writes again only after a read of its own, and the notice stays until then.
    if (client && over === 'otherPerson' && session && session.userId === owner) return void check('back');
    if (heard.answered) answeredAt = Math.max(answeredAt, heard.wall);
    const before = over;
    take({ session, server: heard.server, wall: heard.wall, mono: performance.now() - Math.max(0, Date.now() - heard.wall), age: heard.age, binding: heard.binding }, 'read');
    evaluate();
    // The client learns of another person only from a read of its own: with it the screens over it empty at once.
    if (client && before !== 'otherPerson' && over === 'otherPerson') void check('back');
  }

  function fromPage(next: Seen | undefined, from: 'page' | 'read' = 'page', kept = false) {
    if (!next || next.session === undefined) return;
    // The same data again, or data older than what is known of the same session.
    if (seen?.session && next.session && seen.session.id === next.session.id && seen.server !== undefined && next.server !== undefined && next.server <= seen.server) return;
    take(next, from, kept);
    if (running) {
      tell(next, false);
      evaluate();
    }
  }

  const ofClient = (known: ClientSeen) => seenOf(known.value, { wall: known.wall, mono: known.mono, age: known.from === 'loaded' ? known.mono : 0 });

  const keeps = (known: ClientSeen) => known.value.status !== 'authenticated' && typeof known.person === 'string';

  // Nothing is near, and the page asked a moment ago, answered or not. After a sleep the system clock says otherwise.
  function calm(): boolean {
    if (over || stage !== undefined || !seen) return false;
    const ms = left(seen);
    if (ms - (warnAt.findLast((threshold) => threshold < ms) ?? 0) <= calmMs) return false;
    return [answeredAt, triedWall].some((at) => Math.abs(Date.now() - at) < calmMs);
  }

  function comeBack(always = false) {
    if (!running || !page.visible()) return;
    if (unsaid) {
      unsaid = false;
      said += 1;
    }
    // Nobody signed in, or a host that does not say when the session ends: there is nothing to look for.
    if (!over && missed === undefined && seen && ((seen.session === null && !owner) || (seen.session && seen.session.endsAt === undefined))) return;
    if (answered(Date.now()) || (!always && missed === undefined && calm())) evaluate();
    else void check();
  }

  return {
    start() {
      running = true;
      try {
        channel = openChannel?.(name);
        if (channel) channel.onmessage = (event) => hear(event.data);
      } catch {
        // No channel here: each tab reads for itself.
      }
      const known = states?.lastState?.();
      const fromClient = known && ofClient(known);
      // The page's data and the client disagree: one of them is old.
      const unsure = !!fromClient && !!seen && fromClient.session?.id !== seen.session?.id;
      if (fromClient && !unsure && (!seen || fromClient.age <= seen.age)) {
        seen = undefined;
        // The client has seen another person under the page already.
        if (known.blocked && typeof known.person === 'string') {
          owner = known.person;
          take(fromClient, 'read');
        } else take(fromClient, 'page', keeps(known));
      }
      const stops = [
        page.onVisible(() => comeBack()),
        page.onFocus(() => comeBack()),
        page.onReturn(() => comeBack(true)),
        states?.watchState?.((next) => {
          // An operation that was under way when another person was seen says nothing of now.
          if (next.from === 'read' || (next.from === 'page' && next.blocked)) return;
          const of = ofClient(next);
          // An ordinary read can be overtaken by a sign-in as well.
          if (next.from === 'state' && of?.session === null && !over && seen && inTime(seen)) void check('nobody');
          else if (next.from === 'state') fromPage(of, 'read');
          // An operation of the page found its session gone: that is news, not a sign-in it began.
          else if (keeps(next) && next.value.status === 'anonymous' && next.value.sessionError) fromPage(of, 'read');
          else fromPage(of, 'page', keeps(next));
        }),
      ];
      if (seen) tell(seen, false);
      if (unsure || !seen) void check();
      else evaluate();
      return () => {
        running = false;
        clearTimeout(timer);
        leave?.abort();
        for (const stop of stops) stop?.();
        channel?.close();
        channel = undefined;
      };
    },
    observe(state) {
      if (!state) return;
      const at = now();
      fromPage(seenOf(state, running ? at : { ...at, age: at.mono }));
    },
    dismiss() {
      hidden = stage;
      returned = undefined;
      kept = false;
      publish(stage);
      evaluate();
    },
    wrote,
    emptied: (form) => void writers.delete(form),
    holds,
    hold(form) {
      if (!holds(form)) return;
      if (!over && ended()) finish('time');
      wrote(form);
      const person = writers.get(form);
      missed = person === undefined ? undefined : { person, form };
      kept = !over;
      hidden = undefined;
      said += 1;
      publish(over ?? stage);
      void check('back');
    },
  };
}

// The minutes shown are whole and rounded down, with two seconds of grace so that a threshold reads as its own number.
const graceMs = 2_000;
const minuteChange = (ms: number) => ((ms + graceMs) % 60_000) + 50;

/** The hours and minutes to show for what is left; both 0 for less than a minute. */
export function leftParts(ms: number): { hours: number; minutes: number } {
  const minutes = Math.floor((ms + graceMs) / 60_000);
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}
