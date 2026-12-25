import type { RequestEvent } from '@sveltejs/kit';
import { sitemapHandler } from '@tasselli/sveltekit-seo/sitemap';
import { routes } from '../../lib/routes';
import type { RequestHandler } from './$types';

const sitemap = () =>
  sitemapHandler<RequestEvent>({
    routes,
    origin: 'https://app.example',
    async *entries({ url }) {
      if (url.searchParams.has('leave')) await new Promise(() => {});
    },
  });
// A handler keeps its sitemap for a minute, so each check has its own.
const [first, second] = [sitemap(), sitemap()];

// With `leave` the request ends after that many ms while its calculation still reads the entries: Workers drop the calculation
// (dropped-smoke.mjs).
export const GET: RequestHandler = async (event) => {
  const leave = event.url.searchParams.get('leave');
  const answer = (event.url.searchParams.has('second') ? second : first)(event);
  if (leave === null) return answer;
  await new Promise((resolve) => setTimeout(resolve, Number(leave)));
  return new Response(null, { status: 202 });
};
