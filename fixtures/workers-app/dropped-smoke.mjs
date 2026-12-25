// What the next request gets after one that ended before all of its work did. Workers drop the rest of such a request, and
// its `finally` blocks with it: a page whose layout load redirects or throws while another load is at work. On the
// adapter-cloudflare build in workerd (Miniflare), every request in one isolate, with a stand-in backend in this file.
// Local only; nothing is deployed.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tasselliAuthenticationState, tasselliErrorResponse, tasselliGrantCookies, tasselliLoginSignedIn, tasselliSessionContext, tasselliSessionGrant, tasselliSessionResponse, tasselliSuccessResponse, tasselliTestUserId } from '@tasselli/sveltekit-bff/testing';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const workerDirectory = join(import.meta.dirname, '.svelte-kit', 'cloudflare', 'worker');
const wrangler = JSON.parse(await readFile(join(workerDirectory, 'wrangler.json'), 'utf8'));
const files = (await readdir(workerDirectory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
const modules = [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({ type: 'ESModule', path: join(workerDirectory, file) }));

// The path the backend never answers, and what waits until a request for it came.
let silent;
let asked = Promise.withResolvers();
const silence = (path) => {
  silent = path;
  asked = Promise.withResolvers();
};
// An access credential about to lapse, so the next page refreshes the session first.
const grant = () => tasselliGrantCookies({ accessMaxAge: 20 });
const backend = async (request) => {
  const { pathname } = new URL(request.url);
  if (pathname === silent) {
    asked.resolve();
    return new Promise(() => {});
  }
  if (pathname === '/auth/session/browser/context') return tasselliSessionResponse(tasselliSessionContext(), { cookies: grant().slice(2) });
  if (pathname === '/auth/identity/login/browser/password') return tasselliSuccessResponse(tasselliLoginSignedIn(), { headers: grant().map((line) => ['set-cookie', line]) });
  if (pathname === '/auth/session/browser/refresh') return tasselliSessionResponse(tasselliSessionGrant(), { cookies: grant() });
  if (pathname === '/notifications/scopes') return tasselliSuccessResponse([]);
  if (pathname === '/auth/identity/state') {
    if (silent === undefined) return tasselliSuccessResponse(tasselliAuthenticationState());
    // Down for the state, once the refresh of the page's load is under way.
    await asked.promise;
    return tasselliErrorResponse('Backend.Down', { status: 503 });
  }
  return new Response(null, { status: 404 });
};

const miniflare = new Miniflare(
  convertV4MiniflareOptions({
    modules,
    modulesRoot: workerDirectory,
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags,
    bindings: { ...wrangler.vars, FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'), FIXTURE_BACKEND_BINDING: 'BACKEND', FIXTURE_STATE_KEY: 'k'.repeat(43) },
    serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }), BACKEND: backend },
  }),
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deadlineMs = 5_000;

// The answer with its body, or a failure once the deadline has passed.
async function request(path, init = {}) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${init.method ?? 'GET'} ${path}: no answer within ${deadlineMs} ms`)), deadlineMs)));
  try {
    return await Promise.race([
      miniflare.dispatchFetch(`https://app.example${path}`, { redirect: 'manual', ...init }).then(async (response) => ({ status: response.status, headers: response.headers, text: await response.text() })),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const cookieOf = (answer) => answer.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];

// A browser that holds the cookie of a context nothing was stored for.
async function newBrowser() {
  const state = await request('/api/rt/state');
  return { cookie: cookieOf(state), csrf: JSON.parse(state.text).csrf };
}

async function signedInBrowser() {
  const { cookie, csrf } = await newBrowser();
  const login = await request('/api/rt/login/password', {
    method: 'POST',
    headers: { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf, 'x-app-request-id': 'workers-dropped-login-0001' },
    body: JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }),
  });
  assert.equal(login.status, 200, login.text);
  return { cookie: cookieOf(login) };
}

const hold = async ({ cookie }, query) => {
  const answer = await request(`/api/rt/hold?${query}`, { method: 'POST', headers: { cookie, origin: 'https://app.example' } });
  return { status: answer.status, ...(answer.text && JSON.parse(answer.text)) };
};

