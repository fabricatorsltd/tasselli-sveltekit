import {
  accessibilityOverrides,
  effectiveAccessibility,
  type EffectiveAccessibility,
  type FontFamilyPreference,
  type SaturationPreference,
} from './accessibility-model.ts';

/** What the product's theme needs to know to resolve colors. */
export interface ColorInput {
  scheme: 'light' | 'dark';
  contrast: 'standard' | 'high';
  saturation: SaturationPreference;
}

export interface FontChoice {
  /** A CSS `font-family` value, written to `--font-sans`. */
  stack: string;
  /** The `@font-face` family the stack needs first. The applier waits for it before switching to the choice. */
  face?: string;
  /** A font file to preload in the first HTML: an absolute path or an `https:` URL. */
  preload?: string;
}

/**
 * Values the product resolves; the Kit names no font file, color or brand. Where they come from (a product setting,
 * a customer's branding) is product logic: read it inside the callbacks, or pass a new theme to the applier.
 */
export interface AccessibilityTheme {
  /** Fonts by choice. A missing choice uses the `default` stack, which itself defaults to `system-ui, sans-serif`. */
  fonts?: Partial<Record<FontFamilyPreference, FontChoice>>;
  /**
   * CSS custom properties for the colors, by name with the leading `--`. Called for each scheme and contrast the
   * preferences can resolve to. Invalid names and values are dropped. A throw leaves the product's own stylesheet in
   * charge.
   */
  colors?: (input: ColorInput) => Readonly<Record<string, string>> | undefined;
}

/** What the browser reports through media queries. Unknown (`undefined`) on the server. */
export interface AccessibilityMedia {
  dark?: boolean | undefined;
  highContrast?: boolean | undefined;
  reducedMotion?: boolean | undefined;
  forcedColors?: boolean | undefined;
}

export const defaultFontStack = 'system-ui, sans-serif';

/** The id of the `<style>` element the server renders for the colors. The applier removes it once it owns them. */
export const accessibilityColorsStyleId = 'kit-accessibility-colors';

const propertyName = /^--[A-Za-z0-9_-]{1,64}$/;
// Values land in a style attribute (escaped) and a <style> block: no way out of a declaration, a rule, a comment or
// the tag.
// eslint-disable-next-line no-control-regex
const propertyValue = /^[^;{}<>\u0000-\u001f]{1,500}$/;
const fileHref = /^(?:\/(?!\/)|https:\/\/)[^\s"'<>\\]*$/;

// The functions through which a value can make the browser fetch a file. With one of them, an address the value holds
// (a quoted text, or what an unquoted url() holds) may be a path of this site or `data:`, never another host.
const fetching = /(?:url|src|image|image-set|cross-fade)\(/i;
// Those that take their address from a `var()`, whose text is not seen here; a plain url() does not substitute one.
const substituting = /(?:src|image|image-set|cross-fade)\(/i;
const addresses = /"([^"]*)"|'([^']*)'|url\(\s*([^"'\s)][^)]*)/gi;
const elsewhere = /^(?:\/\/|(?!data:)[a-z][a-z0-9+.-]*:)/i;
function fetchesElsewhere(value: string): boolean {
  if (!fetching.test(value)) return false;
  if (substituting.test(value) && /var\(/i.test(value)) return true;
  return [...value.matchAll(addresses)].some((match) => elsewhere.test((match[1] ?? match[2] ?? match[3]!).trim()));
}

// A value that stays inside its declaration: no escape, comment, or unbalanced quote (single or double) or bracket that
// would swallow the rest of a one-line <style> block.
function wellFormed(value: string): boolean {
  if (!propertyValue.test(value) || value.includes('\\') || value.includes('/*') || fetchesElsewhere(value)) return false;
  const closers: string[] = [];
  let quote: string | undefined;
  for (const char of value) {
    if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === '(') closers.push(')');
    else if (char === '[') closers.push(']');
    else if ((char === ')' || char === ']') && closers.pop() !== char) return false;
  }
  return !quote && closers.length === 0;
}

/** The custom properties the Kit writes itself; a theme color by one of these names is dropped. */
const reservedCustomProperties: readonly string[] = ['--text-scale', '--font-sans'];

/** The custom properties that are safe to write; every other entry, and every reserved name, is dropped. */
export function safeCustomProperties(input: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!input) return result;
  for (const [name, value] of Object.entries(input)) {
    if (propertyName.test(name) && !reservedCustomProperties.includes(name) && typeof value === 'string' && wellFormed(value)) result[name] = value;
  }
  return result;
}

