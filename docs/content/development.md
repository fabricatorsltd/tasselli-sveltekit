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
const server = await createServer({ configFile: 'vite.config.ts' });
server.httpServer?.once('close', () => void release());
await server.listen();
```

One process per directory: a dev server per checkout, or the single process allowed to own a file-based store. The
lock is a file (`instance.lock`, option `name`) holding the owner's process id, created exclusively. Release it when
the server closes; it is also removed when the process exits, and on SIGINT and SIGTERM (Ctrl+C), since Node runs no
exit handlers when a signal ends the process. When nothing else handles the signal it is raised again after the
release, so the process still ends; `releaseOnSignals: false` leaves signals to the host. A refusal throws
`InstanceLockError` with `reason`:

| Reason | Meaning |
| --- | --- |
| `held` | A running process owns the directory |
| `stale` | The owner is gone; check that no other host shares the directory, remove the file, restart. With `replaceStale: true` the lock is taken over instead |
| `invalid` | The lock file does not hold a process id |

A second `acquireInstance` for the same directory in the same process is refused as `held`. A lock left by a crash
can name a process id the system has since reused for another process; it then reads as `held` until removed by hand.
`replaceStale` removes a stale lock only if it still names the stale process, which narrows but does not remove the
window in which two processes starting at the same moment could both replace it.
