# @tasselli/ui-core

What the screens of products on Tasselli share across frameworks: logic, messages and the theme, without components. No
framework is a dependency, a peer or a type of this package, and it does not depend on `@tasselli/bff`: it is made for the
browser. Every subpath also loads on a server and on Workers.

A product on SvelteKit installs `@tasselli/sveltekit-ui`, which brings this package, exports the same names under the same
subpaths and adds the Svelte components. This one is for an application without SvelteKit that draws its own screens, and
for authors of [a kit for another framework](../../docs/content/kit-authors.md).

Requirements: Node 22.17 or later. ESM only; import by subpath. All Kit packages share one version; pin it exactly.

- `/ceremony`, `/passkeys`, `/stepup`, `/approval`: the client type of the ceremonies and their failure text, the WebAuthn
  codecs, the step-up operations and the wait for an approval on another device.
- `/confirm` and `/confirmation`: the rules of a confirmation, and the flow of a held one with its state.
- `/context`: what a kit provides to its components (copy, icons, error messages, step-up, toaster) and `resolveUiContext`,
  which joins nested providers. The binding to the context of a framework is the kit's.
- `/notifications` and `/toast`: state with `subscribe`. `/session-end`: the watch over the end of the page's session.
- `/webhooks`, `/workflows`: the types and calls of those screens.
- `/preferences`, `/shortcuts`, `/focus`, `/link`, `/email-code`, `/isolate`: helpers of single controls.
- `/messages` and `/messages/it`, with `/messages/en.json` and `/messages/it.json`: the `kit` catalog.
- `/theme.css`: the `--kit-*` custom properties. Components of every kit use them, so that they look the same.

`/confirmation`, `/session-end`, `/approval`, `/email-code` and `/isolate` are not subpaths of the SvelteKit package. They are
public here for authors of a kit, who build the same dialogs and controls on them.

`/qr`, `/workflow-definition` and `/workflow-diagram` are marked `@internal`. They are exported because the SvelteKit package
imports them, and they come without a promise of stability: any release may change or remove them.

The [README of the SvelteKit package](../tasselli-sveltekit-ui/README.md) says more of each subpath.
