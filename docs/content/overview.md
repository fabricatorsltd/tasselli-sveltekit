# Build a SvelteKit product on Tasselli

Tasselli (the Kit) is a family of SvelteKit packages for browser products whose backend runs on the Tasselli
.NET packages. It gives the frontend server the behavior every such product needs: per-request configuration, trace
propagation, request presentation (locale and time zone), the BFF transport, the sealed context, sessions and
step-up. The product keeps its domain: tenants, roles, navigation, branding and product routes reach the Kit through
options and callbacks.

## Choose your path

- First integration: [install the packages and wire the hooks](getting-started.md).
- Server hooks: [trace, configuration, host, presentation and security headers on every response](hooks.md).
- A server without SvelteKit: [the BFF of a static application through a handler of standard requests](web-handler.md).
- A kit for another framework: [what the core gives and what an adapter supplies](kit-authors.md).
- Backend calls: [the transport, identity providers and request input](transport.md).
- Files: [give the browser a document or a picture of the backend](transport.md#files), and
  [take one from the browser](transport.md#uploads).
- Intrusion detection: [report hits on decoy paths to the backend's honeypot with the real client address](honeypot.md).
- Sessions: [bind, refresh, sign in and out, read the authentication state and step up](session.md).
- Realtime: [a SignalR hub through the BFF on Node and Workers, with the client helper](realtime.md).
- Notifications: [the inbox routes through the BFF, and the one-click unsubscribe forwarders on Node and Workers](notifications.md).
- Notification screens: [the bell, the inbox and the settings, with the feed and its live sources](notifications-ui.md).
- Presence: [who else has a record open, through the BFF, with its stream and the browser helper (Tasselli 0.35)](presence.md).
- Webhooks: [a tenant's outbound webhook endpoints through the BFF, and the screen that manages them (Tasselli 0.37)](webhooks.md).
- Workflows: [the editor an administrator draws them in, and the buttons of an entity](workflows.md).
- Search and usage memory: [search through the BFF, the frequent and recent items, the search client and the usage recorder (Tasselli 0.37)](search.md).
- Command palette: [the palette and the keyboard shortcuts that open it](search-ui.md).
- Ceremonies and `createBff`: [compose the BFF and serve login, step-up and factor management](ceremonies.md).
- Email confirmation: [confirm a signed-up address by an emailed link, with an explicit step](email-confirmation.md).
- Email confirmation by code: [a signed-in person confirms an address with a numeric or alphanumeric code (Tasselli 0.30)](email-confirmation-code.md).
- Password links: [reset a password, or finish a registration with one, from an emailed link](password-links.md).
- Configuration: [read and validate settings per request](configuration.md).
- Locale and time zone: [resolve the request presentation and format dates](presentation.md).
- Accessibility preferences: [apply them before the first paint, store them on the device and save them to the account](accessibility.md).
- Error references: [propagate W3C traces and show the trace id](trace.md).
- Observability: [report every backend call to OpenTelemetry, Prometheus, Tempo and Loki](observability.md).
- Message catalogs: [check catalogs and find text outside them](catalogs.md).
- Indexing: [keep private pages out of search and AI answers](indexing.md).
- Public pages: [locale prefix, translated slugs, head metadata, structured data, sitemap, llms.txt and field metrics](public-pages.md).
- SEO checks: [prove the policy, the crawler rules and the Core Web Vitals budgets on a built app](seo-checks.md).
- UI primitives: [dialog, confirmation with shift to skip, field, table, toast, select and notice, themed with CSS custom properties](ui.md).
- Sign-in and security screens: [step-up dialog, sign-in flow, email confirmation, security panel and accessibility panel on the BFF ceremonies](ceremonies-ui.md).
- Unit tests: [fake request events, the send port and Tasselli answers](testing.md).
- Development: [harden the dev server and keep one instance per checkout](development.md).
- Deployment target: [run on Node or on Cloudflare Workers](runtimes.md).

## Release and scope

This documentation describes the **0.11.0** release. The table lists the available package subpaths. Version markers identify additions since 0.1.0.

| Package | Subpaths in this release |
| --- | --- |
| `@tasselli/sveltekit-presentation` | `/time`, `/locale`, `/presentation`, `/accessibility`, `/prefs`, `/client`, `/scope`; 0.4.0: `/realtime-client`; 0.6.0: `/presence-client`; 0.8.0: `/search-client` |
| `@tasselli/sveltekit-bff` | the root entry (`createBff`), `/config`, `/config/node`, `/trace`, `/transport`, `/providers`, `/input`, `/hooks`, `/context`, `/context/file-store`, `/session`, `/csrf`, `/elevation`, `/ceremonies`, `/links`, `/testing`; 0.3.0: `/context/durable-object`, `/honeypot`; 0.4.0: `/realtime`, `/node-server`, `/notifications`, `/unsubscribe-worker`; 0.6.0: `/presence`; 0.8.0: `/webhooks`, `/search`; 0.10.0: `/context/development`, `/files`, `/workflows` |
| `@tasselli/sveltekit-seo` | `/policy`, `/robots`; 0.2.0: `/head`, `/schema`, `/sitemap`, `/llms`, `/vitals`, `/Seo.svelte` |
| `@tasselli/sveltekit-ui` (new in 0.2.0) | `/Dialog.svelte`, `/ConfirmDialog.svelte`, `/Field.svelte`, `/DataTable.svelte`, `/Toast.svelte`, `/Select.svelte`, `/Notice.svelte`, `/StepUpDialog.svelte`, `/AuthFlow.svelte`, `/SecurityPanel.svelte`, `/AccessibilityPanel.svelte`, `/EmailConfirmation.svelte`, `/LinkPassword.svelte`, `/UiProvider.svelte`, `/context`, `/messages`, `/messages/en.json`, `/toast`, `/confirm`, `/focus`, `/ceremony`, `/passkeys`, `/stepup`, `/preferences`, `/link`, `/theme.css`; 0.3.0: `/EmailConfirmationCode.svelte`, `/EmailCodeInput.svelte`, `/messages/it`, `/messages/it.json`; 0.4.0: `/NotificationBell.svelte`, `/NotificationInbox.svelte`, `/NotificationPreferences.svelte`, `/notifications`; 0.8.0: `/WebhookSubscriptions.svelte`, `/webhooks`, `/CommandPalette.svelte`, `/shortcuts`; 0.10.0: `/CopyValue.svelte`, `/SessionEndNotice.svelte`, `/WorkflowEditor.svelte`, `/WorkflowActions.svelte`, `/workflows`; 0.11.0: `/Button.svelte`, `/ChangePassword.svelte`; 0.12.0: `/Icon.svelte` |
| `@tasselli/sveltekit-tools` (dev dependency) | `requireMessages`, `checkCatalogs`, `checkCatalogDirectory`, `findUncataloguedText`, `hardenDevServer`, `acquireInstance`, the `tasselli-sveltekit-tools` CLI; 0.2.0: `/seo-checks`, `/seo-checks/playwright` |

`@tasselli/sveltekit-ui` is complete in this release: the primitives, the ceremony screens (step-up dialog, sign-in flow, security and accessibility panels) and the notification screens (bell, inbox and settings).

From 0.11.0, the code that needs neither SvelteKit nor Svelte is in four packages of its own: `@tasselli/bff`,
`@tasselli/presentation`, `@tasselli/seo` and `@tasselli/ui-core`. The SvelteKit packages bring them along, so a product on
SvelteKit does not name them. They are for [an application without it](web-handler.md) and for authors of
[a kit for another framework](kit-authors.md), and the README of each lists its subpaths.

## What the Kit does not model

Tenancy, organizations, workspaces, roles and invitations; drafts and other pending product work; navigation and
application shells; where theme values come from; product API routes and error codes; login return rules.
