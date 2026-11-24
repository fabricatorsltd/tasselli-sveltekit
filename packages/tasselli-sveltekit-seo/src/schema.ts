// schema.org structured data. Builders take typed, plain-text inputs and return JSON-LD nodes; jsonLd() renders them
// as a script block whose JSON can never close the element.

export type JsonLdValue = string | number | boolean | null | JsonLdValue[] | { [key: string]: JsonLdValue | undefined };

export interface JsonLdNode {
  '@context'?: 'https://schema.org';
  '@type': string;
  [key: string]: JsonLdValue | undefined;
}

const context = 'https://schema.org' as const;

function text(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${where} must be a non-empty string.`);
  return value;
}

function url(value: unknown, where: string): string {
  let parsed: URL;
  try {
    parsed = new URL(text(value, where));
  } catch {
    throw new TypeError(`${where} must be an absolute http or https URL.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new TypeError(`${where} must be an absolute http or https URL.`);
  return parsed.href;
}

const isoDate = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function date(value: Date | string, where: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError(`${where} is an invalid date.`);
    return value.toISOString();
  }
  if (!isoDate.test(value)) throw new TypeError(`${where} must be an ISO 8601 date or date-time.`);
  return value;
}

const optional = <T, R>(value: T | undefined, map: (value: T) => R): R | undefined => (value === undefined ? undefined : map(value));
const urls = (list: readonly string[] | undefined, where: string) => optional(list, (items) => items.map((item, index) => url(item, `${where}[${index}]`)));

export interface OrganizationInput {
  name: string;
  url: string;
  logo?: string;
  description?: string;
  /** Profiles of the organization on other sites. */
  sameAs?: readonly string[];
}

export function organization(input: OrganizationInput): JsonLdNode {
  return {
    '@type': 'Organization',
    name: text(input.name, 'organization.name'),
    url: url(input.url, 'organization.url'),
    logo: optional(input.logo, (value) => url(value, 'organization.logo')),
    description: optional(input.description, (value) => text(value, 'organization.description')),
    sameAs: urls(input.sameAs, 'organization.sameAs'),
  };
}

export interface WebsiteInput {
  name: string;
  url: string;
  description?: string;
  /** BCP 47 language tags the site is available in. */
  inLanguage?: string | readonly string[];
}

export function website(input: WebsiteInput): JsonLdNode {
  return {
    '@type': 'WebSite',
    name: text(input.name, 'website.name'),
    url: url(input.url, 'website.url'),
    description: optional(input.description, (value) => text(value, 'website.description')),
    inLanguage: input.inLanguage === undefined ? undefined : typeof input.inLanguage === 'string' ? text(input.inLanguage, 'website.inLanguage') : [...input.inLanguage],
  };
}

export interface BreadcrumbItem {
  name: string;
  /** Absolute URL; the last item may omit it. */
  url?: string;
}

export function breadcrumbList(items: readonly BreadcrumbItem[]): JsonLdNode {
  if (items.length === 0) throw new TypeError('breadcrumbList needs at least one item.');
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: text(item.name, `breadcrumbList[${index}].name`),
      item: optional(item.url, (value) => url(value, `breadcrumbList[${index}].url`)),
    })),
  };
}

export interface PersonInput {
  name: string;
  url?: string;
}

const person = (input: PersonInput, where: string): JsonLdValue => ({ '@type': 'Person', name: text(input.name, `${where}.name`), url: optional(input.url, (value) => url(value, `${where}.url`)) });

export interface ArticleInput {
  headline: string;
  url: string;
  datePublished: Date | string;
  dateModified?: Date | string;
  author: PersonInput | readonly PersonInput[];
  /** The publishing organization, from `organization()`. */
  publisher?: JsonLdNode;
  image?: string | readonly string[];
  description?: string;
  inLanguage?: string;
}

export function article(input: ArticleInput): JsonLdNode {
  const authors = 'name' in input.author ? [input.author] : [...(input.author as readonly PersonInput[])];
  if (authors.length === 0) throw new TypeError('article.author needs at least one author.');
  return {
    '@type': 'Article',
    headline: text(input.headline, 'article.headline'),
    mainEntityOfPage: url(input.url, 'article.url'),
    datePublished: date(input.datePublished, 'article.datePublished'),
    dateModified: optional(input.dateModified, (value) => date(value, 'article.dateModified')),
    author: authors.map((author, index) => person(author, `article.author[${index}]`)),
    publisher: input.publisher && (({ '@context': _context, ...rest }) => rest)(input.publisher),
    image: input.image === undefined ? undefined : typeof input.image === 'string' ? url(input.image, 'article.image') : urls(input.image, 'article.image'),
    description: optional(input.description, (value) => text(value, 'article.description')),
    inLanguage: optional(input.inLanguage, (value) => text(value, 'article.inLanguage')),
  };
}

