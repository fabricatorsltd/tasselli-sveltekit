import type { ResolvedPresentation } from '@fabricatorsltd/sveltekit-presentation/presentation';
import type { TraceLocals } from '@fabricatorsltd/sveltekit-bff/trace';

declare global {
  namespace App {
    interface Locals extends TraceLocals {
      presentation?: ResolvedPresentation;
    }
  }
}

export {};
