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

- Sessione, procedure di accesso e step-up richiedono un archivio del contesto, e il Kit fornisce solo l'archivio su
  file sigillato per Node (`/context/file-store`). Su Workers funzionano solo le parti che non ne hanno bisogno.
- Il BFF non limita le richieste per browser: un client che legge di proposito il token CSRF può creare record di
  contesto, che la pulizia oraria rimuove. Il rate limiting spetta all'host o all'edge.
- La callback OIDC `form_post` di Apple non è stata testata con `csrf.trustedOrigins` di SvelteKit.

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
npm run build            # build tsc dei pacchetti di runtime in dist/
npm run check            # svelte-check di ogni pacchetto di runtime
npm run lint:runtime     # nessun node:*, process, Buffer o fetch globale nei moduli di runtime (sorgente e dist)
npm run lint:text        # caratteri non ammessi nei file scritti del repository
npm run test:dist        # importa ogni subpath pubblico da dist in Node
npm test                 # test unitari (Vitest: Node, rendering lato server dei componenti, test dei componenti con jsdom)
npm run test:tz          # test unitari con cinque fusi orari del processo
npm run test:workers     # test unitari compatibili con Workers dentro workerd (Miniflare), senza compatibilità Node.js
npm run fixture:node     # applicazione di esempio adapter-node: svelte-check, build, avvio e richieste di prova
npm run fixture:workers  # applicazione di esempio adapter-cloudflare: svelte-check, build, richieste di prova in workerd
npm run fixture:public   # sito pubblico di esempio: svelte-check e build
npm run fixture:ui       # pagina di esempio della UI costruita dal dist dei pacchetti: svelte-check e build
npm run test:seo         # controlli SEO e budget Lighthouse sul sito pubblico compilato (richiede Chromium)
npm run test:ui          # comportamento del pacchetto UI in Chromium
npm run test:browser     # pagine dei link via email e primo accesso sull'esempio node compilato in Chromium (prima fixture:node)
npm run verify           # tutti i comandi precedenti
npm run test:contract    # il BFF contro un host Tasselli .NET reale (SDK .NET; vedi docs/content/testing.md)
```

Le suite nel browser richiedono Chromium: esegui `npx playwright install chromium` una volta per macchina.
`npm run test:browser` richiede anche `openssl` nel path. Le applicazioni di esempio compilano i pacchetti già
costruiti, quindi esegui prima `npm run build`.

## Sicurezza

Segnala le vulnerabilità in privato a [support@tassel.li](mailto:support@tassel.li). Non aprire issue pubbliche per
segnalarle.

## Licenza

[Mozilla Public License 2.0 (MPL-2.0)](LICENSE).
