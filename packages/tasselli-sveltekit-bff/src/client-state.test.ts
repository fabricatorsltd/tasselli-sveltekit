import type { AuthState, OperationAnswer } from '@fabricatorsltd/tasselli-sveltekit-presentation/client';
import { assert, test } from 'vitest';
import type { CeremonyAnswer, CeremonyState } from './ceremonies.ts';

// The presentation client mirrors the BFF state without importing this package; `npm run check` fails here when the
// two shapes drift apart.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Product = { theme: string };

const stateInSync: Same<AuthState<Product>, CeremonyState<Product>> = true;
const unknownProductInSync: Same<AuthState, CeremonyState> = true;
const answerInSync: Same<OperationAnswer<unknown, Product>, CeremonyAnswer<Product>> = true;

test('the client AuthState is the BFF CeremonyState', () => {
  assert.isTrue(stateInSync && unknownProductInSync && answerInSync);
});
