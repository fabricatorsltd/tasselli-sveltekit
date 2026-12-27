// What the next request gets after one that ended before all of its work did. Workers drop the rest of such a request, and
// its `finally` blocks with it: a page whose layout load redirects or throws while another load is at work. On the
// adapter-cloudflare build in workerd (Miniflare), every request in one isolate, with a stand-in backend in this file.
// Local only; nothing is deployed.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tasselliAuthenticationState, tasselliErrorResponse, tasselliGrantCookies, tasselliLoginSignedIn, tasselliSessionContext, tasselliSessionGrant, tasselliSessionInfo, tasselliSessionResponse, tasselliSuccessResponse, tasselliTestUserId } from '@tasselli/sveltekit-bff/testing';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const workerDirectory = join(import.meta.dirname, '.svelte-kit', 'cloudflare', 'worker');
const wrangler = JSON.parse(await readFile(join(workerDirectory, 'wrangler.json'), 'utf8'));
const files = (await readdir(workerDirectory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
const modules = [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({ type: 'ESModule', path: join(workerDirectory, file) }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The path the backend never answers, or once `answered` settles, when it did what was asked before; and what waits until a
// request for it came.
let silent;
let answered;
let asked = Promise.withResolvers();
const silence = (path, until) => {
  silent = path;
  answered = until;
  asked = Promise.withResolvers();
};

// The sessions as Tasselli keeps them, on a clock a check moves on: a renewal spends its refresh token, its answer is given
// again to the same request id for 30 seconds, and a spent token that comes back later ends the session.
const retryWindowMs = 30_000;
let ahead = 0;
const now = () => Date.now() + ahead;
const tokens = new Map();
let renewals = 0;
const tokenOf = (request, name) => tokens.get(new RegExp(`__Host-tasselli-${name}=([^;]+)`).exec(request.headers.get('cookie') ?? '')?.[1]);
// An access credential about to lapse, so the next page refreshes the session first.
const grant = (session = { ended: false }) => {
  const cookies = tasselliGrantCookies({ accessMaxAge: 20 });
  const [access, refresh] = cookies.map((line) => /=([^;]+)/.exec(line)[1]);
  tokens.set(access, { session, until: now() + 20_000 });
  tokens.set(refresh, { session });
  return cookies;
};
const refused = () => tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
const renewed = async (request) => {
  renewals++;
  const token = tokenOf(request, 'refresh');
  const { requestId } = await request.json();
  if (!token || token.session.ended) return refused();
  if (token.spent && now() >= token.spent.until) token.session.ended = true;
  if (token.spent && (token.session.ended || token.spent.requestId !== requestId)) return refused();
  token.spent ??= { requestId, until: now() + retryWindowMs, cookies: grant(token.session) };
  return tasselliSessionResponse(tasselliSessionGrant(), { cookies: token.spent.cookies });
};

const answerOf = async (request) => {
  const { pathname } = new URL(request.url);
  if (pathname === '/auth/session/browser/context') return tasselliSessionResponse(tasselliSessionContext(), { cookies: grant().slice(2) });
  if (pathname === '/auth/identity/login/browser/password') return tasselliSuccessResponse(tasselliLoginSignedIn(), { headers: grant().map((line) => ['set-cookie', line]) });
  if (pathname === '/auth/session/browser/refresh') return renewed(request);
  if (pathname === '/auth/session/browser/elevate') return tasselliSessionResponse({ session: tasselliSessionInfo({ elevatedUntil: new Date(now() + 300_000).toISOString(), elevatedAssurance: 3 }) });
  if (pathname === '/notifications/scopes') return tasselliSuccessResponse([]);
  if (pathname === '/auth/identity/state') {
    if (silent !== undefined) {
      // Down for the state, once the refresh of the page's load is under way.
      await asked.promise;
      return tasselliErrorResponse('Backend.Down', { status: 503 });
    }
    const token = tokenOf(request, 'access');
    return token && !token.session.ended && token.until > now() ? tasselliSuccessResponse(tasselliAuthenticationState()) : refused();
  }
  if (pathname === '/documents') return tasselliSuccessResponse({ size: (await request.arrayBuffer()).byteLength });
  return new Response(null, { status: 404 });
};
const backend = async (request) => {
  if (new URL(request.url).pathname !== silent) return answerOf(request);
  const until = answered;
  const answer = until ? await answerOf(request) : new Promise(() => {});
  asked.resolve();
  await until;
  return answer;
};

const isolate = (bindings) =>
  new Miniflare(
    convertV4MiniflareOptions({
      modules,
      modulesRoot: workerDirectory,
      compatibilityDate: wrangler.compatibility_date,
      compatibilityFlags: wrangler.compatibility_flags,
      bindings: { ...wrangler.vars, FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'), FIXTURE_BACKEND_BINDING: 'BACKEND', FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'), ...bindings },
      serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }), BACKEND: backend },
    }),
  );
