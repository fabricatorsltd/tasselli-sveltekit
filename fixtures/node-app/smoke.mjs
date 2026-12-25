// Starts the adapter-node build and checks the Kit in a real server. Requests go through node:http because fetch
// cannot set the Host header the handle checks.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const stateDirectory = await mkdtemp(join(tmpdir(), 'fixture-node-app-'));
const valid = {
  FIXTURE_PUBLIC_ORIGIN: 'https://app.example',
  FIXTURE_BACKEND_ORIGIN: 'https://api.example',
  FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'),
  FIXTURE_STATE_DIRECTORY: join(stateDirectory, 'contexts'),
  FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'),
  FIXTURE_SINGLE_NODE: 'true',
  FIXTURE_PROVIDERS: 'apple,google',
};

function get(base, path, headers = {}, method = 'GET', body = undefined) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, base), { method, headers: { host: 'app.example', ...headers } }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body, json: () => JSON.parse(body) }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

// Port 0 lets the system pick a free port; the server prints the one it got.
async function withServer(env, run) {
  const server = spawn(process.execPath, ['build/index.js'], {
    env: { ...process.env, ...env, HOST: '127.0.0.1', PORT: '0', ORIGIN: 'https://app.example' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    const base = await new Promise((resolve, reject) => {
      let output = '';
      server.stdout.on('data', (chunk) => {
        output += chunk;
        const match = /Listening on (http:\/\/\S+)/.exec(output);
        if (match) resolve(match[1]);
      });
      server.once('exit', (code) => reject(new Error(`the server exited with ${code}: ${output}`)));
    });
    await run(base);
  } finally {
    server.kill();
    await once(server, 'exit');
  }
}

await withServer(valid, async (base) => {
  const page = await get(base, '/', { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de' });
  assert.equal(page.status, 200);
  assert.match(page.body, /<html lang="de" data-timezone="Europe\/Berlin" data-saturation="default"/);
  assert.match(page.body, /data-testid="released">01\.07\.2026, 14:00</, 'formatted in the request zone and locale');
  assert.match(page.headers['x-trace-id'] ?? '', /^[0-9a-f]{32}$/);
  assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow', 'every page is private');
  assert.equal(page.headers['cache-control'], 'private, no-store');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['content-language'], 'de');
  assert.match(page.body, /<meta name="robots" content="noindex, nofollow">/);

  // Accessibility: the preferences of the request are in the first HTML, before any script runs.
  const preferences = encodeURIComponent(JSON.stringify({ textScale: 150, underlineLinks: true, colorScheme: 'dark', contrast: 'standard' }));
  const styled = await get(base, '/', { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de; a11y=' + preferences });
  const first = styled.body;
  assert.match(first, /<html lang="de" data-timezone="Europe\/Berlin" data-saturation="default"/);
  assert.match(first, /data-underline-links="true"/);
  assert.match(first, /data-color-scheme="dark" data-contrast="standard" data-theme="dark"/);
  assert.match(first, /style="--text-scale: 1\.5; --font-sans: Fixture Sans, system-ui, sans-serif"/);
  assert.match(first, /<link rel="preload" href="\/fonts\/fixture\.woff2" as="font" type="font\/woff2"/);
  const colors = first.indexOf('<style id="kit-accessibility-colors">');
  assert.ok(colors > 0 && colors < first.indexOf('</head>'), 'the colors are in the head, in the first HTML');
  assert.match(first, /:root:root\{--surface:dark-standard\}/);
  assert.doesNotMatch(first, /data-timezone="Europe\/Berlin" >/);
  const broken = await get(base, '/', { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de; a11y=' + encodeURIComponent('{"textScale":130}') });
  assert.doesNotMatch(broken.body, /data-saturation|kit-accessibility-colors/, 'invalid preferences leave the markup out; the browser applies them');

  const health = await get(base, '/health', { cookie: 'tz=Mars/Olympus; PARAGLIDE_LOCALE=fr' });
  assert.equal(health.headers['x-robots-tag'], 'noindex, nofollow', 'JSON is covered too');
  assert.deepEqual(health.json().presentation, { locale: 'en', timeZone: 'UTC', origin: { locale: 'fallback', timeZone: 'fallback' } });

  const order = await get(base, '/api/orders/7', { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de; session=browser', authorization: 'Bearer browser' });
  assert.equal(order.status, 200);
  const sent = order.json();
  assert.equal(sent.bffSecret, true, 'the BFF secret reached the backend');
  assert.equal(sent.timeZone, 'Europe/Berlin');
  assert.equal(sent.locale, 'de');
  assert.match(sent.traceparent, new RegExp(`^00-${order.headers['x-trace-id']}-[0-9a-f]{16}-01$`), 'the request trace with a new span');
  assert.equal(sent.cookie, null, 'browser cookies never reach the backend');
  assert.equal(sent.authorization, null, 'browser authorization never reaches the backend');
  assert.equal(order.headers['set-cookie'], undefined, 'upstream cookies are not forwarded');
  assert.equal(order.headers['x-internal'], undefined);

  const rejected = await get(base, '/api/orders/abc');
  assert.equal(rejected.status, 404);
  assert.equal(rejected.json().code, 'Bff.RouteRejected');
  const missing = await get(base, '/api/orders/404');
  assert.equal(missing.status, 404);
  assert.deepEqual([missing.json().code, missing.json().traceId], ['Orders.NotFound', '0af7651916cd43dd8448eb211c80319c'], 'the backend trace id wins');

  const wrongHost = await get(base, '/', { host: 'evil.example' });
  assert.equal(wrongHost.status, 421);
  assert.equal(wrongHost.headers['x-robots-tag'], 'noindex, nofollow');

  const robots = await get(base, '/robots.txt');
  assert.equal(robots.body, 'User-agent: *\nDisallow: /api/\n', 'a private-only product disallows only the API');

  // createBff with the file store: the state, an anonymous ceremony and a password login against the fixture backend.
  const state = await get(base, '/api/state');
  assert.equal(state.status, 200, state.body);
  assert.equal(state.json().status, 'anonymous');
  assert.equal(state.headers['cache-control'], 'private, no-store');
  const contextCookie = (state.headers['set-cookie'] ?? []).find((line) => line.startsWith('__Host-app-context='));
  assert.match(contextCookie ?? '', /HttpOnly/i);
  assert.match(contextCookie, /SameSite=Lax/i, 'no cross-site request carries the context');
  let cookie = contextCookie.split(';')[0];
  const write = (path, body, csrf) =>
    get(base, path, { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf, 'x-app-request-id': `smoke-${path.replace(/\W/g, '')}-0001`.padEnd(24, 'x') }, 'POST', JSON.stringify(body));
  const refused = await write('/api/login/email-link', { login: 'ada@example.com' }, 'x'.repeat(43));
  assert.deepEqual([refused.status, refused.json().code], [403, 'Bff.CsrfRejected']);
  const link = await write('/api/login/email-link', { login: 'ada@example.com' }, state.json().csrf);
  assert.equal(link.status, 200, link.body);
  assert.equal(link.json().state.status, 'anonymous');
  const login = await write('/api/login/password', { login: 'ada@example.com', password: 'correct horse' }, link.json().state.csrf);
  assert.equal(login.status, 200, login.body);
  assert.deepEqual(login.json().value, { status: 'signedIn', userId: '0f8fad5b-d9cb-469f-a165-70867728950e' });
  assert.equal(login.json().state.status, 'authenticated');
  assert.notEqual(login.json().state.csrf, state.json().csrf, 'the sign-in rotated the token');
  assert.doesNotMatch(login.body + JSON.stringify(login.headers), /backend-csrf|binding-|__Host-tasselli/, 'backend cookies and tokens stay in the BFF');
  cookie = (login.headers['set-cookie'] ?? []).find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const signedIn = await get(base, '/api/state', { cookie });
  assert.equal(signedIn.json().status, 'authenticated');
  assert.equal(signedIn.json().identity.userId, '0f8fad5b-d9cb-469f-a165-70867728950e');
  // The email confirmation by code without JavaScript: the page's forms post to SvelteKit form actions, which run the
  // BFF operations with the token and request id the page rendered. The challenge id never reaches the page.
  const field = (html, name) => [...html.matchAll(new RegExp(`name="${name}" value="([^"]+)"`, 'g'))].map((match) => match[1]);
  const post = (action, fields, headers = {}) =>
    get(base, `/settings/email?/${action}`, { cookie, origin: 'https://app.example', accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded', ...headers }, 'POST', new URLSearchParams(fields).toString());
  const start = await get(base, '/settings/email', { cookie });
  assert.equal(start.status, 200, start.body);
  assert.equal(start.headers['cache-control'], 'private, no-store', 'the page with the token is never cached');
  assert.match(start.body, /<form[^>]*method="POST"[^>]*action="\?\/request"/);
  assert.doesNotMatch(start.body, /name="code"/);
  const [formCsrf] = field(start.body, 'csrf');
  const crossSite = await post('request', { csrf: formCsrf, requestId: field(start.body, 'requestId')[0] }, { origin: 'https://evil.example' });
  assert.equal(crossSite.status, 403, 'SvelteKit refuses a cross-site form post before the action');
  const asked = await post('request', { csrf: formCsrf, requestId: field(start.body, 'requestId')[0] });
  assert.equal(asked.status, 200, asked.body);
  assert.match(asked.body, /<input[^>]*name="code"[^>]*autocomplete="one-time-code"[^>]*inputmode="numeric"/);
  assert.match(asked.body, /Enter the 6-digit code from the email\./);
  assert.doesNotMatch(asked.body, /hhhhhhhh|was sent/, 'no challenge id and no claim that a mail went out');
  const codeStep = await get(base, '/settings/email', { cookie });
  assert.match(codeStep.body, /name="code"/, 'a reload shows the code step the BFF holds');
  const [codeId, requestId] = field(codeStep.body, 'requestId');
  const wrong = await post('code', { csrf: formCsrf, requestId: codeId, code: '111 111' });
  assert.match(wrong.body, /That code is not right\. Check it and try again\./);
  assert.match(wrong.body, /name="code"/, 'a wrong code keeps the code step');
  const retry = field((await get(base, '/settings/email', { cookie })).body, 'requestId')[0];
  const done = await post('code', { csrf: formCsrf, requestId: retry, code: '123-456' });
  assert.match(done.body, /Your email address is confirmed\./);
  const again = await post('code', { csrf: formCsrf, requestId: retry, code: '123-456' });
  assert.match(again.body, /Your email address is confirmed\./, 'a resubmitted form replays its first answer');
  const forged = await post('request', { csrf: 'x'.repeat(43), requestId });
  assert.doesNotMatch(forged.body, /name="code"/, 'a form without the page token sends nothing');

  // An emailed confirmation link: a scanner (no JavaScript) fetches the page twice. It gets the page, the link headers
  // and the no-script message, never a button or a token, and the backend is not called; the GET of the operation is
  // refused. The confirmation runs only on the POST, and the backend counts it as its first call.
  const linkToken = `${'s'.repeat(21)}g.${'t'.repeat(42)}w`;
  for (let visit = 0; visit < 2; visit++) {
    const landing = await get(base, '/confirm-email');
    assert.equal(landing.status, 200, landing.body);
    assert.equal(landing.headers['referrer-policy'], 'no-referrer');
    assert.equal(landing.headers['cache-control'], 'private, no-store');
    assert.match(landing.headers['x-robots-tag'] ?? '', /noindex/);
    assert.match(landing.body, /<meta name="referrer" content="no-referrer"/);
    assert.match(landing.body, /<noscript><p[^>]*>This page needs JavaScript to confirm your address\./);
    assert.doesNotMatch(landing.body, /<button/);
  }
  const operationGet = await get(base, `/api/email-confirmation/complete?token=${linkToken}`);
  assert.equal(operationGet.status, 405);
  const anonymousState = await get(base, '/api/state');
  const linkCookie = (anonymousState.headers['set-cookie'] ?? []).find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const confirm = (body, id) =>
    get(base, '/api/email-confirmation/complete', { cookie: linkCookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': anonymousState.json().csrf, 'x-app-request-id': id }, 'POST', JSON.stringify(body));
  const malformed = await confirm({ token: 'not-a-link-token' }, 'smoke-confirm-malformed-01');
  assert.deepEqual([malformed.status, malformed.json().code], [400, 'Authentication.InvalidProof'], 'a malformed token reads like a refused one');
  const confirmed = await confirm({ token: linkToken }, 'smoke-confirm-0000000001');
  assert.equal(confirmed.status, 200, confirmed.body);
  assert.deepEqual(confirmed.json().value, { calls: 1 }, 'the page GETs and the refused requests never reached the backend');
  const replayed = await confirm({ token: linkToken }, 'smoke-confirm-0000000001');
  assert.deepEqual(replayed.json().value, { calls: 1 }, 'a lost answer retried with its request id is replayed, not sent again');

  // Apple's form_post: a cross-site POST that carries only the flow cookie (SameSite=None), never the Lax context
  // cookie. SvelteKit admits it from Apple's origin (csrf.trustedOrigins) and refuses any other origin before the Kit.
  const oidcState = await get(base, '/api/state');
  const oidcCookie = (oidcState.headers['set-cookie'] ?? []).find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const begin = await get(base, '/api/oidc/apple/begin', { cookie: oidcCookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': oidcState.json().csrf, 'x-app-request-id': 'smoke-oidc-apple-begin-01' }, 'POST', '{}');
  assert.equal(begin.status, 200, begin.body);
  assert.deepEqual(begin.json().value, { navigate: '/api/oidc/navigate' });
  const flowLine = (begin.headers['set-cookie'] ?? []).find((line) => line.startsWith('__Host-app-context-oidc='));
  assert.ok(flowLine, 'the begin sets the flow cookie');
  const attributes = flowLine.split(';').slice(1).map((part) => part.trim().toLowerCase());
  assert.deepEqual(attributes.sort(), ['httponly', 'max-age=300', 'path=/', 'samesite=none', 'secure']);
  const flowCookie = flowLine.split(';')[0];
  const navigate = await get(base, '/api/oidc/navigate', { cookie: oidcCookie });
  assert.equal(navigate.status, 303);
  assert.match(navigate.headers.location, /^https:\/\/appleid\.apple\.com\/auth\/authorize\?/);
  const formPost = (origin, cookie = flowCookie) =>
    get(base, '/auth/oidc/callback/apple', { cookie, ...(origin ? { origin } : {}), 'content-type': 'application/x-www-form-urlencoded' }, 'POST', 'code=c1&state=s1');
  for (const origin of ['https://evil.example', 'null', undefined]) {
    const forged = await formPost(origin);
    assert.equal(forged.status, 403, `SvelteKit refuses a form post from ${origin}`);
    assert.match(forged.body, /Cross-site POST form submissions are forbidden/);
  }
  const unknown = await formPost('https://appleid.apple.com', '');
  assert.deepEqual([unknown.status, unknown.headers.location], [303, '/sign-in/oidc'], 'without the flow cookie the callback only redirects');
  assert.equal(unknown.headers['set-cookie'], undefined, 'and creates nothing');
  const posted = await formPost('https://appleid.apple.com');
  assert.deepEqual([posted.status, posted.headers.location], [303, '/sign-in/oidc']);
  assert.ok((posted.headers['set-cookie'] ?? []).some((line) => line.startsWith('__Host-app-context-oidc=;')), 'the finished flow drops its cookie');
  const finished = await get(base, '/api/state', { cookie: oidcCookie });
  assert.equal(finished.json().flowError, undefined, finished.body);
  assert.deepEqual(finished.json().oidc, { provider: 'apple', purpose: 'login', outcome: 'completed' });

  // A return address of its own: SvelteKit decodes the route parameter, and the Kit reads the address as it was asked for.
  const ownBegin = await get(base, '/api/oidc/google/begin', { cookie: oidcCookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': finished.json().csrf, 'x-app-request-id': 'smoke-oidc-google-begin-01' }, 'POST', '{}');
  assert.equal(ownBegin.status, 200, ownBegin.body);
  const ownAddress = `/auth/external/return/${'0a'.repeat(32)}`;
  const answered = async (path) => {
    const back = await get(base, `${path}?code=c2&state=s2`, { cookie: oidcCookie });
    assert.deepEqual([back.status, back.headers.location], [303, '/sign-in/oidc'], path);
    const { oidc, flowError } = (await get(base, '/api/state', { cookie: oidcCookie })).json();
    return { oidc, flowError };
  };
  assert.deepEqual(await answered(ownAddress.replace(/a$/, '%61')), { oidc: undefined, flowError: undefined }, 'an encoded address is not forwarded');
  assert.deepEqual(await answered(ownAddress), { oidc: { provider: 'google', purpose: 'login', outcome: 'completed' }, flowError: undefined });

  const files = await readdir(valid.FIXTURE_STATE_DIRECTORY);
  assert.ok(files.includes('store.lock'), 'the file store holds its directory');
});

// Writes from another origin, against the built app: what SvelteKit refuses by itself, and what crossOriginWrites adds.
const callback = '/auth/oidc/callback/apple';
const apple = 'https://appleid.apple.com';
const [byKit, passes] = [[403, 'Bff.CsrfRejected'], [200, undefined]];
const bySvelteKit = [403, 'SvelteKit'];
const forms = ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=b', 'text/plain', undefined];
for (const [listed, trustedForm, foreignJson] of [[undefined, passes, passes], [callback, byKit, byKit]]) {
  await withServer({ ...valid, ...(listed === undefined ? {} : { FIXTURE_CROSS_ORIGIN_WRITES: listed }) }, async (base) => {
    const send = async (path, method, origin, type) => {
      const body = type === 'application/json' ? '{}' : '';
      const answer = await get(base, path, { 'content-length': body.length, ...(origin ? { origin } : {}), ...(type ? { 'content-type': type } : {}) }, method, body);
      return [answer.status, answer.body.startsWith('{') ? (answer.json().code ?? (answer.json().message?.startsWith('Cross-site') ? 'SvelteKit' : undefined)) : answer.body.startsWith('Cross-site') ? 'SvelteKit' : answer.headers.location];
    };
    const expect = async (request, expected) => assert.deepEqual(await send(...request), expected, `${listed ?? 'without the option'}: ${request.join(' ')}`);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const type of forms) {
        for (const origin of ['https://evil.example', 'null', undefined]) await expect(['/api/product-write', method, origin, type], bySvelteKit);
        await expect(['/api/product-write', method, apple, type], trustedForm);
        await expect(['/api/product-write', method, 'https://app.example', type], passes);
      }
      for (const origin of ['https://evil.example', 'null', apple]) await expect(['/api/product-write', method, origin, 'application/json'], foreignJson);
      for (const origin of [undefined, 'https://app.example']) await expect(['/api/product-write', method, origin, 'application/json'], passes);
    }
    for (const origin of ['https://evil.example', apple, undefined]) await expect(['/_app/remote/abc/write', 'POST', origin, 'application/json'], bySvelteKit);
    await expect(['/api/login/password', 'POST', 'https://evil.example', 'application/json'], byKit);
    await expect([callback, 'POST', apple, forms[0]], [303, '/sign-in/oidc']);
    await expect([callback, 'POST', 'https://evil.example', forms[0]], bySvelteKit);
    await expect(['/api/product-write', 'GET', 'https://evil.example'], passes);
  });
}

await withServer({ ...valid, FIXTURE_BFF_SECRET: 'short' }, async (base) => {
  const api = await get(base, '/api/orders/7');
  assert.equal(api.status, 503);
  assert.equal(api.headers['x-robots-tag'], 'noindex, nofollow', 'the 503 answer is private');
  const body = api.json();
  assert.equal(body.code, 'Bff.InvalidConfiguration');
  assert.doesNotMatch(JSON.stringify(body), /short|FIXTURE_/, 'no configuration detail reaches the client');
  const page = await get(base, '/');
  assert.equal(page.status, 503);
  assert.match(page.body, /<code>[0-9a-f]{32}<\/code>/, 'the error page shows the trace id');
});

await rm(stateDirectory, { recursive: true, force: true });
console.log('node fixture: smoke checks passed');
