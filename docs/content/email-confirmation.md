# Confirm an email address by link

A product that signs people up by email confirms the address with a link it mails. The Kit owns the page the link
opens, the token intake, the explicit confirmation step, the BFF operation and its uniform refusal. The product owns
the sign-up, the mail and the backend route that redeems the token with Tasselli's one-time intents. Written against
Tasselli 0.29.0.

## How it works

1. At sign-up the backend issues a one-time intent (`OneTimeIntentService.IssueAsync`) and mails
   `https://app.example/confirm-email#token=<token>`. The token is in the fragment, which no browser sends: not to
   the server, not in a `Referer`, not to a mail scanner.
2. The link opens the product's page with `EmailConfirmation`. Opening it confirms nothing: a scanner that fetches the
   link gets the page and stops there. The component reads the token from the fragment and removes the fragment from
   the address bar and the history entry at once.
3. The person presses **Confirm email address**. Only then does the browser POST `{ token }` to the BFF operation
   `/email-confirmation/complete`, with the CSRF token and a request id, as every ceremony write.
4. The BFF admits the write, binds the browser if needed and forwards `{ token }` to the product's backend route,
   which consumes the intent atomically and marks the address confirmed.
5. Every refusal of the token reads the same: 400 `Authentication.InvalidProof`, whether the token was malformed,
   unknown, tampered with, expired or already used. The page says the link does not work any more and offers no retry.

## What the Kit gives you

