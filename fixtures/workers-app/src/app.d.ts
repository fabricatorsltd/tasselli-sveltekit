import type { ResolvedPresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/presentation';
import type { TraceLocals } from '@fabricatorsltd/tasselli-sveltekit-bff/trace';

declare global {
  namespace App {
    interface Locals extends TraceLocals {
      presentation?: ResolvedPresentation;
    }
  }
}

export {};
