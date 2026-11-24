import type { HandleLocals } from '@fabricatorsltd/tasselli-sveltekit-bff/hooks';

declare global {
  namespace App {
    interface Error {
      traceId?: string;
    }
    interface Locals extends HandleLocals {
      /** The signed-in person, set for private routes only. */
      user?: string;
    }
  }
}

export {};