| Part | Where | What it does |
| --- | --- | --- |
| `emailConfirmation({ path, answer? })` | `@fabricatorsltd/tasselli-sveltekit-bff/ceremonies` | The ceremony entry: an anonymous POST of `{ token }` (at most 512 characters) to the product route `path`, with `refusal: 'Authentication.InvalidProof'`. `answer` lists the success members the browser may see; none by default |
| `emailConfirmationOperation` | same | `'/email-confirmation/complete'`, the operation path the component calls by default |
| `linkPageHeaders` | same | `Referrer-Policy: no-referrer`, `Cache-Control: private, no-store`, `X-Robots-Tag: noindex` for the page's `load` |
| `EmailConfirmation` | `@fabricatorsltd/tasselli-sveltekit-ui/EmailConfirmation.svelte` | The page: intake, the button, the outcome, `<meta name="referrer" content="no-referrer">`. See [the ceremony screens](ceremonies-ui.md#emailconfirmation) |
| `takeLinkToken(name?)` | `@fabricatorsltd/tasselli-sveltekit-ui/link` | Reads a token from the fragment and removes the fragment; the component calls it, a custom page can too |

The `refusal` member of a ceremony entry is general: on a `write`, every upstream 400, 409, 410 or 422 answers that
code with status 400 and no params. 401, 403, 404, 429 and 5xx pass unchanged, so a rejected client, a missing route,
a full limit or a backend outage still says what to fix ([ceremonies](ceremonies.md#restrict-and-extend-the-table)).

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

// The route the BFF calls; behind the same BFF proof as your other product routes.
app.MapPost("/account/email-confirmation", async (Confirmation body, OneTimeIntentService intents, Accounts accounts) =>
{
    OneTimeIntentRedemption result = await intents.ConsumeAsync(
        body.Token ?? "",
        Purpose,
        (subject, cancellationToken) => accounts.EmailVersionAsync(subject.UserId, cancellationToken)
    );
    if (result.Status != OneTimeIntentStatus.Redeemed || result.Intent is not { } intent)
    {
        // The same answer for every status: 400, a ResultEnvelope whose error.code is Authentication.InvalidProof.
        return Results.Json(
            new { isSuccess = false, value = (object?)null, error = new { code = "Authentication.InvalidProof", description = "", type = 0 } },
            statusCode: StatusCodes.Status400BadRequest
        );
    }
    await accounts.MarkEmailConfirmedAsync(intent.Subject.UserId);
    await intents.FinishAsync(intent.Id);
    return Results.Ok(new { isSuccess = true, value = new { }, error = (object?)null });
});

record Confirmation(string? Token);
```

- Answer a `ResultEnvelope`: `{ isSuccess: true, value }` on success and the same 400 `Authentication.InvalidProof`
  for every other status. The Kit collapses refusals anyway, but a backend that tells them apart leaks it to anyone
  who calls it without the BFF.
- The credential-version callback reads the account's current value. Never pass back the version stored in the
  intent: that turns the check off.
- Consumption is one conditional update: under concurrent presses exactly one succeeds and the other is refused.
- Purge expired intents from a background job (`IOneTimeIntentStore.PurgeAsync`), as for every one-time intent.

### The BFF entry

```ts
// src/lib/server/bff.ts
import { ceremonyTable, emailConfirmation, emailConfirmationOperation } from '@fabricatorsltd/tasselli-sveltekit-bff/ceremonies';

export const bff = createBff({
  // ...
  ceremonies: ceremonyTable({
    entries: { [emailConfirmationOperation]: emailConfirmation({ path: '/account/email-confirmation' }) },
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
no backend.

### The page

```ts
// src/routes/confirm-email/+page.ts
import { linkPageHeaders } from '@fabricatorsltd/tasselli-sveltekit-bff/ceremonies';

export const load = ({ setHeaders }) => setHeaders(linkPageHeaders);
```

```svelte
<!-- src/routes/confirm-email/+page.svelte -->
<script lang="ts">
  import EmailConfirmation from '@fabricatorsltd/tasselli-sveltekit-ui/EmailConfirmation.svelte';
</script>

<EmailConfirmation>
  {#snippet footer({ outcome })}
    {#if outcome === 'confirmed'}<a href="/login">Sign in</a>{/if}
    {#if outcome === 'invalid' || outcome === 'missing'}<a href="/sign-up/resend">Send a new email</a>{/if}
  {/snippet}
</EmailConfirmation>
```

With the Kit's `createHandle`, keep the route private in `defineRoutes` (the default): the handle then sends
`Cache-Control: private, no-store` and the robots headers itself, and `Referrer-Policy: no-referrer` is in its
`securityHeaders`. Do not loosen `Referrer-Policy` for this route through `securityHeaders`: the handle's value wins
over `setHeaders`. The component's `<meta name="referrer">` applies whatever the headers say.

### The mail template

The template is the product's. It must:

- link to the page with the token in the fragment, `#token=<token>`; never in the query, which reaches server, proxy
  and CDN logs before any Kit code runs;
- link to a page of the product's own origin, so the fragment reaches `EmailConfirmation`;
- say what happens next (the person presses a button) and how long the link lives.

Any parameter other than the token (a locale, a campaign) can go in the query; the component keeps the query when it
strips the fragment.

## Product-only policy

The Kit decides none of these; each is a product decision:

- who may sign up, what an account looks like before and after confirmation, and whether an unconfirmed account can
  sign in;
- the link lifetime (Tasselli allows one minute to 30 days) and the purpose name;
- the mail: copy, layout, sender, language and the transport;
- resending: when a new link may be requested, rate limits per address and network, and whether a resend revokes the
  older links (`RevokeForSubjectAsync`); Tasselli revokes nothing on its own;
- what an address change does to outstanding links (bump the version, or revoke them);
- what happens after confirmation: a sign-in, a welcome page, an `onConfirmed` navigation;
- what the page offers after a refusal or a missing token (the `footer` snippet);
- the enumeration-safe answer of the sign-up and resend requests themselves;
- analytics: no script that can read `location.hash` may run on the confirmation route before the component took the
  token, and no analytics event may carry it;
- the copy of the `kit.email_confirmation.*` keys, through `UiProvider`'s `messages`.

## Security properties

| Property | How |
| --- | --- |
| A scanner's GET consumes nothing | The token is in the fragment; the page sends nothing on load; the operation refuses GET with 405 |
| Consumed once | Tasselli's conditional update; a replay, from the same browser or another, is refused |
| Expiring | The intent's lifetime; an expired token is refused |
| Tamper-evident | A 256-bit secret compared in constant time with a stored SHA-256 digest; a changed selector or secret is refused, and a refused try spends nothing |
| Non-enumerating | Every refusal is 400 `Authentication.InvalidProof` with no params; the page shows one message for all of them |
| CSRF | The Kit's write admission: `Origin`, `Sec-Fetch-Site` and the synchronizer token in `X-App-CSRF` |
| Not in logs or Referer | Fragment only; `Referrer-Policy: no-referrer` (header and meta); stripped from the address after intake; the BFF stores a keyed digest of the request body in its receipt, never the token, and logs only error names |

A request whose outcome is unknown (the BFF stopped or the backend answered a 5xx) keeps its request id: the client
retries it, and the BFF answers 409 `Bff.OutcomeUnknown` once if the write may have happened. A new press after that
may read as a refused link even though the address was confirmed; the `footer` for `invalid` can offer to sign in as
well as to ask for a new email.

## Test it

- Unit: `ceremonies.test.ts` (the entry, the uniform refusal, GET refused before any send) and
  `EmailConfirmation.component.test.ts` (intake, strip, one POST on the button, the refusal text).
- Browser: `fixtures/ui-site/tests/confirm-email.spec.ts` drives the component and the real presentation client in
  Chromium (no request on load, no token in the address, CSRF and request id on the POST, no Referer).
- Contract: `npm run test:contract` runs the flow against a real Tasselli 0.29.0 host with a product route like the one
  above and a synthetic in-memory outbox: a scanner GET consumes nothing, a valid link confirms once, and an expired, a
  replayed, a tampered and a malformed link are refused with the same answer ([testing](testing.md#the-kits-contract-test)).
