# Confirm an email address by link

A product that signs people up by email confirms the address with a link it mails. The Kit owns the page the link
opens, the token intake, the explicit confirmation step, the BFF operation and its uniform refusal. The product owns
the sign-up, the mail and the backend route that redeems the token with Tasselli's one-time intents. Written against
Tasselli 0.29.0. A link that also sets a password (a reset, or a registration finished with a password) is in
[password links](password-links.md); it follows the same rules.

## How it works

1. At sign-up the backend issues a one-time intent (`OneTimeIntentService.IssueAsync`) and mails
   `https://app.example/confirm-email#token=<token>`. The token is in the fragment, which no browser sends: not to
   the server, not in a `Referer`, not to a mail scanner.
2. The link opens the product's page with `EmailConfirmation`. Opening it confirms nothing: a scanner that fetches the
   link, with or without JavaScript, gets the page and stops there. In the browser, `captureLinkToken` in
   `hooks.client.ts` takes the token and removes the fragment before the router starts, so `page.url` never holds it.
3. The person presses **Confirm email address**. Only then does the browser POST `{ token }` to the BFF operation
   `/email-confirmation/complete`, with the CSRF token and a request id, as every ceremony write.
4. The BFF admits the write, checks the token's shape, binds the browser if needed and forwards `{ token }` to the
   product's backend route, which consumes the intent atomically, marks the address confirmed and voids the other
   confirmation links of the account.
5. Every refusal of the token reads the same: 400 `Authentication.InvalidProof`, whether the token was malformed,
   unknown, tampered with, expired or already used. The page says the link does not work any more and offers no retry.

## What the Kit gives you

