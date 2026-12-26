import { assert, test } from 'vitest';
import { nextPagePerson, nobodyYet, type PageEvent, type PagePerson } from './page-person.ts';

// Every order of events up to `depth`, against a small model of the browser and the BFF: one context at a time, whose token
// changes with every sign-in and sign-out, and answers that arrive in any order.
const depth = 7;

type Rule = typeof nextPagePerson;
type Name = 'ada' | 'grace';
/** The context of the browser: who is signed in in it, and its token. */
interface Context { who: Name | null; token: string }
/** A call that was sent, with what the BFF did when it arrived. */
type Flight =
  | { kind: 'read'; ticket: number; quiet: boolean; then: Context }
  | { kind: 'operation'; hands: number; turn: number; sent: string; did: 'refused' | 'write' | 'signIn' | 'signOut' | 'begun' | 'expired'; then: Context };
/** What a person who watched the page would say, worked out from the events and not from the rule. */
interface Truth {
  page: Name | undefined;
  /** Another person was seen and nothing has undone it. */
  shut: Name | undefined;
  /** The token of a sign-in or sign-out of the page whose answer did not say, or came too late to say, whose it is. */
  own: string | undefined;
  /** Reads up to this number started before the page changed hands by its own doing, or before the last one that counted. */
  settled: number;
  read: number;
  /** How often the page changed hands: by its own doing, or with the first person it saw. */
  turn: number;
}
interface World { core: PagePerson; now: Context; flights: Flight[]; truth: Truth; made: number; ended: string[] }

const open = (core: PagePerson) => core.other === undefined && core.token !== undefined;
/** Whose session a token was given for; nobody's once that session ran out, since a new one gets a new token. */
const ownerOf = (token: string, ended: string[]) => (ended.includes(token) ? 'nobody' : token.split('#')[0]) as Name | 'nobody';

function fail(rule: number, what: string): never {
  throw Object.assign(new Error(`${rule}: ${what}`), { rule });
}

// Every step the world can take: a label, and the world after it. Left out: the two changes of a token that are no sign-in
// or sign-out, a context record the BFF cannot read and a planned change of the state key (`STATE_KEY_PREVIOUS`). A cancel
// after one of them looks like a sign-out, which is accepted.
function* steps(world: World, next: Rule): Generator<[string, World]> {
  const { core, now, flights, truth, made } = world;
  const context = (who: Name | null): Context => ({ who, token: `${who ?? 'nobody'}#${made}` });

  for (const who of ['ada', 'grace'] as const) if (now.who !== who) yield [`${who} signs in elsewhere`, { ...world, now: context(who), made: made + 1 }];

  yield ['the page supplies the state of now', supplied(world, next)];

  if (flights.length < 2) {
    for (const quiet of [false, true]) {
      const asked = next(core, { type: 'asked' });
      yield [quiet ? 'the notice asks' : 'a read starts', { ...world, core: asked, flights: [...flights, { kind: 'read', ticket: asked.asked, quiet, then: now }] }];
    }
    if (open(core)) {
      const sent = core.token!;
      const start = (did: (Flight & { kind: 'operation' })['did'], then: Context, minted = false): World => ({ ...world, now: then, made: made + (minted ? 1 : 0), flights: [...flights, { kind: 'operation', hands: core.hands, turn: truth.turn, sent, did, then }] });
      if (sent !== now.token) yield ['an operation is sent with an old token', start('refused', now)];
      else {
        yield ['a write is sent', start(now.who ? 'write' : 'expired', now)];
        yield ['ada signs in on the page', start('signIn', context('ada'), true)];
        yield ['grace signs in on the page', start('signIn', context('grace'), true)];
        yield ['the page signs out', start('signOut', context(null), true)];
        // The same context, whose session ran out: the first step of a sign-in, or its cancel.
        yield ['a sign-in is begun or given up', { ...start('begun', { who: null, token: now.token }), ended: [...new Set([...world.ended, now.token])].sort() }];
      }
    }
  }

  for (const [index, flight] of flights.entries()) {
    const rest = { ...world, flights: flights.filter((_, at) => at !== index) };
    if (flight.kind === 'operation' && flight.did === 'refused') {
      yield ['the token is refused', { ...rest, core: next(core, { type: 'refused', sent: flight.sent }) }];
      continue;
    }
    // A read is served when it was sent, or at the last moment.
    const served = flight.kind === 'read' && flight.then.token !== now.token ? [flight.then, now] : [flight.then];
    for (const from of served) {
      for (const known of [true, false]) {
        yield [`${flight.kind === 'read' ? 'read' : flight.did} answers ${known ? from.who : 'unavailable'} (${from.token})`, flight.kind === 'read' ? readAnswered(rest, flight, from, known, next) : operationAnswered(rest, flight, known, next)];
      }
    }
  }
}

