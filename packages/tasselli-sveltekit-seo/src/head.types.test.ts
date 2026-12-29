// Checked by svelte-check (npm run check): the types of `/head` as a page and its `load` write them today.
import type { ServerLoadEvent } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { headTags, seo, type HeadTag, type SeoData, type SeoInput, type SeoOptions, type SeoProps } from './head.ts';
import { defineRoutes } from './policy.ts';

const routes = defineRoutes({ public: ['/', '/pricing'] });
const options: SeoOptions = { origin: 'https://app.example' };
const load = (event: ServerLoadEvent): { seo: SeoData } => ({ seo: seo(routes, event, options) });

test('the event of a load, its data and the props of a page', () => {
  const data = load({ url: new URL('https://app.example/pricing'), route: { id: '/pricing' } } as ServerLoadEvent).seo;
  const input: SeoInput = { title: () => 'Pricing', description: () => 'What it costs' };
  const props: SeoProps = { ...input, data };
  const tags: HeadTag[] = headTags(props.data!, props);
  const title = tags.find((tag) => tag.tag === 'title');
  assert.equal(title?.text, 'Pricing');
  // @ts-expect-error literal text is not a message function
  const literal: SeoInput = { title: 'Pricing', description: () => '' };
  assert.isObject(literal);
});
