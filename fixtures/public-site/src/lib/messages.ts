// Message functions shaped like the ones Paraglide generates: (inputs, { locale }) => text. The Kit takes this shape
// structurally, so the fixture needs no Paraglide runtime.

export type Message = (inputs?: Record<string, never>, options?: { locale?: string }) => string;

const message =
  (table: Readonly<Record<string, string>>): Message =>
  (_inputs, options) =>
    table[options?.locale ?? 'en'] ?? table.en!;

export const m = {
  site_name: message({ en: 'Acme Docs', de: 'Acme Doku' }),
  site_tagline: message({ en: 'Public documentation for the Acme platform.', de: 'Oeffentliche Dokumentation der Acme-Plattform.' }),
  nav_pricing: message({ en: 'Pricing', de: 'Preise' }),
  nav_blog: message({ en: 'Blog', de: 'Beitraege' }),
  nav_docs: message({ en: 'Documentation', de: 'Dokumentation' }),
  nav_legal: message({ en: 'Privacy', de: 'Datenschutz' }),
  nav_about: message({ en: 'About', de: 'Ueber uns' }),
  nav_signin: message({ en: 'Sign in', de: 'Anmelden' }),
  home_title: message({ en: 'Acme Docs: build with the platform', de: 'Acme Doku: mit der Plattform bauen' }),
  home_description: message({ en: 'Guides, pricing and news for teams that build on the Acme platform.', de: 'Anleitungen, Preise und Neuigkeiten fuer Teams, die auf der Acme-Plattform bauen.' }),
  home_heading: message({ en: 'Build with the Acme platform', de: 'Mit der Acme-Plattform bauen' }),
  home_body: message({ en: 'Read the guides, compare the plans and follow what is new.', de: 'Lesen Sie die Anleitungen, vergleichen Sie die Tarife und verfolgen Sie Neuigkeiten.' }),
  pricing_title: message({ en: 'Pricing | Acme Docs', de: 'Preise | Acme Doku' }),
  pricing_description: message({ en: 'Two plans, billed monthly, with a free trial.', de: 'Zwei Tarife, monatlich abgerechnet, mit kostenloser Testphase.' }),
  pricing_heading: message({ en: 'Plans and pricing', de: 'Tarife und Preise' }),
  pricing_body: message({ en: 'Team costs 19 EUR per month. Business costs 49 EUR per month.', de: 'Team kostet 19 EUR pro Monat. Business kostet 49 EUR pro Monat.' }),
  pricing_image_alt: message({ en: 'A bar chart of the two plans', de: 'Ein Balkendiagramm der beiden Tarife' }),
  faq_question: message({ en: 'Is there a free trial?', de: 'Gibt es eine kostenlose Testphase?' }),
  faq_answer: message({ en: 'Yes, 14 days, no card needed.', de: 'Ja, 14 Tage, ohne Karte.' }),
  blog_title: message({ en: 'Blog | Acme Docs', de: 'Beitraege | Acme Doku' }),
  blog_description: message({ en: 'News and notes from the Acme team.', de: 'Neuigkeiten und Notizen vom Acme-Team.' }),
  blog_heading: message({ en: 'Blog', de: 'Beitraege' }),
  docs_title: message({ en: 'Documentation | Acme Docs', de: 'Dokumentation | Acme Doku' }),
  docs_description: message({ en: 'Setup and installation guides.', de: 'Anleitungen zu Einrichtung und Installation.' }),
  docs_heading: message({ en: 'Documentation', de: 'Dokumentation' }),
  legal_title: message({ en: 'Privacy | Acme Docs', de: 'Datenschutz | Acme Doku' }),
  legal_description: message({ en: 'How this site handles your data.', de: 'Wie diese Seite mit Ihren Daten umgeht.' }),
  legal_heading: message({ en: 'Privacy', de: 'Datenschutz' }),
  legal_body: message({ en: 'This site sets no cookies and keeps no record of visitors.', de: 'Diese Seite setzt keine Cookies und fuehrt keine Besucherliste.' }),
  route_pricing: message({ en: 'pricing', de: 'preise' }),
  route_pricing_aliases: message({ en: '', de: 'preisliste, tarife' }),
  route_blog: message({ en: 'blog', de: 'beitraege' }),
  route_legal: message({ en: 'legal/privacy', de: 'rechtliches/datenschutz' }),
  llms_summary: message({ en: 'Documentation, pricing and news for the Acme platform.', de: 'Dokumentation, Preise und Neuigkeiten zur Acme-Plattform.' }),
  llms_section: message({ en: 'Pages', de: 'Seiten' }),
};
