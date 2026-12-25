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
| `BFF_SECRET` | `bffSecret` | yes | 32 to 4096 characters, surrounding spaces not counted, that a request header can carry: no line break or null character inside (one at the end is fine); plain ASCII is safest |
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
| `STATE_KEY` | `store.key` | 32 bytes as unpadded base64url (43 characters) |
| `CONTEXT_COOKIE` | `store.contextCookie` | a valid `__Host-` cookie name, default `__Host-app-context` |
| `SINGLE_NODE` | `store.singleNode` | must be `true`: the file store serves a single node; not read with `contextStore: 'shared'` |

`settings.store` is `{ kind: 'file', directory, key, contextCookie, singleNode: true }` by default, or
`{ kind: 'shared', key, contextCookie }` with `contextStore: 'shared'`, for a store every instance shares (the
Durable Object store on Workers). With a shared store the context layer refuses a single-node store such as the file
store (503 `Bff.InvalidConfiguration`).

A list with no entries (an empty or blank value) counts as absent.

### Secrets from files

With `bffConfigFromEnv({ secretFiles: true })`, `BFF_SECRET`, `TRACE_SECRET` and `STATE_KEY` can each come from a file, as
container platforms mount secrets: set the variable with the suffix `_FILE` to the path instead. Without the option a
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
- Each file is read once, when `bffConfigFromEnv` is called at the start of the server. The Kit holds one value of each
  secret and no previous one, so a rotated secret needs a restart. After a change of `STATE_KEY` the stored contexts cannot
  be opened any more and everyone signs in again.
- `STATE_KEY_FILE` is read only with `sealedContext: true`, as `STATE_KEY`. No other variable takes the suffix, and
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
