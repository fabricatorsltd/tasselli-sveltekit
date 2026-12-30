// What `/context/development` holds outside a development server: see context-development.ts.
import type { ContextStore } from './context.ts';

/** Throws: the store of a development server is not in this build. */
export function developmentContextStore(): ContextStore {
  throw new Error('developmentContextStore runs in vite dev only: this build resolved @tasselli/sveltekit-bff/context/development without the export condition "development". Use durableObjectContextStore or fileContextStore.');
}
