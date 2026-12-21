export interface PageValues {
  lang: string;
  timezone: string;
  robots: string;
  attributes: string;
  head: string;
}

const placeholder = /%kit\.(lang|timezone|robots|attributes|head)%/g;

/** Fills the first occurrence of each page placeholder, in one pass: a copy of the page per placeholder adds up. */
export function fillPlaceholders(html: string, values: () => PageValues): string {
  let filled: PageValues | undefined;
  const done = new Set<string>();
  return html.replace(placeholder, (match, name: keyof PageValues) => {
    if (done.has(name)) return match;
    done.add(name);
    filled ??= values();
    // Product markup for `attributes` may carry the head placeholder: it is filled there when the page has none before.
    if (name !== 'attributes' || done.has('head') || !filled.attributes.includes('%kit.head%')) return filled[name];
    done.add('head');
    const { head } = filled;
    return filled.attributes.replace('%kit.head%', () => head);
  });
}
