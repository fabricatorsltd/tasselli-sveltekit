import type { AuthIdentity, AuthState, OperationAnswer } from '@tasselli/sveltekit-presentation/client';
import { assert, test } from 'vitest';
import type { CeremonyAnswer, CeremonyState } from './ceremonies.ts';
import type { AuthenticationState } from './session.ts';

// The presentation client mirrors the BFF state without importing this package; `npm run check` fails here when the
// two shapes drift apart.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Product = { theme: string };

const stateInSync: Same<AuthState<Product>, CeremonyState<Product>> = true;
const unknownProductInSync: Same<AuthState, CeremonyState> = true;
const answerInSync: Same<OperationAnswer<unknown, Product>, CeremonyAnswer<Product>> = true;
// An optional member missing on one side still passes `Same`: the members a screen counts on are compared by name.
type EndOf<T extends { session: { endsAt?: unknown }; serverTime?: unknown }> = [T['session']['endsAt'], T['serverTime']];
const endInSync: Same<EndOf<Pick<AuthIdentity, 'session' | 'serverTime'>>, [string | undefined, string | undefined]> = true;
const endFromBff: Same<EndOf<Pick<AuthenticationState, 'session' | 'serverTime'>>, [string | undefined, string | undefined]> = true;
type UnrenewedTime<T extends { status: string }> = 'serverTime' extends keyof Extract<T, { status: 'unavailable' }> ? Extract<T, { status: 'unavailable' }>['serverTime'] : never;
const unrenewedInSync: Same<[UnrenewedTime<AuthState>, UnrenewedTime<CeremonyState>], [string | undefined, string | undefined]> = true;

test('the client AuthState is the BFF CeremonyState', () => {
  assert.isTrue(stateInSync && unknownProductInSync && answerInSync && endInSync && endFromBff && unrenewedInSync);
});
