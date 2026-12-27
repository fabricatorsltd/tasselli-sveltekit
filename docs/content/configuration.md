# Read and validate settings per request

Every Kit module receives its settings through one function of the request, `config(event)`, instead of reading
`process.env`. The same core therefore runs on Node and on Cloudflare Workers.

## Choose a source

| Factory | Subpath | Runtime | Reads |
| --- | --- | --- | --- |
| `bffConfigFromEnv(options)` | `@tasselli/sveltekit-bff/config/node` | Node only | `process.env`, on every call; with `secretFiles` also [secrets from files](#secrets-from-files), once |
| `bffConfigFromBindings(options)` | `@tasselli/sveltekit-bff/config` | Workers-safe | the object `options.bindings(event)` returns |
| `defineBffConfig(read, options)` | `@tasselli/sveltekit-bff/config` | Workers-safe | any source: `read(event)` returns the raw settings |

```ts
// Node
const config = bffConfigFromEnv({ envPrefix: 'APP_' });

// Cloudflare Workers
import { env } from 'cloudflare:workers';
const config = bffConfigFromBindings({ envPrefix: 'APP_', bindings: () => env });

// Any other source, for example settings resolved by the host
const config = defineBffConfig(() => ({
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: secrets.bff,
  locales: ['en', 'de'],
  baseLocale: 'en',
}));
```

`config(event)` returns frozen settings. Each distinct set of values is validated once and cached, so calling it on
every request is cheap, and the `presentation` object it returns stays the same object across requests.

## Variables

Names below follow the prefix, `APP_` by default (`envPrefix` must be upper case and end with `_`).

| Variable | Setting | Required | Rule |
| --- | --- | --- | --- |
| `PUBLIC_ORIGIN` | `publicOrigin` | yes | HTTPS origin, no path, no credentials |
| `BACKEND_ORIGIN` | `backend.origin` | without `BACKEND_BINDING` | HTTPS origin, different from the public origin; with `BACKEND_BINDING`, HTTP or HTTPS |
| `BACKEND_BINDING` | `backend.binding` | without `BACKEND_ORIGIN` | the name of the platform binding that reaches the backend: a letter or `_`, then up to 63 letters, digits or `_` |
| `FORWARD_PUBLIC_ORIGIN` | `forwardPublicOrigin` | no | `true` or `false`, default `false`; `true` only with `BACKEND_BINDING`. [Tells a backend reached over HTTP the public address](transport.md#tell-the-backend-the-public-address) |
| `BFF_SECRET` | `bffSecret` | yes | 32 to 4096 characters, surrounding spaces not counted, that a request header can carry: no line break or null character inside (one at the end is fine); plain ASCII is safest; at least 5 different characters, which any random value has |
| `TRACE_SECRET` | `traceSecret` | no | same rules, different from the BFF secret |
| `SUPPORTED_LOCALES` | `presentation.locales` | yes | comma-separated, at most 100, no duplicates |
| `DEFAULT_LOCALE` | `presentation.baseLocale` | yes | one of the locales |
| `SUPPORTED_TIMEZONES` | `presentation.timeZones` | no | comma-separated IANA zones, at most 500; absent allows every zone |
| `DEFAULT_TIMEZONE` | `presentation.defaultTimeZone` | no | IANA zone, default `UTC`; must be listed when `SUPPORTED_TIMEZONES` is set |
| `PROVIDERS` | `providers` | no | comma-separated provider ids: a lower-case letter, then up to 31 lower-case letters, digits or `-` |

Without either backend variable the configuration fails closed. `settings.backend` says which one applies:
`{ kind: 'origin', origin }`, or `{ kind: 'binding', binding, origin }` when `BACKEND_BINDING` is set. The transport
then sends through that binding (see [Reach the backend through a binding](transport.md#reach-the-backend-through-a-binding));
`BACKEND_ORIGIN` next to it only names the scheme and the `Host` the binding receives and is never resolved publicly.

Read only with `sealedContext: true` (the sealed context store):

| Variable | Setting | Rule |
| --- | --- | --- |
| `STATE_DIRECTORY` | `store.directory` | absolute path; not read with `contextStore: 'shared'` |
| `STATE_KEY` | `store.key` | 32 random bytes as unpadded base64url (43 characters), with at least 5 different characters; different from the BFF secret and the trace secret, which the backend receives |
| `STATE_KEY_PREVIOUS` | `store.previousKey` | optional: the state key before a [change of it](#change-the-state-key), in the same form |
| `CONTEXT_COOKIE` | `store.contextCookie` | a valid `__Host-` cookie name, default `__Host-app-context` |
| `SINGLE_NODE` | `store.singleNode` | must be `true`: the file store serves a single node; not read with `contextStore: 'shared'` |

`settings.store` is `{ kind: 'file', directory, key, contextCookie, singleNode: true }` by default, or
`{ kind: 'shared', key, contextCookie }` with `contextStore: 'shared'`, for a store every instance shares (the
Durable Object store on Workers). With a shared store the context layer refuses a single-node store such as the file
store (503 `Bff.InvalidConfiguration`).

A list with no entries (an empty or blank value) counts as absent.

### Change the state key

`STATE_KEY` seals the stored contexts and the Kit's own cookies, and every CSRF token derives from it. Replaced alone, it
opens none of them any more, and everyone signs in again. To keep the sessions, set the old key as `STATE_KEY_PREVIOUS`
beside the new one. The previous key opens what it sealed and admits the pages opened before the change; everything new is
sealed under `STATE_KEY`, and a stored context moves to it with its next write.

- **With one server** (the file store), set both and restart.
- **With a shared store, or a deployment that replaces the instances one by one**, change in two steps. First deploy the
  current key as `STATE_KEY` and the new one as `STATE_KEY_PREVIOUS` everywhere, then swap the two. An instance that does not
  know the key of a record takes the browser for a new visitor, and signs that person out for good.
- Unset the previous key once the lifetime of a context (`lifetimeMs`, 30 days by default) has passed since the last instance
  took the new one. A context without a write in that time has expired by then. A device the person chose to remember may be
  asked for the second factor once more. Nothing unsets it for you: while it is set, each start logs one `[config]` warning, when
  the settings are read first.
- **Do not set a key that may have leaked** as the previous one: whoever holds it could go on opening and making what it
  seals. Replace it alone, and everyone signs in again.

A key this Kit refuses, because it has too few different characters or equals another secret, cannot be the `STATE_KEY` of the
first step. Where it equals another secret, replace that other one instead. Otherwise set the new key and the refused one as the
previous in one go: people stay signed in only when every instance changes at once. Such a key is easy to guess, or known to the
backend, so replacing it alone is the safer choice.

Create a key with `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`.

### Secrets from files

With `bffConfigFromEnv({ secretFiles: true })`, `BFF_SECRET`, `TRACE_SECRET`, `STATE_KEY` and `STATE_KEY_PREVIOUS` can each
come from a file, as container platforms mount secrets: set the variable with the suffix `_FILE` to the path instead. Without the option a
`_FILE` variable is not read.

```sh
APP_BFF_SECRET_FILE=/run/secrets/bff_secret
APP_STATE_KEY_FILE=/run/secrets/state_key
```

- One newline at the end of the file is removed and nothing else; the value then passes the same checks as the variable.
- A variable and its `_FILE` both set are an [invalid configuration](#handle-an-invalid-configuration): neither wins, so a
  start script that exports the variable from the file itself keeps the option off or unsets one of the two. An empty
  variable counts as unset.
- A file that cannot be read, is empty or is not UTF-8 text is an invalid configuration too, and no default replaces it.
  These issues are reported before the other settings are checked, and name the variable, never the path or the content.
- Each file is read once, when `bffConfigFromEnv` is called at the start of the server. A changed secret
  needs a restart, and a changed `STATE_KEY` also [its previous value](#change-the-state-key).
- `STATE_KEY_FILE` and `STATE_KEY_PREVIOUS_FILE` are read only with `sealedContext: true`, as their variables. No other variable takes the suffix, and
  `bffConfigFromBindings` reads no file: on Workers a secret is a binding.

## Options

| Option | Effect |
| --- | --- |
| `envPrefix` | Variable prefix (environment factories only). |
| `defaults` | Values used when the source has none, for example the locales the host compiles: `{ locales: ['en', 'de'], baseLocale: 'en' }`. The source wins when it sets a value. |
| `knownProviders` | Provider ids the host registered. Any other configured id becomes a configuration error instead of being ignored. |
| `sealedContext` | Require and validate the store variables. |
| `contextStore` | With `sealedContext`: `'file'` (default) or `'shared'`. `'shared'` stops reading `STATE_DIRECTORY` and `SINGLE_NODE`. Any other value, or `contextStore` without `sealedContext`, throws `TypeError`. |
| `bindings` | `bffConfigFromBindings` only, required: returns the bindings for a request. |
| `env` | `bffConfigFromEnv` only: a record to read instead of `process.env`, for tests. |
| `secretFiles` | `bffConfigFromEnv` only: take each secret from the file its `_FILE` variable names ([secrets from files](#secrets-from-files)). |

## Handle an invalid configuration

An invalid configuration throws `BffConfigurationError` on every request: `code` is `Bff.InvalidConfiguration`,
`status` is `503`, and `issues` lists every problem by variable name without echoing any value. A source that throws
or returns nothing produces the same error. Log `issues` with the trace id and answer 503; never send `issues` to
the browser:

```ts
try {
  settings = config(event);
} catch (error) {
  if (!(error instanceof BffConfigurationError)) throw error;
  console.error(`[trace ${traceId}] ${error.issues.join('; ')}`);
  return Response.json({ code: error.code, traceId }, { status: 503 });
}
```

A later release moves this into the Kit's `createHandle`.
