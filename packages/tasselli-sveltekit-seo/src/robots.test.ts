import { assert, test } from 'vitest';
import { defineRoutes } from './policy.ts';
import { aiAgents, robotsHandler, robotsTxt } from './robots.ts';

/** The rule each user agent ends up with: the group that names it, else the * group. */
function groups(text: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let agents: string[] = [];
  let collecting = false;
  for (const line of text.split('\n')) {
    const [field, ...rest] = line.split(':');
    const value = rest.join(':').trim();
    if (field === 'User-agent') {
      if (!collecting) agents = [];
      agents.push(value);
      collecting = true;
      result.set(value, []);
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
    assert.deepEqual(rules.get(agent.token), expected, agent.token);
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
  assert.deepEqual(rules.get('GPTBot'), ['Disallow: /api/']);
  assert.deepEqual(rules.get('Google-Extended'), ['Disallow: /'], 'a token override wins over its category');
  assert.deepEqual(rules.get('ChatGPT-User'), ['Disallow: /']);
  assert.deepEqual(rules.get('Bytespider'), ['Disallow: /']);
  assert.deepEqual(rules.get('OAI-SearchBot'), ['Disallow: /api/']);
});

test('invalid options throw when the handler is created', () => {
  const routes = defineRoutes({ public: ['/'] });
  assert.throws(() => robotsHandler({ routes, sitemap: '/sitemap.xml' }), TypeError);
  assert.throws(() => robotsHandler({ routes, sitemap: 'ftp://app.example/s.xml' }), TypeError);
  assert.throws(() => robotsHandler({ routes, aiCrawlers: { training: 'block' as 'deny' } }), TypeError);
  assert.throws(() => robotsHandler({ routes, aiCrawlers: { overrides: { 'Bad Agent': 'deny' } } }), TypeError);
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
