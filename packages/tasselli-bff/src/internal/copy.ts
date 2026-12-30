// Which copy of this package made a layer, a session or an elevation. What the package knows of them is in the WeakMaps of the copy that
// made them: another copy finds nothing there, and would run a session without its lock per browser. The key is shared by
// every copy and the value is this one's own. Enumerable, so a wrapper made with a spread keeps it.
const copyKey = Symbol.for('tasselli.bff.copy');
const copy = Symbol('tasselli.bff.copy');

export function markCopy<T extends object>(made: T): T {
  return Object.assign(made, { [copyKey]: copy });
}

/** Throws for an object another copy made. One without a mark is a product's own, and passes. */
export function refuseOtherCopy(caller: string, what: string, made: object | null | undefined): void {
  const mark = (made as Record<symbol, unknown> | null | undefined)?.[copyKey];
  if (mark !== undefined && mark !== copy) throw new TypeError(`${caller} got a ${what} made by another copy of @tasselli/bff: install one version of the Kit packages, and make the ${what} and use it in the same bundle.`);
}
