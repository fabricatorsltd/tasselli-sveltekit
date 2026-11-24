import type { RequestEvent } from '@sveltejs/kit';
import { accessibilityMarkup, type AccessibilityTheme } from '@fabricatorsltd/tasselli-sveltekit-presentation/accessibility';
import { routePolicy } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import { routes } from './routes';

// A product theme: the fonts and colors are the product's, resolved here and handed to the Kit.
const theme: AccessibilityTheme = {
  fonts: { default: { stack: 'Fixture Sans, system-ui, sans-serif', preload: '/fonts/fixture.woff2' } },
  colors: ({ scheme, contrast }) => ({ '--surface': `${scheme}-${contrast}` }),
};

// The preferences of this request. A product reads them from the person's account; the fixture reads a cookie. A
// public page renders from its URL alone, so it gets the defaults and reads no cookie.
function overridesOf(event: RequestEvent): unknown {
  if (routePolicy(routes, event).visibility === 'public') return {};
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
