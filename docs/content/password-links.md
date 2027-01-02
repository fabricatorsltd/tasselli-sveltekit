# Set a password from an emailed link

A password reset, or a registration that ends by choosing a password, opens a page from an emailed link and sends the
token with the new password. `LinkPassword` is that page, with the same link handling as
[email confirmation](email-confirmation.md): the token comes from the fragment, opening the page sends nothing, and
only the person's submit sends the token and the password. Written against Tasselli 0.29.0.

## Password reset on Tasselli 0.29

Tasselli's own reset routes are in the Kit's ceremony table, unchanged:

| Operation | Upstream | Body | Answers |
| --- | --- | --- | --- |
| `/password-reset/request` | POST `/auth/identity/password-reset/browser/request` | `{ login }` | 200 for every login (Tasselli answers 202 and mails nothing for an unknown one) |
| `/password-reset/complete` | POST `/auth/identity/password-reset/browser/complete` | `{ token, newPassword }` | 200; 422 `Authentication.PasswordPolicy` (the link stays usable); 409 `Authentication.PasswordWriteRefused` (the link is spent, the old password stays); 400 `Authentication.InvalidProof` for every link failure; 429 |

The reset completion carries `refusal: 'Authentication.InvalidProof'` and the token pattern `tasselliLinkToken`: a
token of another shape answers the same 400 as a spent one and never reaches the backend, and the three codes above
keep their meaning. Mount both operations and the page:

```ts
// src/routes/api/password-reset/request/+server.ts and .../complete/+server.ts
export const POST = bff.operation('/password-reset/request'); // and '/password-reset/complete'
// src/routes/api/password-policy/+server.ts (the rule hint)
export const GET = bff.operation('/password-policy');
```

```ts
// src/hooks.client.ts
export const init = () => captureLinkToken({ paths: ['/confirm-email', '/reset-password'] });
```

```svelte
<!-- src/routes/reset-password/+page.svelte, with a +page.server.ts that sets linkPageHeaders -->
<LinkPassword validateToken={(token) => tasselliLinkToken.test(token)}>
  {#snippet footer({ outcome })}
    {#if outcome === 'done' || outcome === 'unknown'}<a href="/login">Sign in</a>{/if}
    {#if outcome === 'invalid' || outcome === 'refused' || outcome === 'unknown' || outcome === 'missing'}<a href="/forgot-password">Send new instructions</a>{/if}
  {/snippet}
</LinkPassword>
```

The backend's `IPasswordResetMailer` builds the link with the token in the fragment, for example
`https://app.example/reset-password#token=<token>`, from its own configured origin.

## A registration finished with a password

A product whose registration wire is its own, for example `POST /identity/registration/complete` with
`{ token, password }` answering 204, uses `emailConfirmation` with a password field and the same component:

```ts
ceremonyTable({
  entries: {
    '/registration/complete': emailConfirmation({ path: '/identity/registration/complete', token: base64UrlToken(43), password: 'password' }),
  },
});
```

```svelte
<LinkPassword operation="/registration/complete" passwordField="password" rule={{ min: 12, max: 128 }} title={m.registration_title()} />
```

A 204 answers the state and no value. The product's route checks the password rule before it spends the link and
answers 422 `Authentication.PasswordPolicy` for a refused password, so the person can try another one with the same
link. Its `ConsumeAsync` call catches `FormatException`, as in [the confirmation sample](email-confirmation.md#the-backend-route).

The BFF refuses a new password over 4096 bytes once JSON-encoded (`field.password()`) with 422
`Bff.PasswordTooLong` and `params.field`, before the backend: the body then always stays inside Tasselli's 8 KB limit,
and `LinkPassword` keeps the link and points the field at the reason, as for a policy refusal. The registration request, its mail and its templates are the product's.

## How the page behaves

| Answer | Outcome | What the page does |
| --- | --- | --- |
| success, 200 or 204 | `done` | Says the password is saved; both inputs are cleared; `onDone(value)` |
| 422 `Authentication.PasswordPolicy`, 422 `Bff.PasswordTooLong` | stays `ready` | Says the password does not meet the rules, points the field at it, clears the password and keeps the token in memory for another try |
| 409 `Authentication.PasswordWriteRefused` | `refused` | Both inputs cleared, no form: the link is spent and the old password unchanged; ask for new instructions |
| 400 `Authentication.InvalidProof`, `Bff.InvalidInput` | `invalid` | Both inputs cleared, no form |
| 409 `Bff.OutcomeUnknown`, `Bff.ResponseInterrupted` | `unknown` | Both inputs cleared, no form: the password may have changed; try signing in, else ask for new instructions |
| any other failure (409 `Authentication.Conflict`, network, 429, 5xx) | stays `ready` | The usual failure text and trace id; the token stays for another try |
| no token in the address | `missing` | No form |

The password is cleared after every attempt and never shown back. A double submit is ignored while the first runs.
Without JavaScript the server renders the heading and a `<noscript>` line (`kit.link_password.no_script`), no form.

`AuthFlow`'s `reset-complete` screen, for products that keep the code-entry flow, handles 409
`Authentication.PasswordWriteRefused` the same way: the code and the password are cleared, the form goes, and it offers
new instructions (`kit.auth.reset_refused`).

## Product-only policy

- Who may ask for a reset, the reset mail and its link page, `ResetLifetime` and the reset limits (Tasselli's
  options), and the session effect of a reset (`ResetSessionEffect`).
- What a password write participant refuses, and its message to support; the page only says the password was not
  changed.
- The registration wire, its field names, its password rule and its 204; the registration mail and templates.
- What follows a saved password: the sign-in page, an automatic sign-in (Tasselli's reset never signs in).
- The copy of the `kit.link_password.*` keys, and the heading through `title`.

## Test it

- Unit and component: `ceremonies.test.ts` (the reset entry's pattern, its uniform refusal and the codes it keeps, a
  204 with a password field), `LinkPassword.component.test.ts`, and the AuthFlow reset refusal.
- Browser: `fixtures/ui-site/tests/link-password.spec.ts` (no request on load, a policy refusal that keeps the link, one
  save with the CSRF token and no Referer, a refused write that ends the page).
- Contract, against a real Tasselli host (0.32.0, 0.33.0, 0.34.0, 0.35.0, 0.36.0, 0.37.0, 0.38.0, 0.39.1, 0.40.0 and 0.41.0): a reset link that a scanner GET does not spend, a policy refusal that
  keeps it, one reset that a lost answer replays, the new password signing in and the old one not; a write refused by a
  product participant answering 409 `Authentication.PasswordWriteRefused` with the old password kept and the link spent;
  expired, tampered, malformed and non-canonical links answering the same 400; and a registration on a 204 wire.
