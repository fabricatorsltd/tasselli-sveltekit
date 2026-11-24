import type { RequestEvent } from '@sveltejs/kit';
import { accessibilityMarkup, type AccessibilityTheme } from '@fabricatorsltd/tasselli-sveltekit-presentation/accessibility';

// A product theme: the fonts and colors are the product's, resolved here and handed to the Kit.
const theme: AccessibilityTheme = {
  fonts: { default: { stack: 'Fixture Sans, system-ui, sans-serif', preload: '/fonts/fixture.woff2' } },
  colors: ({ scheme, contrast }) => ({ '--surface': `${scheme}-${contrast}` }),
};

// The preferences of this request. A product reads them from the person's account; the fixture reads a cookie. On a
// public page the handle passes an event without cookies, so the page gets the defaults.
function overridesOf(event: RequestEvent): unknown {
  try {
    return JSON.parse(event.cookies.get('a11y') ?? '{}');
  } catch {
    return {};
  }
}

export function pageMarkup(event: RequestEvent) {
  const markup = accessibilityMarkup(overridesOf(event), theme);
  return { attributes: markup.attributes, head: markup.head + markup.colors };
}
