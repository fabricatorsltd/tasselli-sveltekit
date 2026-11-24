import type { Message } from './messages';

const message =
  (table: Readonly<Record<string, string>>): Message =>
  (_inputs, options) =>
    table[options?.locale ?? 'en'] ?? table.en!;

export interface Post {
  slug: string;
  title: Message;
  body: Message;
  published: string;
}

export const posts: readonly Post[] = [
  {
    slug: 'first-post',
    title: message({ en: 'Hello from Acme', de: 'Hallo von Acme' }),
    body: message({ en: 'We opened the documentation to everyone today.', de: 'Wir haben die Dokumentation heute fuer alle geoeffnet.' }),
    published: '2026-11-02',
  },
  {
    slug: 'second-post',
    title: message({ en: 'What changed in November', de: 'Was sich im November geaendert hat' }),
    body: message({ en: 'Faster builds, clearer errors and a new plan.', de: 'Schnellere Builds, klarere Fehler und ein neuer Tarif.' }),
    published: '2026-11-20',
  },
];

/** Pages of the content-managed `/[page]` route, the same slug in every locale. */
export interface Page {
  slug: string;
  title: Message;
  body: Message;
}

export const pages: readonly Page[] = [
  {
    slug: 'about',
    title: message({ en: 'About Acme', de: 'Ueber Acme' }),
    body: message({ en: 'Acme builds a platform for teams that ship software together.', de: 'Acme baut eine Plattform fuer Teams, die gemeinsam Software ausliefern.' }),
  },
];

export interface Doc {
  path: string;
  title: Message;
  body: Message;
}

export const docs: readonly Doc[] = [
  { path: 'setup', title: message({ en: 'Setup', de: 'Einrichtung' }), body: message({ en: 'Create an account, then add your first project.', de: 'Legen Sie ein Konto an und fuegen Sie dann Ihr erstes Projekt hinzu.' }) },
  { path: 'setup/install', title: message({ en: 'Install', de: 'Installation' }), body: message({ en: 'Install the command line tool with your package manager.', de: 'Installieren Sie das Kommandozeilenwerkzeug mit Ihrem Paketmanager.' }) },
];
