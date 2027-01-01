# Confirm an email address by code

A signed-in person confirms their email address with a short code from the mail, or with a link the mail carries.
Tasselli 0.30 maps the routes (`MapTasselliEmailConfirmation`). The Kit owns the BFF entries, which keep the challenge
id on the server, the screen with its code input, and forms that work without JavaScript. The product owns the
backend configuration, the address being confirmed, the mail and its templates. Written against Tasselli 0.30.0. For a confirmation link opened by someone who is not signed in yet (at sign-up),
see [confirm an email address by link](email-confirmation.md).

## How it works

1. The person, signed in, presses **Email me a code**. The browser POSTs the operation `/email-confirmation/request`.
   The BFF calls `POST /auth/identity/email-confirmation/request` with the session's cookies and CSRF token. The
   browser sends no address: the backend asks the product which address the person is confirming.
2. Tasselli mails a code, or a link in Link mode, through the product's mailer. It answers 202 with the mode, the
   expiry and, in Code mode, the code format and a challenge id. The answer is the same whether a mail went out, was
   throttled, failed or had no address to go to.
3. The BFF keeps the challenge id in the browser's context, bound to the backend binding it was requested under. The
   browser gets `{ mode, codeFormat, expiresAt, resendAt }`, never the challenge id.
4. The person types the code: six digits (Numeric) or six characters of A-Z and 0-9 (Alphanumeric), shown and mailed
   as `123 456`. The BFF checks it against the held format, normalizes it (separators stripped, upper-cased) and sends
   it with the held challenge id to `/code`.
5. Tasselli confirms once and calls the product's `ConfirmedAsync`. The BFF drops the challenge and answers
   `{ confirmed: true, address }`.

## Both formats

| | Numeric (default) | Alphanumeric |
| --- | --- | --- |
| Characters | `0-9` | `A-Z` and `0-9`, ambiguous characters kept |
| Values | 10^6 (about 20 bits) | 36^6 (about 31 bits) |
| Keyboard | `inputmode="numeric"` | `inputmode="text"`, `autocapitalize="characters"` |
| Typed as | `123456`, `123 456`, `123-456` | `AB3X9Z`, `ab3 x9z`, `AB3-X9Z` |

Both accept spaces, tabs, no-break spaces, hyphens, underscores and full stops between the characters, in any case.
A full-width or non-Latin digit is refused. Use Alphanumeric where a confirmed address grants trust (an invitation
domain, a payout address): Tasselli's guess budgets are in its email confirmation guide.

## What the product configures (backend)

```csharp
builder.Services.AddSingleton<IEmailConfirmationMailer, ConfirmationMailer>();   // enqueue only
builder.Services.AddSingleton<IEmailConfirmationTarget, PendingAddresses>();
builder.Services.AddTasselliEmailConfirmation(options =>
{
    options.Mode = EmailConfirmationMode.Code;              // Link is the default
    options.CodeFormat = OneTimeCodeFormat.Alphanumeric;    // Numeric is the default
    options.CodeKey = [.. secrets.GetBytes("email-confirmation-code-key")]; // at least 32 random bytes
});

app.MapTasselliEmailConfirmation(); // POST /auth/identity/email-confirmation/{request,code,link}
```

| Option | Default | What it decides |
| --- | --- | --- |
| `Mode` | `Link` | `Code` mails a six-character code that redeems only with the challenge id; `Link` mails a single-use link. |
| `CodeFormat` | `Numeric` | Code mode only: `Numeric` or `Alphanumeric`. The Kit learns it from the request's answer; nothing in the product's pages names it. |
| `CodeKey` | none | **Required in Code mode**: at least 32 random bytes from the secret store, never from a configuration file in source control. The host refuses to start without it. Every replica uses the same key; changing it voids the codes in flight. Link mode ignores it. |
| `CodeLifetime` | 10 minutes | 2 to 30 minutes. The BFF keeps a challenge at most 30 minutes in any case. |
| `LinkLifetime` | 1 day | 5 minutes to 7 days. |
| `MaxAttempts` | 5 | Wrong codes per challenge, 1 to 10; the try after the last one burns the challenge. |
| `AccountLimits`, `AddressLimits` | 10/h and 30/day; 5/h and 10/day | Sends per account and per address. A full limit ends the request silently, with the same answer and no mail. |
| `MinimumDuration` | 400 ms | Every request takes at least this long, so a sent and a throttled request answer alike. |

The product's ports:

- `IEmailConfirmationTarget.PendingAddressAsync(subject)`: the address the signed-in person is confirming, or null
  (the request then answers as if it mailed, and mails nothing). `ConfirmedAsync(subject, address)`: record the
  address as confirmed. It runs after the confirmation is spent, so make it idempotent and check that the address is
  still the pending one.
- `IEmailConfirmationMailer.SendAsync(message)`: enqueue the mail. It runs inside the padded request window; an
  exception is swallowed and counted, and the request answers as if the mail went out.