function stackFor(choice: FontFamilyPreference, theme: AccessibilityTheme | undefined): string {
  const stack = theme?.fonts?.[choice]?.stack ?? theme?.fonts?.default?.stack;
  return stack !== undefined && wellFormed(stack) ? stack : defaultFontStack;
}

/** The font the active choice needs, for waiting on its face and preloading its file. */
export function fontFor(choice: FontFamilyPreference, theme: AccessibilityTheme | undefined): FontChoice | undefined {
  return theme?.fonts?.[choice];
}

export type AccessibilityAttributes = Record<string, string>;

/**
 * The `data-*` attributes of `<html>` as `dataset` keys. The same function feeds the server markup and the browser
 * applier, so the first paint and the hydrated page agree. Values that depend on a media query are left out while the
 * media state is unknown.
 */
export function accessibilityAttributes(value: EffectiveAccessibility, media: AccessibilityMedia = {}): AccessibilityAttributes {
  const attributes: AccessibilityAttributes = {
    saturation: value.saturation,
    lineSpacing: value.lineSpacing,
    letterSpacing: value.letterSpacing,
    wordSpacing: value.wordSpacing,
    fontWeight: value.fontWeight,
    textAlign: value.textAlign,
    fontFamily: value.fontFamily,
    underlineLinks: String(value.underlineLinks),
    emphasizeFocus: String(value.emphasizeFocus),
    highlightHeadings: String(value.highlightHeadings),
    highlightControls: String(value.highlightControls),
    cursorSize: value.cursorSize,
    readingGuide: value.readingGuide,
    hideDecorativeImages: String(value.hideDecorativeImages),
    singleKeyShortcuts: String(value.singleKeyShortcuts),
  };
  const scheme = value.colorScheme === 'system' ? (media.dark === undefined ? undefined : media.dark ? 'dark' : 'light') : value.colorScheme;
  const contrast =
    value.contrast === 'system' ? (media.highContrast === undefined ? undefined : media.highContrast ? 'high' : 'standard') : value.contrast;
  const motion =
    value.motion === 'system' ? (media.reducedMotion === undefined ? undefined : media.reducedMotion ? 'reduced' : 'standard') : value.motion;
  if (scheme) attributes.colorScheme = scheme;
  if (contrast) attributes.contrast = contrast;
  if (scheme && contrast) attributes.theme = contrast === 'high' ? `hc-${scheme}` : scheme;
  if (motion) attributes.motion = motion;
  if (media.forcedColors !== undefined) attributes.forcedColors = String(media.forcedColors);
  return attributes;
}

/** The custom properties of the layout: `--text-scale` and `--font-sans`. */
export function accessibilityLayoutStyle(value: EffectiveAccessibility, theme?: AccessibilityTheme): Record<string, string> {
  return { '--text-scale': String(value.textScale / 100), '--font-sans': stackFor(value.fontFamily, theme) };
}

/** The color properties for one resolved scheme and contrast; empty when the theme names none or throws. */
export function accessibilityColors(theme: AccessibilityTheme | undefined, input: ColorInput): Record<string, string> {
  try {
    return safeCustomProperties(theme?.colors?.(input));
  } catch {
    return {};
  }
}

const kebab = (key: string) => key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
const escapeAttribute = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

export interface AccessibilityMarkupOptions {
  /**
   * The selector of the color block. The default `:root:root` outranks a product stylesheet that sets the same
   * properties on `:root`, which `%sveltekit.head%` places after `%kit.head%`.
   */
  colorSelector?: string;
  /** Called with a failure that left the markup empty. The page then renders without it and the browser applies it. */
  onError?: (error: unknown) => void;
}

