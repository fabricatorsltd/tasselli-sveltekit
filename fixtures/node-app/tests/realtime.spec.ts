import { createRequire } from 'node:module';
import { get } from 'node:https';
import { expect, test, type Page } from '@playwright/test';

// The realtime relay in a browser, with the pinned @microsoft/signalr and the Kit's client helper: the app runs
// through startNodeServer behind the TLS front, the hub is a stand-in (realtime-hub.mjs) the test reads through its
// control port.
const control = `http://127.0.0.1:${process.env.FIXTURE_HUB_CONTROL_PORT ?? 41744}`;
const signalrVersion = (createRequire(import.meta.url)('@microsoft/signalr/package.json') as { version: string }).version;

type Seen = { open: number; handshakes: Array<{ url: string; origin: string | null; cookie: boolean; authorization: string | null }> };
const seen = async (): Promise<Seen> => (await fetch(`${control}/seen`)).json() as Promise<Seen>;

// What the TLS front saw of each upgrade, read past the browser (its request context does not resolve app.example).
const frontUpgrades = () =>
  new Promise<Array<{ origin: string | null; contextCookie: boolean }>>((resolve, reject) => {
    get({ host: '127.0.0.1', port: Number(process.env.FIXTURE_FRONT_PORT ?? 41742), path: '/__front/upgrades', servername: 'app.example', headers: { host: 'app.example' }, rejectUnauthorized: false }, (answer) => {
      let body = '';
      answer.on('data', (chunk) => (body += chunk));
      answer.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });

// A write from a page of the app, as the browser sends it.
async function write(page: Page, path: string, body: unknown): Promise<number> {
  if (!page.url().startsWith('https://app.example/')) await page.goto('/robots.txt');
  return page.evaluate(
    async ({ path, body }) => {
      const state = (await (await fetch('/api/state')).json()) as { csrf: string };
      const answer = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-app-csrf': state.csrf, 'x-app-request-id': `e2e-realtime-${crypto.randomUUID()}` },
        body: JSON.stringify(body),
      });
      return answer.status;
    },
    { path, body },
  );
}

async function signIn(page: Page) {
  expect(await write(page, '/api/login/password', { login: 'ada@example.com', password: 'correct horse' })).toBe(200);
}

const events = (page: Page) => page.getByTestId('events');

test('the pinned client connects through the relay with no token in its URL, invokes, and receives a notice', async ({ page }) => {
  expect(signalrVersion).toBe('10.0.11');
  await signIn(page);
  const sockets: string[] = [];
  page.on('websocket', (socket) => sockets.push(socket.url()));
  const before = (await seen()).handshakes.length;
  await page.goto('/live');
  await expect(events(page)).toContainText('connected echo:hi');
  expect(sockets).toEqual(['wss://app.example/realtime/notices']);
  const handshake = (await seen()).handshakes.slice(before);
  expect(handshake).toEqual([{ url: '/hubs/notices', origin: 'https://app.example', cookie: true, authorization: null }]);
  expect((await fetch(`${control}/publish`, { method: 'POST' })).status).toBe(204);
  await expect(events(page)).toContainText('changed:fixture.changed');
});

test('a sign-out in another tab drops the connection; the helper stops after one verified prepare', async ({ page, context }) => {
  await signIn(page);
  await page.goto('/live');
  await expect(events(page)).toContainText('connected echo:hi');
  const other = await context.newPage();
  expect(await write(other, '/api/session/sign-out', {})).toBe(200);
  await expect(events(page)).toContainText('signed-out');
  const text = (await events(page).textContent()) ?? '';
  expect(text).toMatch(/reconnecting prepare-verify signed-out/);
  // No retry after the stop: nothing more is prepared and the hub holds no connection of this browser.
  await page.waitForTimeout(2_000);
  const later = (await events(page).textContent()) ?? '';
  expect(later.replace(/ closed$/, '')).toBe(text.replace(/ closed$/, ''));
  expect(later.split(' ').filter((item) => item.startsWith('prepare'))).toEqual(['prepare', 'prepare-verify']);
  expect((await seen()).open).toBe(0);
});

test('a page of another site cannot open the hub, whether or not the browser sends the Lax context cookie', async ({ page }) => {
  await signIn(page);
  const before = (await seen()).handshakes.length;
  // Served by the TLS front for another site, so both pages sit on the loopback address and only the site differs.
  await page.goto('https://evil.example/__cross-site');
  await expect(page).toHaveTitle('refused');
  expect((await seen()).handshakes.length, 'the gate refused before the hub').toBe(before);
  const upgrades = await frontUpgrades();
  const crossSite = upgrades.filter((upgrade) => upgrade.origin === 'https://evil.example').at(-1)!;
  expect(crossSite).toBeTruthy();
  // Informational (V7): the design does not rely on SameSite=Lax for a cross-site handshake; record what Chromium did.
  test.info().annotations.push({ type: 'V7 Chromium', description: `cross-site handshake carried the Lax context cookie: ${crossSite.contextCookie}` });
  console.log(`V7 Chromium: cross-site handshake carried the Lax context cookie: ${crossSite.contextCookie}`);
});