| Part | Where | What it does |
| --- | --- | --- |
| `emailConfirmation({ path, token?, password?, answer? })` | `@fabricatorsltd/tasselli-sveltekit-bff/ceremonies` | The ceremony entry: an anonymous POST of `{ token }` (at most 512 characters) to the product route `path`, with `refusal: 'Authentication.InvalidProof'`. `token` is the strict shape (a `RegExp`); a token that fails it reads like any refused one and is never sent. `password` names a password field sent with it ([password links](password-links.md)). `answer` lists the success members the browser may see; none by default, and none for a 204 |
| `emailConfirmationOperation` | same | `'/email-confirmation/complete'`, the operation path the component calls by default |
| `linkPageHeaders` | `@fabricatorsltd/tasselli-sveltekit-bff/links` (also exported by `/ceremonies`) | `Referrer-Policy: no-referrer`, `Cache-Control: private, no-store`, `X-Robots-Tag: noindex` for the page's `load` |
| `tasselliLinkToken`, `base64UrlToken(length)` | same | The canonical shape of a Tasselli one-time intent token; a base64url token of a fixed length (43 for 32 random bytes) |
| `buildLink(settings, path, token, { parameter? })` | same | The absolute link for a mail: `config(event).publicOrigin`, a local path and the token in the fragment. Throws for anything else |
| `EmailConfirmation` | `@fabricatorsltd/tasselli-sveltekit-ui/EmailConfirmation.svelte` | The page: intake, the button, the outcome, a `<noscript>` message, `<meta name="referrer" content="no-referrer">`. See [the ceremony screens](ceremonies-ui.md#emailconfirmation) |
| `captureLinkToken({ paths, name? })`, `takeLinkToken(name?)` | `@fabricatorsltd/tasselli-sveltekit-ui/link` | Take the token from the fragment at client boot, and hand it to the page once |

`/links` imports nothing, so a universal `load` can use it without pulling the BFF into the browser bundle.

The `refusal` member of a ceremony entry is general: on a `write`, every upstream 400, 409, 410 or 422 answers that
code with status 400 and no params, and so does a field that fails its pattern. 401, 403, 404, 429 and 5xx pass
unchanged, so a rejected client, a missing route, a full limit or a backend outage still says what to fix. Three codes
keep their meaning: `Authentication.Conflict` (send again), `Authentication.PasswordWriteRefused` and
`Authentication.PasswordPolicy` ([ceremonies](ceremonies.md#restrict-and-extend-the-table)).

## What the app supplies

### The backend route

Tasselli 0.29.0 has the token primitive but maps no HTTP route for it, so the product maps one. Register the intents
as [one-time intents](https://github.com/fabricatorsltd/tasselli-dotnet/blob/main/docs/content/one-time-intents.md)
describes (`AddTasselliOneTimeIntents`, `AddTasselliOneTimeIntentStore<TContext>`, `OneTimeIntentConfiguration` and
your own migration), then:

```csharp
const string Purpose = "app.sign-up-confirmation"; // your own; never a Tasselli purpose

// At sign-up, after the account row exists:
IssuedOneTimeIntent issued = await intents.IssueAsync(
    Purpose,
    new AuthenticationSubject("app", account.Id),
    account.EmailVersion,          // bumped when the address changes, so older links stop working
    TimeSpan.FromHours(24)
);
await outbox.EnqueueAsync(ConfirmationMail.For(account.Email, $"https://app.example/confirm-email#token={issued.Token}"));

// The route the BFF calls. Anonymous by design: the token is the credential.
app.MapPost("/account/email-confirmation", async (Confirmation body, OneTimeIntentService intents, Accounts accounts) =>
{
    // The same answer for every refusal: 400, a ResultEnvelope whose error.code is Authentication.InvalidProof.
    IResult refused = Results.Json(
        new { isSuccess = false, value = (object?)null, error = new { code = "Authentication.InvalidProof", description = "", type = 0 } },
        statusCode: StatusCodes.Status400BadRequest
    );
    OneTimeIntentRedemption result;
    try
    {
        result = await intents.ConsumeAsync(
            body.Token ?? "",
            Purpose,
            (subject, cancellationToken) => accounts.EmailVersionAsync(subject.UserId, cancellationToken)
        );
    }
    catch (FormatException)
    {
        // Tasselli 0.29 throws for a token whose unused base64url bits are set; remove once the parser returns false.
        return refused;
    }
    if (result.Status != OneTimeIntentStatus.Redeemed || result.Intent is not { } intent)
    {
        return refused;
    }
    // The link is spent from here on. If marking fails, the person asks for a new link; the intent stays consumed
    // without FinishedAt, which support tooling can list.
    await accounts.MarkEmailConfirmedAsync(intent.Subject.UserId);
    await intents.FinishAsync(intent.Id);
    // Links mailed before this one (resends) are void once the address is confirmed.
    await intents.RevokeForSubjectAsync(intent.Subject, Purpose);
    return Results.Ok(new { isSuccess = true, value = new { }, error = (object?)null });
});

record Confirmation(string? Token);
```

- Answer a `ResultEnvelope`: `{ isSuccess: true, value }` (or 204) on success and the same 400
  `Authentication.InvalidProof` for every other status. The Kit collapses refusals anyway, but a backend that tells
  them apart leaks it to anyone who calls it directly.
- The route is anonymous: the 256-bit secret is what protects it, not the caller. Put a per-network
  [action limit](https://github.com/fabricatorsltd/tasselli-dotnet/blob/main/docs/content/action-limits.md) on it as
  your own policy if you want fewer wasted lookups.
- The credential-version callback reads the account's current value. Never pass back the version stored in the
  intent: that turns the check off.
- Consumption is one conditional update: under concurrent presses exactly one succeeds and the other is refused.
  Marking and finishing run after it, not in its transaction, which Tasselli's one-time intents document as the
  sanctioned pattern.
- `RevokeForSubjectAsync` (since Tasselli 0.27.0) deletes only unconsumed intents of that purpose.
- Purge expired intents from a background job (`IOneTimeIntentStore.PurgeAsync`), as for every one-time intent.
- Tasselli 0.29's token parser throws `FormatException` (from .NET 10's `Base64Url`) on a token whose unused base64url
  bits are set, so a bare `ConsumeAsync` turns such a token into a 500. The sample catches it; keep the catch even
  behind the Kit, whose `tasselliLinkToken` refuses such a token first, because the route can be called directly.

### The BFF entry

```ts
// src/lib/server/bff.ts
import { ceremonyTable, emailConfirmation, emailConfirmationOperation } from '@fabricatorsltd/tasselli-sveltekit-bff/ceremonies';
import { tasselliLinkToken } from '@fabricatorsltd/tasselli-sveltekit-bff/links';

export const bff = createBff({
  // ...
  ceremonies: ceremonyTable({
    entries: { [emailConfirmationOperation]: emailConfirmation({ path: '/account/email-confirmation', token: tasselliLinkToken }) },
  }),
});
```

```ts
// src/routes/api/email-confirmation/complete/+server.ts
import { emailConfirmationOperation } from '@fabricatorsltd/tasselli-sveltekit-bff/ceremonies';
import { bff } from '$lib/server/bff';

export const POST = bff.operation(emailConfirmationOperation);
```

The operation answers only POST: a GET, the token in its query or not, answers 405 `Bff.MethodNotAllowed` and reaches
no backend. For a token of another shape, pass its pattern instead (`base64UrlToken(43)` for 32 random bytes).

### The page

```ts
// src/hooks.client.ts
import { base } from '$app/paths';
import { captureLinkToken } from '@fabricatorsltd/tasselli-sveltekit-ui/link';

// SvelteKit awaits init before the router reads the address: page.url never holds the token.
export const init = () => captureLinkToken({ paths: [`${base}/confirm-email`] });
```

A string in `paths` is the full path name as the browser shows it, `paths.base` included; a trailing slash on either
side does not matter, so `trailingSlash: 'always'` works. For a prefix such as a locale, pass a function:
`(path) => /^\/[a-z]{2}\/confirm-email\/?$/.test(path)`. A page the list does not name keeps its fragment, and the
component then takes the token when it mounts.

```ts
// src/routes/confirm-email/+page.server.ts
import { linkPageHeaders } from '@fabricatorsltd/tasselli-sveltekit-bff/links';

export const load = ({ setHeaders }) => {
  setHeaders(linkPageHeaders);
};
```

```svelte
<!-- src/routes/confirm-email/+page.svelte -->
<script lang="ts">
  import { tasselliLinkToken } from '@fabricatorsltd/tasselli-sveltekit-bff/links';
  import EmailConfirmation from '@fabricatorsltd/tasselli-sveltekit-ui/EmailConfirmation.svelte';
</script>

<EmailConfirmation validateToken={(token) => tasselliLinkToken.test(token)}>
  {#snippet footer({ outcome })}
    {#if outcome === 'confirmed' || outcome === 'unknown'}<a href="/login">Sign in</a>{/if}
    {#if outcome !== 'confirmed'}<a href="/sign-up/resend">Send a new email</a>{/if}
  {/snippet}
</EmailConfirmation>
```

Without `captureLinkToken` the component takes the token when it mounts, which also works, but SvelteKit's `page.url`
keeps the fragment in memory until the next navigation.

With the Kit's `createHandle`, keep the route private in `defineRoutes` (the default): the handle then sends
`Cache-Control: private, no-store` and the robots headers itself, and `Referrer-Policy: no-referrer` is in its
`securityHeaders`. Do not loosen `Referrer-Policy` for this route through `securityHeaders`: the handle's value wins
over `setHeaders`. The component's `<meta name="referrer">` applies whatever the headers say. The Kit's
`fixtures/node-app` serves exactly these files.

### The mail and its link

The template is the product's. Build the link from the configured origin, never from the request:

```ts
import { buildLink } from '@fabricatorsltd/tasselli-sveltekit-bff/links';

const link = buildLink(config(event), '/confirm-email', token); // https://app.example/confirm-email#token=...
```

A .NET backend builds the same address from its own configured public origin. The link must:

- carry the token in the fragment, `#token=<token>`; never in the query, which reaches server, proxy and CDN logs
  before any Kit code runs;
- point at a page of the product's own origin, so the fragment reaches the page;
- say what happens next (the person presses a button) and how long the link lives.

Any parameter other than the token (a locale, a campaign) can go in the query; the intake keeps the query when it
strips the fragment.

## Without JavaScript

The token is in the fragment, which only a script can read, so a page without JavaScript cannot confirm. The server
renders the heading, the text and a `<noscript>` line (`kit.email_confirmation.no_script`) asking to turn JavaScript
on; there is no button that could not work. A mail scanner gets the same page and sends nothing.

## Product-only policy

The Kit decides none of these; each is a product decision:

- who may sign up, what an account looks like before and after confirmation, and whether an unconfirmed account can
  sign in;
- the link lifetime (Tasselli allows one minute to 30 days), the purpose name and the token's strict shape;
- the mail: copy, layout, sender, language and the transport;
- resending: when a new link may be requested, rate limits per address and network, and whether a resend revokes the
  older links (`RevokeForSubjectAsync`); Tasselli revokes nothing on its own;
- voiding the account's other confirmation links on success (`RevokeForSubjectAsync(subject, purpose)`, as above);
- what an address change does to outstanding links (bump the version, or revoke them);
- a rate limit on the backend route;
- what happens after confirmation: a sign-in, a welcome page, an `onConfirmed` navigation;
- what the page offers after a refusal, an unknown outcome or a missing token (the `footer` snippet);
- the enumeration-safe answer of the sign-up and resend requests themselves;
- analytics: no script that can read `location.hash` may run on the confirmation route before `captureLinkToken`, and
  no analytics event may carry the token;
- the copy of the `kit.email_confirmation.*` keys, through `UiProvider`'s `messages`.

## Security properties

| Property | How |
| --- | --- |
| A scanner's GET consumes nothing | The token is in the fragment; the page sends nothing on load; the operation refuses GET with 405 |
| Consumed once | Tasselli's conditional update; a replay, from the same browser or another, is refused; links mailed before it are revoked |
| Expiring | The intent's lifetime; an expired token is refused |
| Tamper-evident | A 256-bit secret compared in constant time with a stored SHA-256 digest; a changed selector or secret is refused, and a refused try spends nothing |
| Non-enumerating | Every refusal is 400 `Authentication.InvalidProof` with no params, a token of the wrong shape included; the page shows one message for all of them |
| CSRF | The Kit's write admission: `Origin`, `Sec-Fetch-Site` and the synchronizer token in `X-App-CSRF` |
| Not in logs, Referer or router state | Fragment only; taken before the router starts; `Referrer-Policy: no-referrer` (header and meta); the BFF stores a keyed digest of the request body in its receipt, never the token, and logs only error names |

## A lost answer

The presentation client keeps a write's request id while it retries after a network failure, a cut-off answer or a
5xx. When the BFF confirmed and the answer was lost on the way to the browser, the retry with the same id replays the
stored success without calling the backend again. When the backend failed or the BFF stopped mid-send, the BFF cannot
know whether the address was confirmed: the retry answers 409 `Bff.OutcomeUnknown`, never sending the link twice, and
the page ends with `kit.email_confirmation.unknown` (outcome `unknown`) instead of offering a press that could only be
refused. The `footer` can offer to sign in there.

## Test it

- Unit: `ceremonies.test.ts` and `links.test.ts` (the entry, the strict token, the uniform refusal and the codes it
  keeps, a 204, GET refused before any send, CSRF admission, the replayed success and `Bff.OutcomeUnknown`, the link
  builder) and `EmailConfirmation.component.test.ts` (boot capture, intake, strip, one POST on the button, the
  refusal, unknown and missing outcomes).
- Server rendering: no button and the `<noscript>` line without JavaScript.
- Node fixture (`fixtures/node-app`, `npm run fixture:node`): a real SvelteKit build with the route files above; two
  script-free GETs get the headers and the no-script page and reach no backend, the operation's GET answers 405, a
  malformed token reads as refused, a confirmation and its replay reach the backend once. `npm run test:browser` drives
  the same build in Chromium: with JavaScript off the confirmation and reset pages show the `<noscript>` line, no
  control and send nothing; with JavaScript on `captureLinkToken` takes the token before the router starts, so neither
  the address bar nor `page.url` holds it, and a reload sends nothing.
- Browser: `fixtures/ui-site/tests/confirm-email.spec.ts` drives the component and the real presentation client in
  Chromium (no request on load, no token in the address, CSRF and request id on the POST, no Referer, a reload and a
  back and forward through history that send nothing and keep the token out of every address).
- Contract: `npm run test:contract` runs the flow against a real Tasselli 0.29.0 host with a product route like the one
  above and a synthetic in-memory outbox: a scanner GET consumes nothing, a valid link confirms once, a lost answer is
  replayed without a second confirmation, a resent link is void after the confirmation, and an expired, a replayed, a
  tampered, a malformed and a non-canonical link are refused with the same answer
  ([testing](testing.md#the-kits-contract-test)).
