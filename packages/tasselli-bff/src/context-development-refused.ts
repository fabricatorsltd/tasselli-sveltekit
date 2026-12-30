// What `/context/development` holds outside a development server: see context-development.ts.
import type { ContextStore } from './context.ts';

/** Throws: the store of a development server is not in this build. */
export function developmentContextStore(): ContextStore {
  throw new Error('developmentContextStore runs in a development server only: this program resolved @tasselli/bff/context/development without the export condition "development". Use durableObjectContextStore or fileContextStore.');
}
