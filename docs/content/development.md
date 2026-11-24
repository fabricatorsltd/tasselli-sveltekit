# Harden the development server

Two build-time helpers from `@fabricatorsltd/tasselli-sveltekit-tools`, for `vite dev` and local scripts.

## hardenDevServer

```ts
// vite.config.ts
import { hardenDevServer } from '@fabricatorsltd/tasselli-sveltekit-tools';

export default defineConfig({ plugins: [hardenDevServer(), sveltekit({ adapter: adapter() })] });
```

Active in `vite dev` only:

- A malformed URI (`/%ZZ`) answers 400 `Malformed URI`, as the production server does, instead of a 500 from the
  dev asset middleware.
- Query strings never reach the logs: in request lines (`GET /auth/callback?code=...`) and absolute URLs, the query
  becomes `?[query]`, so OIDC codes, state and reset tokens are not written to a log file. This applies to Vite's
  logger and, unless `streams: false`, to everything written to stdout and stderr while the server runs.

`redactQuery(text)` applies the same rule to any text, for a product's own logging.

## acquireInstance

```ts
import { acquireInstance } from '@fabricatorsltd/tasselli-sveltekit-tools';

const release = await acquireInstance('.dev-state'); // throws when another process owns the directory
try {
  await server.listen();
} finally {
  await release();
}
```

One process per directory: a dev server per checkout, or the single process allowed to own a file-based store. The
lock is a file (`instance.lock`, option `name`) holding the owner's process id, created exclusively; it is also
removed when the process exits. A refusal throws `InstanceLockError` with `reason`:

| Reason | Meaning |
| --- | --- |
| `held` | A running process owns the directory |
| `stale` | The owner is gone; check that no other host shares the directory, remove the file, restart. With `replaceStale: true` the lock is taken over instead |
| `invalid` | The lock file does not hold a process id |
