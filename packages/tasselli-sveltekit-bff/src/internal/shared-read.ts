// What the parallel calls of one request share: an answer under way, and one that arrived a few seconds ago at most. A
// render ends well within that; a request that stays open (a stream) then sees what other requests changed meanwhile.
export interface SharedRead<T> {
  answer: Promise<T>;
  /** When the answer arrived; absent while it is under way. */
  at?: number;
}

const sharedReadMs = 5_000;

export function shareable(read: SharedRead<unknown>): boolean {
  if (read.at === undefined) return true;
  const age = Date.now() - read.at;
  return age >= 0 && age < sharedReadMs;
}
