// Whose page this is, and which token its writes may carry: the one rule of the client, kept apart so that every order of
// answers can be tried (`page-person.test.ts`). Internal: no entry of the package exports it.
//
// A page shows the data of one person and holds what they typed. Another person can sign in in the same browser at any
// moment, and the token the BFF then hands out writes for them.

export interface PagePerson {
  /** Whose data the page shows; undefined for a page of nobody. */
  readonly page: string | undefined;
  /** Another person was seen signed in under the page: it writes nothing while this is set. */
  readonly other: string | undefined;
  /** The token of the next write; undefined when a read has to give one first. */
  readonly token: string | undefined;
  /** The token of an operation of the page that signed somebody in, or out, without the client learning whom. */
  readonly signIn: string | undefined;
  /** How often the page changed hands: a state it supplied, its own sign-in or sign-out, the first person it saw. An
   * operation sent before the last time says nothing of now. */
  readonly hands: number;
  /** The person last seen, null for nobody, and how often that changed: an operation begun before a change is stale. */
  readonly seen: string | null | undefined;
  readonly epoch: number;
  /** The number of the last read sent, and up to which one the answers come too late to count. */
  readonly asked: number;
  readonly applied: number;
}

/** `who`: the person, null for nobody signed in, undefined when the state is unavailable and cannot say. */
export type PageEvent =
  | { type: 'supplied'; who: string | null | undefined; token: string }
  | { type: 'asked' }
  /** `quiet`: a read the page makes on its own (`renew: false`). */
  | { type: 'read'; ticket: number; quiet: boolean; who: string | null | undefined; token: string }
  /** `sent`: the token it went with, and `hands` at that moment. `anonymous`: nobody is signed in, by an answer without a session error. */
  | { type: 'operation'; hands: number; sent: string; who: string | null | undefined; anonymous: boolean; token: string }
  | { type: 'refused'; sent: string };

export const nobodyYet: PagePerson = { page: undefined, other: undefined, token: undefined, signIn: undefined, hands: 0, seen: undefined, epoch: 0, asked: 0, applied: 0 };

const saw = (state: PagePerson, who: string | null | undefined): PagePerson =>
  who === state.seen ? state : { ...state, seen: who, epoch: state.seen === undefined ? state.epoch : state.epoch + 1 };

/** The state after `event`; the same object when the event counts for nothing. */
export function nextPagePerson(state: PagePerson, event: PageEvent): PagePerson {
  switch (event.type) {
    case 'asked':
      return { ...state, asked: state.asked + 1 };

    case 'refused':
      return state.token === event.sent ? { ...state, token: undefined } : state;

    case 'supplied':
      if (event.who === undefined) return state.page === undefined ? { ...state, token: event.token } : state;
      return saw({ ...state, page: event.who ?? undefined, other: undefined, signIn: undefined, hands: state.hands + 1, token: event.token, applied: state.asked }, event.who);

    case 'read': {
      const { who, token, ticket, quiet } = event;
      if (ticket <= state.applied) return state;
      // The token of an unavailable state can be anybody's: only a page of nobody takes it.
      if (who === undefined) return state.page === undefined ? { ...state, token } : state;
      if (who === null) return quiet && state.page !== undefined ? state : saw({ ...state, token, applied: ticket }, null);
      // The context the page's own sign-in made, read at last.
      const own = token === state.signIn;
      if (own || state.page === undefined || who === state.page) return saw({ ...state, page: who, other: undefined, hands: own || state.page === undefined ? state.hands + 1 : state.hands, token, applied: own ? state.asked : ticket }, who);
      // Every read sent so far may be from before this one saw them: only a later one shows that they left.
      return saw({ ...state, other: who, token: undefined, applied: state.asked }, quiet ? state.seen : who);
    }

    case 'operation': {
      const { who, token } = event;
      // Every sign-in and sign-out moves the browser to a new context, which has a new token. Two other things change it: a
      // context record the BFF cannot read, and a planned change of its state key (`STATE_KEY_PREVIOUS`). A cancel after one
      // of them looks like a sign-out. Accepted: both are rare, and nothing in the answer tells them apart.
      const changed = token !== event.sent;
      const late = event.hands !== state.hands;
      if (late || who === undefined) {
        if (!changed) return state;
        // Remembered: a later read tells whose context it is. Before that only a page of nobody writes with its token.
        return { ...state, token: late ? state.token : state.page === undefined ? token : undefined, signIn: token };
      }
      if (who === null) {
        // A sign-out. Without a new token it is a sign-in only begun, or given up: what the page shows is still theirs.
        const out = changed && event.anonymous && state.other === undefined;
        return saw({ ...state, page: out ? undefined : state.page, hands: out ? state.hands + 1 : state.hands, token: changed ? token : state.token, applied: changed ? state.asked : state.applied }, null);
      }
      if (who === state.page) {
        // It may be from before another person was seen, so it lifts no block.
        if (state.other !== undefined) return state;
        if (changed) return saw({ ...state, hands: state.hands + 1, token, applied: state.asked }, who);
        return who === state.seen ? { ...state } : state;
      }
      // A sign-in of the page as somebody else, or the first person a page of nobody hears of.
      return saw({ ...state, page: who, other: who === state.other ? undefined : state.other, hands: state.hands + 1, token, applied: state.asked }, who);
    }
  }
}