let miniflare;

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

// A browser that uploads: `start` leaves the body open until `finish`. Without a length the largest file counts, which is
// nearly all of what one person gets. `query` is the one of the fixture's route.
async function uploader() {
  const { cookie } = await signedInBrowser();
  const { csrf } = JSON.parse((await request('/api/rt/state', { headers: { cookie } })).text);
  const headers = { cookie, origin: 'https://app.example', 'content-type': 'image/png', 'x-app-csrf': csrf, 'idempotency-key': 'workers-dropped-upload-0001' };
  const start = (query) => {
    let controller;
    const body = new ReadableStream({ start: (given) => void (controller = given) });
    const answer = request(`/api/rt/documents?${query}`, { method: 'POST', headers, body, duplex: 'half' });
    controller.enqueue(new Uint8Array(10));
    return { answer, finish: () => controller.close() };
  };
  const send = (query) => {
    const { answer, finish } = start(query);
    finish();
    return answer;
  };
  return { cookie, start, send };
}

// The page of a signed-in browser after 40 seconds, longer than the backend gives the answer of a renewal again, when the
// request that sent the renewal ended before its answer came.
async function pageAfterDroppedRenewal(drop) {
  const browser = await signedInBrowser();
  const before = renewals;
  const answer = Promise.withResolvers();
  silence('/auth/session/browser/refresh', answer.promise);
  await drop(browser);
  assert.equal(renewals, before + 1);
  // The request has ended, unless the Kit keeps it alive; then the renewal gets the time to be stored.
  await sleep(300);
  answer.resolve();
  await sleep(300);
  silence();
  ahead = 40_000;
  return request('/account', { headers: { cookie: browser.cookie } });
}
const droppedPage = async ({ cookie }) => assert.equal((await request('/account', { headers: { cookie } })).status, 503);
const droppedPost = async (browser) => assert.equal((await hold(browser, 'renew&hold=20000&answer=1000')).status, 202);
const signedIn = (page) => {
  assert.deepEqual([page.status, page.headers.get('location')], [200, null], page.text);
  assert.ok(page.text.includes(`data-testid="user">${tasselliTestUserId}<`), page.text);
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

  'without waitUntil, a renewal goes with the page that sent it, and the person signs in again later': async () => {
    const page = await pageAfterDroppedRenewal(droppedPage);
    assert.deepEqual([page.status, page.headers.get('location')], [303, '/sign-in'], page.text);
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

  'an upload dropped while it is read, waits for the lock or is sent keeps its place until its end, and no longer': async () => {
    const phases = {
      read: [30_000, 41_000, async (browser) => browser.start('answer=1000').answer],
      wait: [105_000, 121_000, async (browser) => {
        const { answer, finish } = browser.start('answer=900');
        await sleep(200);
        const holder = hold(browser, 'hold=20000&answer=1200');
        await sleep(200);
        finish();
        assert.equal((await holder).status, 202);
        return answer;
      }],
      // The refresh before the send has the time limit of the transport, 30 seconds, and 10 more.
      send: [35_000, 41_000, async (browser) => {
        silence('/documents');
        const answer = browser.send('answer=1500');
        // Without the call this ends too, and the checks below fail instead of a wait without an end.
        await Promise.race([asked.promise, answer]);
        const dropped = await answer;
        silence();
        return dropped;
      }],
    };
    for (const [phase, [before, after, drop]] of Object.entries(phases)) {
      const other = await uploader();
      const dropped = await drop(await uploader());
      assert.equal(dropped.status, 202, `${phase}: ${dropped.text}`);
      // Another browser of the same person: the dropped file has the half that one person gets.
      const refused = await other.send(`later=${before}`);
      assert.deepEqual([refused.status, JSON.parse(refused.text).code], [429, 'Bff.RateLimited'], phase);
      const free = await other.send(`later=${after}`);
      assert.equal(free.status, 200, `${phase}: ${free.text}`);
    }
  },

  'an upload dropped while its proof opens a window holds neither the lock nor memory, and the proof stays spent': async () => {
    const [browser, other] = [await uploader(), await uploader()];
    silence('/auth/session/browser/elevate');
    const answer = browser.send('stepUp&proof=proof-1&answer=1500');
    await Promise.race([asked.promise, answer]);
    const beside = await other.send('');
    assert.equal(beside.status, 200, beside.text);
    assert.equal((await answer).status, 202);
    silence();
    const again = await browser.send('stepUp');
    assert.deepEqual([again.status, JSON.parse(again.text).code], [409, 'Bff.StepUpRequired']);
    const verified = await browser.send('stepUp&proof=proof-2');
    assert.equal(verified.status, 200, verified.text);
  },

  'a socket whose request ended during the handshake keeps its place for the longest life of a connection, and no longer': async () => {
    const { cookie } = await signedInBrowser();
    const connect = (query) => request(`/api/rt/connect?${query}`, { headers: { cookie } });
    silence('/hubs/notices');
    const dropped = await Promise.all(Array.from({ length: 6 }, () => connect('answer=500')));
    assert.deepEqual(dropped.map(({ status }) => status), Array(6).fill(202), dropped[0].text);
    await asked.promise;
    silence();
    const refused = await connect('later=960000');
    assert.deepEqual([refused.status, JSON.parse(refused.text).code], [429, 'Bff.RateLimited']);
    // Past the caps: the session, which has lapsed by then, is what refuses it.
    const free = await connect('later=981000');
    assert.deepEqual([free.status, JSON.parse(free.text).code], [401, 'Bff.RefreshRequired']);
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

// The same Worker with `waitUntil` given to the Kit.
const keptChecks = {
  'with waitUntil, the person is still signed in long after a page that ended during its renewal': async () => {
    signedIn(await pageAfterDroppedRenewal(droppedPage));
  },

  'with waitUntil, so is one whose request held the lock for more than the renewal, and the lock passes on': async () => {
    signedIn(await pageAfterDroppedRenewal(droppedPost));
  },

  'with waitUntil, the end of a session refused to a page that ended is stored with what the hooks of the app left': async () => {
    const { cookie } = await signedInBrowser();
    for (const { session } of tokens.values()) session.ended = true;
    const answer = Promise.withResolvers();
    silence('/auth/session/browser/refresh', answer.promise);
    await droppedPage({ cookie });
    await sleep(300);
    answer.resolve();
    await sleep(300);
    const signIn = await request('/sign-in', { headers: { cookie } });
    assert.match(signIn.text, /data-ended="true"/);
  },

  'with waitUntil, the next page waits for a renewal still under way and uses it': async () => {
    const { cookie } = await signedInBrowser();
    silence('/auth/session/browser/refresh', sleep(1_000));
    await droppedPage({ cookie });
    const sent = renewals;
    silence();
    signedIn(await request('/account', { headers: { cookie } }));
    assert.equal(renewals, sent);
  },
};

let failed = 0;
for (const [bindings, table] of [[{}, checks], [{ FIXTURE_WAIT_UNTIL: 'true' }, keptChecks]]) {
  miniflare = isolate(bindings);
  try {
    for (const [name, check] of Object.entries(table)) {
      silence();
      ahead = 0;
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
}
process.exitCode = failed ? 1 : 0;
