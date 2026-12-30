# Tasselli SvelteKit

Pacchetti SvelteKit per prodotti web con un backend Tasselli .NET (tassel.li).

[English](README.md)

Il Kit è il complemento frontend di [Tasselli .NET](https://github.com/fabricatorsltd/tasselli-dotnet). Fornisce al
server SvelteKit ciò che serve a ogni prodotto di questo tipo: configurazione per richiesta, propagazione delle trace,
lingua e fuso orario, il trasporto BFF, le sessioni, lo step-up e le procedure di accesso, oltre alla SEO delle pagine
pubbliche e a componenti UI accessibili. Il dominio resta al tuo prodotto: tenant, ruoli, navigazione, branding e
route arrivano al Kit tramite opzioni e callback.

## Pacchetti

| Pacchetto | Scopo |
| --- | --- |
| `@tasselli/sveltekit-bff` | BFF solo lato server: configurazione, hook, trasporto, contesto sigillato, sessione, CSRF, step-up e procedure di accesso |
| `@tasselli/sveltekit-presentation` | Lingua, fuso orario e formattazione delle date, preferenze di accessibilità e client per il browser |
| `@tasselli/sveltekit-seo` | Policy di indicizzazione, robots, metadati head, dati strutturati, sitemap, llms.txt e metriche reali |
| `@tasselli/sveltekit-tools` | Dipendenza di sviluppo: controlli dei cataloghi, protezione del dev server, controlli SEO e una CLI |
| `@tasselli/sveltekit-ui` | Componenti Svelte 5 e schermate di accesso e sicurezza, personalizzabili con proprietà CSS |

Il codice che non richiede né SvelteKit né Svelte è in quattro pacchetti, installati da quelli qui sopra:
`@tasselli/bff`, `@tasselli/presentation`, `@tasselli/seo` e `@tasselli/ui-core`. Installali direttamente solo per
[servire il BFF senza SvelteKit](docs/content/web-handler.md) o per
[scrivere un kit per un altro framework](docs/content/kit-authors.md).

Tutti i pacchetti condividono la stessa versione, da fissare in modo esatto. Il README di ogni pacchetto elenca i
suoi subpath.

## Avvio rapido

I rilasci vanno sul registro npm pubblico con lo scope `@tasselli`. Quando un rilascio è disponibile su npm, aggiungi
i pacchetti lato server a un'app SvelteKit, prendendo `<version>` dal [changelog](CHANGELOG.md):

```sh
npm install --save-exact @tasselli/sveltekit-bff@<version> @tasselli/sveltekit-presentation@<version>
```

Crea la configurazione e l'hook del server:

```ts
// src/lib/server/bff.ts
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';

export const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en'], baseLocale: 'en' } });
```

```ts
// src/hooks.server.ts
import { createHandle, createHandleError } from '@tasselli/sveltekit-bff/hooks';
import { config } from './lib/server/bff';

export const handle = createHandle({ config });
export const handleError = createHandleError();
```

Imposta le variabili `APP_*` elencate nel [riferimento della configurazione](docs/content/configuration.md): finché
non sono valide, ogni richiesta risponde 503. La [guida introduttiva](docs/content/getting-started.md) spiega i tipi
dei locals, la formattazione delle date e Cloudflare Workers.

## Compatibilità

Il Kit gira su Node e su Cloudflare Workers. Ogni subpath è compatibile con Workers, salvo quelli che il relativo
`package.json` indica come solo Node in `fabricators.runtime`, accanto all'intervallo del protocollo Tasselli che
usano in `fabricators.tasselli`. Le versioni minime di Svelte e SvelteKit sono nei `peerDependencies` di ogni
pacchetto e la [guida introduttiva](docs/content/getting-started.md) indica la versione minima di Node. I pacchetti
sono solo ESM e si importano per subpath. Consulta [runtime](docs/content/runtimes.md) prima di scegliere dove fare
il deploy.

Limiti attuali:

- Il BFF non ha un rate limiting proprio: limita le richieste di ogni indirizzo client sul reverse proxy o sull'edge,
  su Node e su Workers, per
  [le route raggiungibili senza accesso](docs/content/session.md#limit-the-requests-of-a-client).
  Il record di un browser senza sessione viene eliminato 4 ore dopo l'ultima scrittura, quello di un browser autenticato
  dopo `pruneAfterMs` (31 giorni di default); su Workers ogni record è un Durable Object a pagamento.

## Documentazione

- [Panoramica delle guide](docs/content/overview.md)
- [Installa il Kit e collega gli hook](docs/content/getting-started.md)
- [Riferimento della configurazione](docs/content/configuration.md)
- [Esecuzione su Node o su Cloudflare Workers](docs/content/runtimes.md)
- [Note di rilascio e di migrazione](CHANGELOG.md)

Le guide sono in inglese.

## Contribuire

Consulta [CONTRIBUTING.md](CONTRIBUTING.md) per proporre e verificare una modifica.

### Comandi

Usa la versione di Node indicata nel campo `engines` di [package.json](package.json).

```sh
npm ci
npm run build            # tsc build of the runtime packages into dist/
npm run check            # svelte-check of every runtime package
npm run lint:runtime     # no node:*, process, Buffer or global fetch in runtime modules (source and dist)
npm run lint:text        # characters the repository does not allow in written files
npm run test:dist        # import every public subpath from dist in plain Node
npm test                 # unit tests (Vitest: Node, server rendering of the components, jsdom component tests)
npm run test:tz          # unit tests under five process time zones
npm run test:workers     # Workers-safe unit tests inside workerd (Miniflare), Node.js compatibility off
npm run fixture:node     # adapter-node consumer: svelte-check, build, start and smoke requests
npm run fixture:workers  # adapter-cloudflare consumer: svelte-check, build, smoke requests in workerd
npm run fixture:web      # web handler on Node and in workerd, compared with the two builds above (run them first)
npm run fixture:public   # public site fixture: svelte-check and build
npm run fixture:ui       # UI fixture page built from the packages' dist: svelte-check and build
npm run test:seo         # SEO checks and Lighthouse budgets against the built public site (needs Chromium)
npm run test:ui          # UI package behavior in Chromium
npm run test:browser     # emailed-link pages and a first sign-in on the built node fixture in Chromium (run fixture:node first)
npm run verify           # all of the above
npm run test:contract    # the BFF against a real Tasselli .NET host (.NET SDK; see docs/content/testing.md)
```

Le suite nel browser richiedono Chromium: esegui `npx playwright install chromium` una volta per macchina.
`npm run test:browser` richiede anche `openssl` nel path. Le applicazioni di esempio compilano i pacchetti già
costruiti, quindi esegui prima `npm run build`.

## Sicurezza

Segnala le vulnerabilità in privato a [support@tassel.li](mailto:support@tassel.li). Non aprire issue pubbliche per
segnalarle.

## Licenza

[Mozilla Public License 2.0 (MPL-2.0)](LICENSE).
