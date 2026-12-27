export interface PageValues {
  lang: string;
  timezone: string;
  robots: string;
  attributes: string;
  head: string;
}

type Name = keyof PageValues;

export const placeholderNames: readonly Name[] = ['lang', 'timezone', 'robots', 'attributes', 'head'];

// What the scan stops at. The parts that can repeat never overlap, so a page costs one pass.
const tokens = /<!--|-->|<\/?[A-Za-z][A-Za-z0-9-]*|=[\t\n\f\r ]*["']|["'>]|%kit\.(lang|timezone|robots|attributes|head)%/g;
// A comment with no space in it is one of Svelte's: the first one opens what the app writes in the head.
const appComment = /<!--[^\s-]*-->/y;
// Elements whose content is text to the browser, or is not the page's own.
const textElements = new Set(['title', 'script', 'style', 'noscript', 'template', 'textarea', 'iframe', 'noembed', 'noframes', 'xmp']);

/**
 * Fills the page placeholders where `app.html` has them and nowhere else, since the rest of the page carries what people
 * write: `lang`, `timezone` and `attributes` in the opening tag of `<html>` or `<body>`, `robots` and `head` between the
 * elements of the head. `lang` and `timezone`, a locale and a zone of the configuration, are also filled in the part of
 * the head before the app's own. Each placeholder is filled once per page, a filled value is not read again, and nothing
 * is filled from the content of `<body>` on. The page may come in chunks: the returned function keeps its place until
 * `done`, and then tells `missing` which placeholders with a value had no place.
 */
export function pageFiller(values: () => PageValues, missing: (names: readonly Name[]) => void): (html: string, done: boolean) => string {
  const start = () => ({ filled: new Set<Name>(), place: 'between' as 'between' | 'tag' | 'comment' | 'content', tag: '', quote: '', text: '', app: false, closed: false });
  let page = start();

  const fits = (name: Name) => {
    if (page.filled.has(name) || page.place === 'comment') return false;
    if (name === 'robots' || name === 'head') return page.place === 'between' && page.text === '' && !page.closed;
    if (page.place === 'tag' && (page.tag === 'html' || page.tag === 'body')) return true;
    return name !== 'attributes' && !page.app && !page.closed;
  };

  function scan(html: string): string {
    let out = '';
    let copied = 0;
    tokens.lastIndex = 0;
    while (page.place !== 'content') {
      const found = tokens.exec(html);
      if (!found) break;
      const [token, name] = found as unknown as [string, Name | undefined];
      if (name !== undefined) {
        if (!fits(name)) continue;
        page.filled.add(name);
        out += html.slice(copied, found.index) + values()[name];
        copied = found.index + token.length;
      } else if (page.place === 'comment') {
        if (token === '-->') page.place = 'between';
      } else if (page.place === 'tag') {
        if (page.quote !== '') {
          if (token.endsWith(page.quote)) page.quote = '';
        } else if (token.startsWith('=')) {
          page.quote = token.at(-1)!;
        } else if (token.endsWith('>')) {
          page.place = page.tag === 'body' ? 'content' : 'between';
          if (textElements.has(page.tag)) page.text = page.tag;
        }
      } else if (page.text !== '') {
        if (token.toLowerCase() !== `</${page.text}`) continue;
        page.text = '';
        page.place = 'tag';
        page.tag = '';
      } else if (token === '<!--') {
        page.place = 'comment';
        appComment.lastIndex = found.index;
        if (appComment.test(html)) page.app = true;
        // `<!-->` is a whole comment.
        tokens.lastIndex = found.index + 2;
      } else if (token.startsWith('<')) {
        const tag = token.slice(1).toLowerCase();
        page.place = page.closed && tag !== 'body' ? 'content' : 'tag';
        page.tag = tag;
        if (tag === '/head') page.closed = true;
      }
    }
    return out + html.slice(copied);
  }

  return (html, done) => {
    const text = scan(html);
    if (done) {
      const { filled } = page;
      page = start();
      const left = placeholderNames.filter((name) => !filled.has(name) && values()[name] !== '');
      if (left.length) missing(left);
    }
    return text;
  };
}