export interface OfferInput {
  /** A decimal such as `19.90`. */
  price: number | string;
  /** ISO 4217 code such as `EUR`. */
  priceCurrency: string;
  availability?: 'InStock' | 'OutOfStock' | 'PreOrder' | 'Discontinued' | 'LimitedAvailability';
  url?: string;
}

function offer(input: OfferInput, where: string): JsonLdValue {
  const price = String(input.price);
  if (!/^\d+(?:\.\d+)?$/.test(price)) throw new TypeError(`${where}.price must be a non-negative decimal.`);
  if (!/^[A-Z]{3}$/.test(input.priceCurrency)) throw new TypeError(`${where}.priceCurrency must be an ISO 4217 code such as EUR.`);
  return {
    '@type': 'Offer',
    price,
    priceCurrency: input.priceCurrency,
    availability: optional(input.availability, (value) => `https://schema.org/${value}`),
    url: optional(input.url, (value) => url(value, `${where}.url`)),
  };
}

export interface ProductInput {
  name: string;
  description?: string;
  image?: string | readonly string[];
  sku?: string;
  brand?: string;
  offers?: OfferInput;
}

export function product(input: ProductInput): JsonLdNode {
  return {
    '@type': 'Product',
    name: text(input.name, 'product.name'),
    description: optional(input.description, (value) => text(value, 'product.description')),
    image: input.image === undefined ? undefined : typeof input.image === 'string' ? url(input.image, 'product.image') : urls(input.image, 'product.image'),
    sku: optional(input.sku, (value) => text(value, 'product.sku')),
    brand: optional(input.brand, (value) => ({ '@type': 'Brand', name: text(value, 'product.brand') })),
    offers: optional(input.offers, (value) => offer(value, 'product.offers')),
  };
}

export interface FaqItem {
  question: string;
  /** Plain text. */
  answer: string;
}

export function faqPage(items: readonly FaqItem[]): JsonLdNode {
  if (items.length === 0) throw new TypeError('faqPage needs at least one question.');
  return {
    '@type': 'FAQPage',
    mainEntity: items.map((item, index) => ({
      '@type': 'Question',
      name: text(item.question, `faqPage[${index}].question`),
      acceptedAnswer: { '@type': 'Answer', text: text(item.answer, `faqPage[${index}].answer`) },
    })),
  };
}

export interface SoftwareApplicationInput {
  name: string;
  /** For example `BusinessApplication` or `DeveloperApplication`. */
  applicationCategory: string;
  operatingSystem?: string;
  url?: string;
  description?: string;
  offers?: OfferInput;
}

export function softwareApplication(input: SoftwareApplicationInput): JsonLdNode {
  return {
    '@type': 'SoftwareApplication',
    name: text(input.name, 'softwareApplication.name'),
    applicationCategory: text(input.applicationCategory, 'softwareApplication.applicationCategory'),
    operatingSystem: optional(input.operatingSystem, (value) => text(value, 'softwareApplication.operatingSystem')),
    url: optional(input.url, (value) => url(value, 'softwareApplication.url')),
    description: optional(input.description, (value) => text(value, 'softwareApplication.description')),
    offers: optional(input.offers, (value) => offer(value, 'softwareApplication.offers')),
  };
}

/**
 * The JSON of a node, or of several nodes as one `@graph`, with `<`, `>`, `&`, U+2028 and U+2029 written as Unicode
 * escapes. `<` and `>` never appear raw, so no value can close the script element or open a comment.
 */
export function serializeJsonLd(value: JsonLdNode | readonly JsonLdNode[]): string {
  const nodes = Array.isArray(value) ? (value as readonly JsonLdNode[]) : [value as JsonLdNode];
  if (nodes.length === 0) throw new TypeError('jsonLd needs at least one node.');
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || typeof node['@type'] !== 'string' || node['@type'] === '') throw new TypeError('A JSON-LD node needs an @type.');
  }
  const bare = (node: JsonLdNode) => {
    const { '@context': _context, ...rest } = node;
    return rest;
  };
  const document = nodes.length === 1 ? { '@context': context, ...bare(nodes[0]!) } : { '@context': context, '@graph': nodes.map(bare) };
  return JSON.stringify(document).replace(/[<>&\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * A `<script type="application/ld+json">` block. Browsers do not execute it, so a `script-src 'self'` policy does not
 * block it. In Svelte, render it with `{@html jsonLd(node)}` inside `<svelte:head>`, or pass it to `<Seo jsonLd>`.
 */
export function jsonLd(value: JsonLdNode | readonly JsonLdNode[]): string {
  return `<script type="application/ld+json">${serializeJsonLd(value)}</script>`;
}