The routes need a full session: a restricted session (for example one that must change its password) gets 403
`Authentication.SessionRestricted`, an impersonation session is refused, and a browser request without the session's
own CSRF token gets 401 `Authentication.InvalidSession`. The Kit always sends the token.

### The mail templates

The template is the product's. In Code mode the message carries `Code` (six characters) and `DisplayCode` (`123 456`,
with an ASCII space); show `DisplayCode`. Say:

- the code and how long it lives (from `ExpiresAt`), and the product's name;
- "Never share this code: we will never ask you for it";
- that the mail can be ignored when the person did not ask for it.

In Link mode the message carries `Token`. Link to a page of the product's own origin with the token in the fragment,
`https://app.example/settings/email/confirm#token=<token>`, never in the query. The page needs a signed-in reader: the
link confirms only for the person who asked for it.

## The BFF entries

```ts
// src/lib/server/bff.ts
import { ceremonyTable, emailConfirmationCode, emailConfirmationForm } from '@tasselli/sveltekit-bff/ceremonies';

export const bff = createBff({
  // ...
  ceremonies: ceremonyTable({ entries: { ...emailConfirmationCode() } }),
});

// The page's load and form actions, for the forms that work without JavaScript.
export const emailForms = emailConfirmationForm(bff);
```

```ts
// src/routes/api/email-confirmation/request/+server.ts (and resend, code, link the same way)
import { emailConfirmationCodeOperations } from '@tasselli/sveltekit-bff/ceremonies';
import { bff } from '#lib/server/bff.ts';

export const POST = bff.operation(emailConfirmationCodeOperations.request);
```

`emailConfirmationCode({ prefix?, resendAfterSeconds?, restrictions?, allow? })` answers four signed-in entries:

| Operation | Upstream | Browser body | Answer `value` |
| --- | --- | --- | --- |
| `/email-confirmation/request` | POST `{prefix}/email-confirmation/request` | `{}` | `{ mode, codeFormat?, expiresAt, resendAt }` |
| `/email-confirmation/resend` | the same | `{}` | the same; its own receipts |
| `/email-confirmation/code` | POST `{prefix}/email-confirmation/code` | `{ code }`, at most 32 characters | `{ confirmed, address }` |
| `/email-confirmation/link` | POST `{prefix}/email-confirmation/link` | `{ token }`, a canonical Tasselli link token | `{ confirmed, address }` |

- `prefix` is the backend's `MapTasselliEmailConfirmation` prefix, `/auth/identity` by default.
- `resendAfterSeconds` (60 by default, 0 to 3600) is the wait before the next request. A request before `resendAt`
  answers 429 `Bff.ResendTooSoon` with `Retry-After`, and reaches no backend. Tasselli's answer carries no cooldown of
  its own, so this is the Kit's policy; Tasselli's send limits stay behind it, silent.
- `restrictions` and `allow` are the ceremony options of the same name: unset, the backend decides (and refuses every
  restricted session).
- The challenge id lives in the context's `emailConfirmation`, with the format, the code's expiry, `resendAt` and a
  keyed digest of the binding. It is dropped on success, on a terminal answer (exhausted, expired, used, invalid), at
  expiry, on a new request, on sign-in, sign-out, session expiry and a refused state (it is one of the
  `identityContextFields`), and when the backend binding changes. `cancel` keeps it: it ends login flows only. Ending
  the code step keeps the resend wait: a new request still waits for `resendAt`.
- A code that is not six characters of the held format answers 400 `Bff.InvalidInput` and is not sent: Tasselli answers
  a malformed code `InvalidProof`, which would read as a spent challenge. Without a held challenge, or with one of
  another binding, `/code` answers 409 `Bff.ChallengeExpired`.
- None of the entries runs again after a lost answer: the browser's repeat with the same request id answers 409
  `Bff.OutcomeUnknown`, and a code is never sent twice.
- `/link` answers every refusal of the link as 400 `Authentication.InvalidProof`, as the sign-up link does; a malformed
  token is refused before the backend.

## The page

```ts
// src/routes/settings/email/+page.server.ts
import { emailForms } from '#lib/server/bff.ts';

export const load = async (event) => ({ email: await emailForms.load(event) });
export const actions = emailForms.actions; // request and code
```

```svelte
<!-- src/routes/settings/email/+page.svelte -->
<script lang="ts">
  import EmailConfirmationCode from '@tasselli/sveltekit-ui/EmailConfirmationCode.svelte';
  let { data, form } = $props();
</script>

<EmailConfirmationCode page={data.email} form={form ?? null} />
```