const checks = {
  'the sign-in page answers after a layout load sent the browser there while the page load was at work': async () => {
    const { cookie } = await newBrowser();
    silence('/auth/session/browser/context');
    const page = await request('/account', { headers: { cookie } });
    assert.deepEqual([page.status, page.headers.get('location')], [303, '/sign-in']);
    const signIn = await request('/sign-in', { headers: { cookie } });
    assert.equal(signIn.status, 200, signIn.text);
    assert.match(signIn.text, /data-csrf="[\w-]{43}"/);
  },

  'the next page answers, still signed in, after a layout load threw a 503 while the page load was refreshing the session': async () => {
    const { cookie } = await signedInBrowser();
    silence('/auth/session/browser/refresh');
    const page = await request('/account', { headers: { cookie } });
    assert.equal(page.status, 503, page.text);
    await asked.promise;
    silence();
    const next = await request('/account', { headers: { cookie } });
    assert.equal(next.status, 200, next.text);
    assert.ok(next.text.includes(`data-testid="user">${tasselliTestUserId}<`), next.text);
  },

  'a call that is waiting gets the lock when the request of its holder ends': async () => {
    const browser = await newBrowser();
    const [holder, waiting] = await Promise.all([hold(browser, 'hold=20000&answer=500'), sleep(100).then(() => hold(browser, 'hold=0'))]);
    assert.deepEqual([holder.status, waiting.status], [202, 200]);
  },

  'a call behind one dropped while it waited still waits for the holder in front of both': async () => {
    const browser = await newBrowser();
    const calls = [hold(browser, 'hold=1500')];
    const dropped = [];
    for (let turn = 1; turn <= 2; turn++) {
      await sleep(100);
      dropped.push(await hold(browser, 'hold=1500&answer=100'));
      calls.push(hold(browser, 'hold=100'));
    }
    const answers = await Promise.all(calls);
    assert.deepEqual([...dropped, ...answers].map(({ status }) => status), [202, 202, 200, 200, 200]);
    for (const [index, { from }] of answers.entries()) {
      if (index) assert.ok(from >= answers[index - 1].to, `two calls hold the lock at once: ${JSON.stringify(answers)}`);
    }
  },

  'the time limit starts again with the call that gets the lock of a dropped one': async () => {
    const browser = await newBrowser();
    const dropped = hold(browser, 'hold=20000&answer=400');
    await sleep(100);
    const next = hold(browser, 'hold=2000&later=100000');
    assert.equal((await dropped).status, 202);
    await sleep(100);
    // 190 seconds after the first call took the lock, and 90 after the second one got it.
    const behind = await hold(browser, 'hold=0&later=190000');
    assert.deepEqual([(await next).status, behind.status], [200, 200], JSON.stringify(behind));
  },

  'a browser that comes back after the time limit gets the lock of its dropped call': async () => {
    const browser = await newBrowser();
    assert.equal((await hold(browser, 'hold=20000&answer=100')).status, 202);
    const back = await hold(browser, 'hold=0&later=200000');
    assert.equal(back.status, 200, JSON.stringify(back));
  },

  'the sitemap is served after a request that was calculating it ended first': async () => {
    assert.equal((await request('/sitemap.xml?leave=0')).status, 202);
    for (let visit = 0; visit < 2; visit++) {
      const sitemap = await request('/sitemap.xml');
      assert.equal(sitemap.status, 200, sitemap.text);
      assert.match(sitemap.text, /<loc>https:\/\/app\.example\/about<\/loc>/);
    }
  },

  'requests that wait for the sitemap get one when the request that was calculating it ends': async () => {
    const leaving = request('/sitemap.xml?second&leave=500');
    await sleep(100);
    const waiting = await Promise.all([1, 2, 3].map(() => request('/sitemap.xml?second')));
    assert.deepEqual([(await leaving).status, ...waiting.map(({ status }) => status)], [202, 200, 200, 200]);
  },
};

let failed = 0;
try {
  for (const [name, check] of Object.entries(checks)) {
    silence();
    try {
      await check();
      console.log(`workers fixture: ${name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${name}\n${error.message}\n`);
    }
  }
} finally {
  await miniflare.dispose();
}
process.exitCode = failed ? 1 : 0;