function supplied(world: World, next: Rule): World {
  const { who, token } = world.now;
  return { ...world, core: next(world.core, { type: 'supplied', who, token }), truth: { page: who ?? undefined, shut: undefined, own: undefined, settled: world.core.asked, read: world.core.asked, turn: world.truth.turn + 1 } };
}

function readAnswered(world: World, flight: Flight & { kind: 'read' }, from: Context, known: boolean, next: Rule): World {
  const { ticket, quiet } = flight;
  const { truth } = world;
  const core = next(world.core, { type: 'read', ticket, quiet, who: known ? from.who : undefined, token: from.token });
  if (ticket <= truth.settled && core.other !== undefined && world.core.other === undefined) fail(3, 'blocked by an answer that was asked for before the page changed hands');
  if (!known || ticket <= Math.max(truth.settled, truth.read)) return { ...world, core };
  if (from.who === null) return { ...world, core, truth: quiet && truth.page ? truth : { ...truth, read: ticket } };
  if (from.token === truth.own) {
    if (core.other !== undefined) fail(3, 'blocked by the sign-in the page made itself');
    return { ...world, core, truth: { ...truth, page: from.who, shut: undefined, settled: core.asked, read: core.asked, turn: truth.turn + 1 } };
  }
  if (!truth.page || truth.page === from.who) return { ...world, core, truth: { ...truth, page: from.who, shut: undefined, read: ticket, turn: truth.page ? truth.turn : truth.turn + 1 } };
  return { ...world, core, truth: { ...truth, shut: from.who, read: core.asked } };
}

function operationAnswered(world: World, flight: Flight & { kind: 'operation' }, known: boolean, next: Rule): World {
  const { hands, turn, sent, did, then } = flight;
  const { truth } = world;
  const core = next(world.core, { type: 'operation', hands, sent, who: known ? then.who : undefined, anonymous: did === 'signOut' || did === 'begun', token: then.token });
  const after = { ...world, core };
  const late = turn !== truth.turn;
  // The first person a page of nobody hears of is its person.
  if (did === 'write' && known && !late && !truth.page) return { ...after, truth: { ...truth, page: then.who!, settled: core.asked, read: core.asked, turn: truth.turn + 1 } };
  if (did !== 'signIn' && did !== 'signOut') return after;
  if (!known || late) return { ...after, truth: { ...truth, own: then.token } };
  if (did === 'signOut') return truth.shut ? after : { ...after, truth: { ...truth, page: undefined, settled: core.asked, read: core.asked, turn: truth.turn + 1 } };
  // The person of the page signed in again: whether before or after the other one was seen, nobody can say.
  if (truth.shut && then.who === truth.page) return after;
  if (core.other !== undefined && truth.shut === then.who) fail(3, 'blocked for the person who signed in on the page');
  return { ...after, truth: { ...truth, page: then.who!, shut: truth.shut === then.who ? undefined : truth.shut, settled: core.asked, read: core.asked, turn: truth.turn + 1 } };
}

function check(world: World, next: Rule) {
  const { core, truth } = world;
  if (open(core)) {
    const owner = ownerOf(core.token!, world.ended);
    if (truth.page && owner !== 'nobody' && owner !== truth.page) fail(1, `the page of ${truth.page} would write with ${core.token}`);
    if (truth.shut) fail(2, `the page of ${truth.page} may write after ${truth.shut} was seen`);
  }
  // The person of the page signs in again, and a read sent after that is answered.
  const who = truth.page ?? 'ada';
  const token = `${who}#back`;
  const asked = next(core, { type: 'asked' });
  const back = next(asked, { type: 'read', ticket: asked.asked, quiet: false, who, token });
  if (!open(back) || back.token !== token) fail(4, `${who} is back and still cannot write`);
}

// Worlds that differ only by the names of tokens and by how far the counters are go on in the same way.
function keyOf({ core, now, flights, truth, ended }: World): string {
  const names = new Map<string, string>();
  const name = (token: string | undefined) => token && (names.get(token) ?? names.set(token, `${ownerOf(token, ended)}${names.size}`).get(token));
  return JSON.stringify([
    [core.page, core.other, name(core.token), name(core.signIn), String(core.seen), core.asked - core.applied],
    [now.who, name(now.token)],
    flights.map((flight) => (flight.kind === 'read' ? ['read', core.asked - flight.ticket, flight.quiet, flight.then.who, name(flight.then.token)] : [flight.did, core.hands - flight.hands, truth.turn - flight.turn, name(flight.sent), flight.then.who, name(flight.then.token)])),
    [truth.page, truth.shut, name(truth.own), core.asked - truth.settled, core.asked - truth.read],
  ]);
}

