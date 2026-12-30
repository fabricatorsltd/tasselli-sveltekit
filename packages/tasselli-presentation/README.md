# @tasselli/presentation

Isomorphic time and locale helpers, request presentation resolution, accessibility preferences, per-device preference
helpers and the browser client of the BFF, for products on Tasselli. No framework is a dependency, a peer or a type of
this package. Every subpath is Workers-safe.

A product on SvelteKit installs `@tasselli/sveltekit-presentation`, which brings this package and exports the same names
under the same subpaths. This one is for an application without SvelteKit and for authors of
[a kit for another framework](../../docs/content/kit-authors.md).

Requirements: Node 22.17 or later. ESM only; import by subpath. All Kit packages share one version; pin it exactly.

- `/presentation`: `presentationFor` resolves the locale and time zone of a request against the allowlists.
- `/time`: parses wire instants and formats dates and times in the presentation in force.
- `/locale`: aligns the language cookie with the person's saved language. `LocaleCookies` is the cookie object it takes.
- `/accessibility`: the preferences of a person, their device and account stores, and the markup of the first HTML.
- `/prefs`: versioned per-device preferences in `localStorage`.
- `/client`: `createClient()`, the calls to the BFF with CSRF, request ids and typed failures.
- `/scope`: client state that belongs to one signed-in person.
- `/realtime-client`, `/presence-client` and `/search-client`: the browser side of the realtime, presence and search routes.

The [README of the SvelteKit package](../tasselli-sveltekit-presentation/README.md) describes each subpath with examples.
