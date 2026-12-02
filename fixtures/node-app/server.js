// The fixture's Node entry for realtime: adapter-node's build with the Kit's upgrade listener (node server.js instead
// of node build/index.js). The hub's CA comes from the environment: the realtime smoke test makes one per run, and
// FIXTURE_BUILD names the second build it makes with an instrumentation entry.
import { readFileSync } from 'node:fs';
import { startNodeServer } from '@tasselli/sveltekit-bff/node-server';

const ca = process.env.FIXTURE_REALTIME_CA;
await startNodeServer({
  build: process.env.FIXTURE_BUILD ?? new URL('./build/', import.meta.url),
  realtime: { ...(ca ? { tls: { ca: readFileSync(ca) } } : {}), shutdownSpreadMs: Number(process.env.FIXTURE_SHUTDOWN_SPREAD_MS ?? 5_000) },
});