With JavaScript the forms go through the presentation client. Without it they post to the page's form actions, which
run the same operations: the same admission and CSRF check (the token comes back in a hidden field), the same receipts
(a resubmitted form repeats its request id: after a success it gets that answer back, after a refusal it runs again,
so a wrong code resubmitted spends another attempt) and the same refusals. SvelteKit refuses a
cross-site form post before the action, and a post from a page sent with `Referrer-Policy: no-referrer`, whose `Origin` is
`null`: keep the handle's `same-origin` on this page. The page renders the browser's synchronizer token, so `load` sets
`Cache-Control: private, no-store` itself, which the Kit's handle keeps even on a route declared public; the page's own
loads must not set `cache-control` again (SvelteKit refuses a header set twice). Keep the route private in
`defineRoutes` all the same (the default). The screen, its props and its catalog keys are in
[the ceremony screens](ceremonies-ui.md#emailconfirmationcode).

In Link mode the confirmation page is the [`EmailConfirmation`](ceremonies-ui.md#emailconfirmation) component with
`operation="/email-confirmation/link"`, on a signed-in page; a reader who is not signed in gets 401. Give the page the
[link headers](email-confirmation.md): `setHeaders(linkPageHeaders)` in its load.

## What each answer means

| Answer | Where it comes from | The screen |
| --- | --- | --- |
| 400 `Authentication.EmailConfirmationWrongCode` | the backend, after the challenge matched the person | `kit.email_code.wrong` at the input; the challenge stays |
| 400 `Authentication.EmailConfirmationExhausted` | the backend: the attempts are spent | `kit.email_code.exhausted`; a new code is needed |
| 400 `Authentication.EmailConfirmationExpired` | the backend | `kit.email_code.spent` |
| 400 `Authentication.InvalidProof` | the backend: unknown, revoked or burned challenge, or one that was never sent | `kit.email_code.spent` |
| 409 `Authentication.EmailConfirmationUsed` | the backend: confirmed before | read as confirmed |
| 409 `Bff.ChallengeExpired` | the Kit: no challenge held | `kit.email_code.spent` |
| 400 `Bff.InvalidInput` | the Kit: not six characters of the format | `kit.email_code.invalid_numeric` or `_alphanumeric` |
| 429 `Bff.ResendTooSoon` | the Kit: before `resendAt` | `kit.email_code.too_soon`, the wait runs to the answer's `retryAt` |
| 409 `Bff.OutcomeUnknown` | the Kit: an earlier send's answer was lost | `kit.email_code.unknown` |
| 403 `Authentication.SessionRestricted` | the backend: a restricted session | the generic failure text |

The backend's specific codes come only after the challenge or the link matched a confirmation of the signed-in
person, so they tell nothing about other accounts or addresses. The request's answer never says whether a mail went
out, and neither does the screen.

## Security properties

| Property | How |
| --- | --- |
| The challenge id never reaches the browser | Kept in the sealed context; not in the answer, the receipt, the URL or browser storage |
| A challenge belongs to one session and binding | Bound to a keyed digest of the backend binding; dropped when the binding changes and with the person's identity values; the backend checks the subject again |
| A code is spent once | Tasselli's conditional update; a replay through the Kit reaches no backend (the challenge is gone), a direct replay gets 409 `EmailConfirmationUsed` |
| Bounded guessing | `MaxAttempts` per challenge, then the challenge burns; a malformed code spends no attempt and never leaves the BFF; send limits per account and address |
| Resend voids the old code | Tasselli revokes the person's outstanding confirmations; the BFF holds only the new challenge |
| CSRF | The Kit's write admission (`Origin`, `Sec-Fetch-Site`, `X-App-CSRF`) or, without JavaScript, SvelteKit's origin check and the token in the form; the backend's own `X-Session-CSRF` |
| No mail claim | The request answers alike whatever happened, and the copy never says a mail was sent |
| Not logged | The BFF keeps a keyed digest of each request body in its receipt, never the code |

## Known limits

- The resend cooldown is the Kit's (`resendAfterSeconds`), not the backend's: Tasselli's answer has no cooldown, and
  its send limits are silent by design.
- Without JavaScript the resend wait shows as the 429 answer, not as a countdown.
- Impersonation refusal is tested in Tasselli (`ImpersonationTests`); the Kit's contract host cannot start an
  impersonation session, so the Kit passes the backend's refusal on without its own test of it.

## Test it

- Unit: `ceremonies.test.ts` (the entries, the held challenge, normalization, wrong, exhausted, expired, used and invalid
  codes, binding change, sign-out, expiry, the cooldown, a lost answer, the link entry, the forms) and
  `EmailConfirmationCode.component.test.ts` (the input, the steps, the errors, the cooldown, the post-back).
- Server rendering: `render.ssr.test.ts`, the forms with their hidden fields.
- Node fixture (`npm run fixture:node`): a real SvelteKit build; without JavaScript the request and code forms post to
  the page's actions, a cross-site post is refused, a wrong code keeps the step, a separator-typed code confirms and a
  resubmitted form replays.
- Contract against Tasselli 0.32.0 and 0.30.0 ([testing](testing.md#the-kits-contract-test)): both formats with and
  without separator, wrong code, exhausted attempts, resend, expiry, replay, a missing or foreign CSRF token, a
  restricted session, a request without an address and Link mode.
