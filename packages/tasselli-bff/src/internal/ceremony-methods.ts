import type { CeremonyEntry } from '../ceremonies.ts';

/** The browser methods an operation answers; any other is a 405. */
export const ceremonyMethods = (entry: CeremonyEntry): readonly ('GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE')[] =>
  entry.kind === 'read' ? ['GET'] : (entry.methods ?? (entry.method === 'POST' ? ['POST'] : ['POST', entry.method]));
