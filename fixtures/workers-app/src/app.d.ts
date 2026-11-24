import type { HandleLocals } from '@fabricatorsltd/tasselli-sveltekit-bff/hooks';

declare global {
  namespace App {
    interface Error {
      id?: string;
    }
    interface Locals extends HandleLocals {}
  }
}

export {};
