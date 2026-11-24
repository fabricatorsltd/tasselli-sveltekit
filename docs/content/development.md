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

The stream redaction is installed once per process and stays for its lifetime, also after the dev server closes, so
a Vite restart cannot turn it off. `redactQuery(text)` applies the same rule to any text, for a product's own logging.

## acquireInstance

```ts
// scripts/dev.mjs
import { createServer } from 'vite';
import { acquireInstance } from '@fabricatorsltd/tasselli-sveltekit-tools';

const release = await acquireInstance('.dev-state'); // throws when another process owns the directory
const server = await createServer({ configFile: 'vite.config.ts' });
const close = async () => {
  await server.close();
  await release();
  process.exit(0);
};
process.once('SIGINT', close);
process.once('SIGTERM', close);
await server.listen();
```

Release the lock from the host's shutdown path, as above. Not from the HTTP server's `close` event: Vite closes the
old HTTP server on every config restart while the dev server keeps running.

One process per directory: a dev server per checkout, or the single process allowed to own a file-based store. The
lock is a file (`instance.lock`, option `name`) holding the owner's process id, created exclusively. It is also
removed when the process exits. Node runs no exit handlers when a signal ends the process, so for SIGINT and SIGTERM
that nothing else handles, the lock is released and the signal raised again, and the process ends at once as it
would have. When the host or a tool handles the signal (registered before or after the lock), the lock is left
alone until the host's shutdown path releases it, so it never disappears while the process still writes.
`releaseOnSignals: false` turns the signal handling off. A refusal throws `InstanceLockError` with `reason`:

| Reason | Meaning |
| --- | --- |
| `held` | A running process owns the directory |
| `stale` | The owner is gone; check that no other host shares the directory, remove the file, restart. With `replaceStale: true` the lock is taken over instead |
| `invalid` | The lock file does not hold a process id |

A second `acquireInstance` for the same directory in the same process is refused as `held`. A lock left by a crash
can name a process id the system has since reused for another process; it then reads as `held` until removed by hand.
`replaceStale` moves the stale lock aside atomically and discards it only if it still names the dead process; a lock
another process took in the meantime is put back, when nothing else took the path first, and reported as `held`.
This narrows the window for processes starting at the same moment without closing it for three or more; use it for
a dev server, not for a shared store. A crash during the takeover can leave an `instance.lock.stale-*` file, which
is safe to delete.

The BFF context file store has its own lock, `store.lock`, with the same `replaceStale` option and a takeover after
a crash of the same process id; see [the context store](session.md#the-context-store).

## Browser checks

The [SEO checks](seo-checks.md) drive Chromium through Playwright. Install the browser once per machine before running
them locally, or before `npm run verify` in the Kit repository:

```sh
npx playwright install chromium
```
