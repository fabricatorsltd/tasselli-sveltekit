import type { HandleLocals } from '@tasselli/sveltekit-bff/hooks';

declare global {
  namespace App {
    interface Error {
      traceId?: string;
    }
    interface Locals extends HandleLocals {}
  }
}

export {};