/** Goes through every sequence of up to `length` events; answers how many there are, and in how many different worlds they end. */
function explore(next: Rule, length = depth): { sequences: number; worlds: number } {
  const start: World = { core: nobodyYet, now: { who: 'ada', token: 'ada#0' }, flights: [], truth: { page: undefined, shut: undefined, own: undefined, settled: 0, read: 0, turn: 0 }, made: 1, ended: [] };
  let level = new Map<string, { world: World; ways: number; path: string[] }>();
  // From a page of Ada, one of nobody, and a client that was given no state.
  for (const world of [start, supplied(start, next), supplied({ ...start, now: { who: null, token: 'nobody#0' } }, next)]) level.set(keyOf(world), { world, ways: 1, path: [JSON.stringify(world.core)] });
  let sequences = 0;
  let worlds = level.size;
  for (let step = 0; step < length; step += 1) {
    const reached: typeof level = new Map();
    for (const { world, ways, path } of level.values()) {
      const taken = steps(world, next);
      for (;;) {
        let label = '';
        try {
          const one = taken.next();
          if (one.done) break;
          label = one.value[0];
          const after = one.value[1];
          check(after, next);
          sequences += ways;
          const key = keyOf(after);
          const known = reached.get(key);
          if (known) known.ways += ways;
          else reached.set(key, { world: after, ways, path: [...path, label] });
        } catch (error) {
          (error as Error).message += `\n  ${[...path, label].join('\n  ')}`;
          throw error;
        }
      }
    }
    level = reached;
    worlds += level.size;
  }
  return { sequences, worlds };
}

test('no order of events lets a page write for another person, blocks it by mistake or leaves it without a way out', () => {
  const done = explore(nextPagePerson);
  // Fewer means that the model lost some of its steps, and the test some of its worth.
  assert.isAbove(done.sequences, 7_000_000);
});

// The rule with one part taken out, and the invariant that has to notice.
const without: [string, number, Rule][] = [
  ['the token of a state that names nobody is anybody\'s', 1, (state, event) => (event.type === 'read' && event.who === undefined && event.ticket > state.applied ? { ...state, token: event.token } : nextPagePerson(state, event))],
  ['a sign-in only begun keeps the person of the page', 1, (state, event) => {
    const next = nextPagePerson(state, event);
    return event.type === 'operation' && event.who === null ? { ...next, page: undefined, other: undefined } : next;
  }],
  ['a sign-in that does not say who leaves no token', 1, (state, event) => {
    const next = nextPagePerson(state, event);
    return event.type === 'operation' && event.who === undefined && event.token !== event.sent ? { ...next, token: event.token } : next;
  }],
  ['another person blocks', 2, (state, event) => {
    const next = nextPagePerson(state, event);
    return next.other === undefined ? next : { ...next, other: undefined, token: state.token };
  }],
  ['a write that was under way lifts no block', 2, (state, event) => {
    const next = nextPagePerson(state, event);
    return event.type === 'operation' && event.who === next.page && next.other !== undefined ? { ...next, other: undefined, token: event.token } : next;
  }],
  ['only a read sent after the other person was seen lifts it', 2, (state, event) => {
    const next = nextPagePerson(state, event);
    return event.type === 'read' && next.other !== undefined && next !== state ? { ...next, applied: event.ticket } : next;
  }],
  ['a read from before the page changed hands does not count', 3, (state, event) => nextPagePerson(event.type === 'read' ? { ...state, applied: 0 } : state, event)],
  ['the page remembers its own sign-in', 3, (state, event) => ({ ...nextPagePerson(state, event), signIn: undefined })],
  ['the person of the page lifts the block', 4, (state, event) => (event.type === 'read' && state.other !== undefined ? state : nextPagePerson(state, event))],
];

for (const [part, invariant, rule] of without) {
  test(`it notices a rule without: ${part}`, () => {
    let failure: { rule?: number; message?: string } = {};
    try {
      explore(rule);
    } catch (error) {
      failure = error as typeof failure;
    }
    assert.strictEqual(failure.rule, invariant, failure.message);
  });
}
