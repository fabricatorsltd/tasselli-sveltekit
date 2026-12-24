// The fixture's Node entry for realtime and the one-click unsubscribe forwarder: adapter-node's build with the Kit's
// upgrade listener (node server.js instead of node build/index.js). The hub's CA comes from the environment: the
// realtime smoke test makes one per run, and FIXTURE_BUILD names the second build it makes with an instrumentation
// entry. The unsubscribe forwarder reads the backend origin and the BFF secret from the same variables as the app.
// FIXTURE_HTTPS_CERT and FIXTURE_HTTPS_KEY name the files of the HTTPS listener; without them the server speaks plain HTTP.
import { readFileSync } from 'node:fs';
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';
import { startNodeServer } from '@tasselli/sveltekit-bff/node-server';

const ca = process.env.FIXTURE_REALTIME_CA;
const { FIXTURE_HTTPS_CERT: certFile, FIXTURE_HTTPS_KEY: keyFile } = process.env;
await startNodeServer({
  build: process.env.FIXTURE_BUILD ?? new URL('./build/', import.meta.url),
  ...(certFile ? { https: { certFile, keyFile } } : {}),
  realtime: { ...(ca ? { tls: { ca: readFileSync(ca) } } : {}), shutdownSpreadMs: Number(process.env.FIXTURE_SHUTDOWN_SPREAD_MS ?? 5_000) },
  unsubscribe: { config: bffConfigFromEnv({ envPrefix: 'FIXTURE_', secretFiles: true, defaults: { locales: ['en', 'de'], baseLocale: 'en' } }) },
});
