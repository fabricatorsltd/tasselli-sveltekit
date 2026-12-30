import type { RequestHandler } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { createRealtimeGate, type RealtimeHub, type RealtimeOptions } from '@tasselli/bff/realtime';
import type { Bff } from './index.ts';

// The SvelteKit handle over the realtime gate of the core, which is not exported here.
export { realtimeDefaults, realtimeSessionChangedReason, realtimeSignedOutReason, realtimeSinkKey, realtimeSinkVersion } from '@tasselli/bff/realtime';
export type { RealtimeAdmission, RealtimeConnectResult, RealtimeEndCause, RealtimeHub, RealtimeLimits, RealtimeOptions, RealtimeProbeAnswer, RealtimeUpgradeSink } from '@tasselli/bff/realtime';

export interface Realtime {
  /** First in `sequence(realtime.handle, kitHandle, productHandle)`. */
  handle: Handle;
  /** The POST the client helper calls before every connect (mount it at the path the helper uses). */
  prepare: RequestHandler;
  readonly prefix: string;
  readonly hubs: readonly RealtimeHub[];
}

/** Builds the realtime gate, the Workers relay, the prepare handler and the sign-out registry for one `createBff`. */
export function createRealtime<Product, State>(bff: Bff<Product, State>, options: RealtimeOptions): Realtime {
  const { connect, prepare, prefix, hubs } = createRealtimeGate(bff, options);
  const handle: Handle = async ({ event, resolve }) => (await connect(event)) ?? resolve(event);
  return Object.freeze({ handle, prepare, prefix, hubs });
}
