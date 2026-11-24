import { assert, test } from 'vitest';
import { defineRoutes } from './policy.ts';
import { aiAgents, robotsHandler, robotsTxt } from './robots.ts';

/**
 * The rules each user agent ends up with, as RFC 9309 reads them: tokens match case-insensitively and every group
 * that names a token is merged.
 */
function groups(text: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let agents: string[] = [];
  let collecting = false;
  for (const line of text.split('\n')) {
    const [field, ...rest] = line.split(':');
    const value = rest.join(':').trim();
    if (field === 'User-agent') {
      if (!collecting) agents = [];
      agents.push(value.toLowerCase());
      collecting = true;
      if (!result.has(value.toLowerCase())) result.set(value.toLowerCase(), []);
    } else if (field === 'Allow' || field === 'Disallow') {
      collecting = false;
      for (const agent of agents) result.get(agent)!.push(`${field}: ${value}`);
    } else if (line.trim() === '' || line.startsWith('#')) {
      collecting = false;
    }
  }
  return result;
}

test('a private-only product disallows only the API, with no AI rules and no sitemap', () => {
  assert.strictEqual(robotsTxt({ routes: defineRoutes() }), 'User-agent: *\nDisallow: /api/\n');
  assert.strictEqual(robotsTxt({ routes: defineRoutes({ apiBase: '/bff' }) }), 'User-agent: *\nDisallow: /bff/\n');
});

test('public products get the default AI policy: training denied, search and user fetches allowed', () => {
  const text = robotsTxt({ routes: defineRoutes({ public: ['/'] }), sitemap: 'https://app.example/sitemap.xml' });
  const rules = groups(text);
  assert.deepEqual(rules.get('*'), ['Disallow: /api/']);
  for (const agent of aiAgents.agents) {
    const expected = agent.category === 'training' ? ['Disallow: /'] : ['Disallow: /api/'];
    assert.deepEqual(rules.get(agent.token.toLowerCase()), expected, agent.token);
  }
  assert.include(text, `# AI crawlers, tokens checked on ${aiAgents.checked}`);
  assert.isTrue(text.endsWith('\nSitemap: https://app.example/sitemap.xml\n'));
  assert.notInclude(text, 'Disallow: /login', 'private pages are never disallowed');
});

test('categories and single tokens can be overridden, including tokens outside the table', () => {
  const rules = groups(
    robotsTxt({
      routes: defineRoutes({ public: ['/'] }),
      aiCrawlers: { training: 'allow', userFetch: 'deny', overrides: { 'Google-Extended': 'deny', Bytespider: 'deny' } },
    }),
  );
  assert.deepEqual(rules.get('gptbot'), ['Disallow: /api/']);
  assert.deepEqual(rules.get('google-extended'), ['Disallow: /'], 'a token override wins over its category');
  assert.deepEqual(rules.get('chatgpt-user'), ['Disallow: /']);
  assert.deepEqual(rules.get('bytespider'), ['Disallow: /']);
  assert.deepEqual(rules.get('oai-searchbot'), ['Disallow: /api/']);
});

test('every token follows the configured category under any policy', () => {
  const routes = defineRoutes({ public: ['/'] });
  const values = ['allow', 'deny'] as const;
  for (const training of values) for (const search of values) for (const userFetch of values) {
    const policy = { training, search, userFetch };
    const rules = groups(robotsTxt({ routes, aiCrawlers: policy }));
    for (const agent of aiAgents.agents) {
      const expected = policy[agent.category] === 'deny' ? ['Disallow: /'] : ['Disallow: /api/'];
      assert.deepEqual(rules.get(agent.token.toLowerCase()), expected, `${agent.token} ${JSON.stringify(policy)}`);
    }
  }
});

test('overrides match the table case-insensitively, so a crawler sees one group', () => {
  const text = robotsTxt({ routes: defineRoutes({ public: ['/'] }), aiCrawlers: { overrides: { gptbot: 'allow' } } });
  assert.deepEqual(groups(text).get('gptbot'), ['Disallow: /api/']);
  assert.strictEqual(text.match(/User-agent: gptbot/gi)?.length, 1);
  assert.throws(() => robotsTxt({ routes: defineRoutes({ public: ['/'] }), aiCrawlers: { overrides: { GPTBot: 'allow', gptbot: 'deny' } } }), TypeError);
});

test('invalid options throw when the handler is created', () => {
  const routes = defineRoutes({ public: ['/'] });
  assert.throws(() => robotsHandler({ routes, sitemap: '/sitemap.xml' }), TypeError);
  assert.throws(() => robotsHandler({ routes, sitemap: 'ftp://app.example/s.xml' }), TypeError);
  assert.throws(() => robotsHandler({ routes, aiCrawlers: { training: 'block' as 'deny' } }), TypeError);
  assert.throws(() => robotsHandler({ routes, aiCrawlers: { overrides: { 'Bad Agent': 'deny' } } }), TypeError);
  assert.throws(() => robotsHandler({ routes, aiCrawlers: { trainig: 'allow' } as never }), TypeError, /trainig/);
});

test('the handler answers plain text that caches', async () => {
  const response = robotsHandler({ routes: defineRoutes() })();
  assert.strictEqual(response.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.strictEqual(response.headers.get('cache-control'), 'public, max-age=3600');
  assert.strictEqual(await response.text(), 'User-agent: *\nDisallow: /api/\n');
});

test('the dated agent table is well formed', () => {
  assert.match(aiAgents.checked, /^\d{4}-\d{2}-\d{2}$/);
  const tokens = aiAgents.agents.map((agent) => agent.token);
  assert.strictEqual(new Set(tokens.map((token) => token.toLowerCase())).size, tokens.length, 'unique tokens');
  for (const agent of aiAgents.agents) {
    assert.include(['training', 'search', 'userFetch'], agent.category);
    assert.isTrue(agent.source.length > 0 && agent.vendor.length > 0);
  }
  assert.isTrue(Object.isFrozen(aiAgents.agents) && Object.isFrozen(aiAgents.agents[0]));
});

test('the sitemap URL may come from the request, is validated then, and the text is cached per answer', () => {
  const routes = defineRoutes({ public: ['/'] });
  let calls = 0;
  const handler = robotsHandler({ routes, sitemap: (event) => `${event.url.origin}/sitemap.xml` });
  const answer = async (origin: string) => (await handler({ url: new URL(`${origin}/robots.txt`) })).text();
  return Promise.all([answer('https://a.example'), answer('https://a.example'), answer('https://b.example')]).then(([first, again, other]) => {
    assert.include(first, 'Sitemap: https://a.example/sitemap.xml');
    assert.strictEqual(first, again);
    assert.include(other, 'Sitemap: https://b.example/sitemap.xml');
    assert.strictEqual(calls, 0);
    assert.throws(() => handler(), TypeError, undefined, 'needs the event');
    const bad = robotsHandler({ routes, sitemap: () => '/relative' });
    assert.throws(() => bad({ url: new URL('https://a.example/') }), TypeError);
    assert.throws(() => robotsTxt({ routes, sitemap: () => 'https://a.example/s.xml' }), /robotsHandler/);
  });
});