export interface AccessibilityMarkup {
  /** Goes to `%kit.attributes%`: the `data-*` attributes and the layout `style`. */
  attributes: string;
  /** A preload link for the font the preferences select. */
  head: string;
  /** The color `<style>`, one block per media query the preferences leave open. Put it in the head. */
  colors: string;
}

function selector(value: string | undefined): string {
  if (value === undefined) return ':root:root';
  if (!/^[^;{}<>\u0000-\u001f]{1,200}$/.test(value) || !wellFormed(value)) throw new Error('Invalid color selector.');
  return value;
}

const fontTypes: Record<string, string> = { woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf' };

function colorStyle(value: EffectiveAccessibility, theme: AccessibilityTheme | undefined, selector: string): string {
  if (!theme?.colors) return '';
  const schemes: ColorInput['scheme'][] = value.colorScheme === 'system' ? ['light', 'dark'] : [value.colorScheme];
  const contrasts: ColorInput['contrast'][] = value.contrast === 'system' ? ['standard', 'high'] : [value.contrast];
  let css = '';
  for (const scheme of schemes) {
    for (const contrast of contrasts) {
      const properties = Object.entries(accessibilityColors(theme, { scheme, contrast, saturation: value.saturation }));
      if (!properties.length) continue;
      const block = `${selector}{${properties.map(([name, color]) => `${name}:${color}`).join(';')}}`;
      // One block per combination, each excluding the others, so a property one combination sets never stays active
      // under another: the same set of properties the applier writes for that media state.
      const media = [
        schemes.length > 1 ? (scheme === 'dark' ? '(prefers-color-scheme: dark)' : '(not (prefers-color-scheme: dark))') : '',
        contrasts.length > 1 ? (contrast === 'high' ? '(prefers-contrast: more)' : '(not (prefers-contrast: more))') : '',
      ].filter(Boolean);
      css += media.length ? `@media ${media.join(' and ')}{${block}}` : block;
    }
  }
  // Forced colors replace the palette, as in the browser applier.
  return css ? `<style id="${accessibilityColorsStyleId}">@media not (forced-colors: active){${css}}</style>` : '';
}

/**
 * The first-HTML markup for the preferences in effect for this request, for the `pageMarkup` callback of the server
 * handle. Everything the preferences and the request determine is in the first HTML; what depends on a media query
 * the server cannot see follows as media-query blocks (colors) or after hydration (`motion`, `forcedColors`).
 * The overrides are validated here, so they can come straight from a request or a stored record. A failure never fails
 * the render: the result is empty and the browser applies the same presentation.
 */
export function accessibilityMarkup(overrides: unknown, theme?: AccessibilityTheme, options: AccessibilityMarkupOptions = {}): AccessibilityMarkup {
  try {
    const value = effectiveAccessibility(accessibilityOverrides(overrides ?? {}));
    const data = Object.entries(accessibilityAttributes(value)).map(([key, item]) => `data-${kebab(key)}="${escapeAttribute(item)}"`);
    const style = Object.entries(accessibilityLayoutStyle(value, theme)).map(([name, item]) => `${name}: ${item}`);
    const href = fontFor(value.fontFamily, theme)?.preload;
    let head = '';
    if (href !== undefined && fileHref.test(href)) {
      const extension = href.split(/[?#]/)[0]!.split('.').pop()!.toLowerCase();
      const type = Object.hasOwn(fontTypes, extension) ? fontTypes[extension] : undefined;
      head = `<link rel="preload" href="${escapeAttribute(href)}" as="font"${type ? ` type="${type}"` : ''} crossorigin="anonymous" />`;
    }
    return {
      attributes: [...data, `style="${escapeAttribute(style.join('; '))}"`].join(' '),
      head,
      colors: colorStyle(value, theme, selector(options.colorSelector)),
    };
  } catch (error) {
    options.onError?.(error);
    return { attributes: '', head: '', colors: '' };
  }
}
