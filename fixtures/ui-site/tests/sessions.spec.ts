import { expect, test, type Page } from '@playwright/test';
import { authenticated, bff, refusal } from './ceremonies.js';

// The sessions of the shipped SecurityPanel against the real presentation client: the list the BFF reads from
// Tasselli 0.30, a sign-out of another session behind a confirmation and a step-up, this device's own sign-out, and a
// host without the list.

const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  profile: 'browser',
  clientId: 'browser',
  createdAt: '2026-11-20T08:00:00Z',
  lastRefreshedAt: '2026-11-30T18:30:00Z',
  absoluteExpiresAt: '2026-12-20T08:00:00Z',
  refreshExpiresAt: '2026-12-14T18:30:00Z',
  persistent: true,
  current: false,
  impersonation: false,
  loginInformation: null,
  ...extra,
});
const mine = entry('8f0c1e2a-0000-4000-8000-000000000001', { current: true, loginInformation: { userAgent: '<img src=x onerror="document.title=\'hit\'">', deviceName: null, clientVersion: null } });
const phone = entry('3d2c1b0a-9f8e-4d7c-8b6a-5f4e3d2c1b0a', { profile: 'native', loginInformation: { userAgent: 'W'.repeat(512), deviceName: 'Work phone', clientVersion: '2.1' } });
const support = entry('5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c', { impersonation: true });

async function open(page: Page, sessions: () => { status?: number; body?: unknown }, extra: Parameters<typeof bff>[1] = {}) {
  const seen = await bff(page, {
    'GET /state': { body: authenticated() },
    'GET /factors': { body: { state: null, value: [] } },
    'GET /sessions': sessions,
    ...extra,
  });
  await page.goto(`/ceremonies.html?scene=sessions`);
  return seen;
}

test('lists the sessions with this device marked, a support session flagged and client text kept as text', async ({ page }) => {
  await open(page, () => ({ body: { state: null, value: { sessions: [mine, phone, support] } } }));
  const region = page.getByRole('region', { name: 'Sessions' });
  const rows = region.getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('This device');
  await expect(rows.nth(0).getByText('<img src=x onerror="document.title=\'hit\'">')).toBeVisible();
  await expect(region.locator('img')).toHaveCount(0);
  expect(await page.title()).not.toBe('hit');
  await expect(rows.nth(1).getByText('Work phone', { exact: true })).toBeVisible();
  await expect(rows.nth(2)).toContainText('Support access');
  await expect(rows.nth(0).getByRole('button', { name: 'Sign out on this device' })).toBeVisible();
  await expect(rows.nth(1).getByRole('button', { name: /^Sign out \u2068Work phone\u2069, signed in / })).toBeVisible();
  await expect(region.getByRole('button', { name: 'Sign out other sessions' })).toBeVisible();
});

test('a long client text stays inside a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page, () => ({ body: { state: null, value: { sessions: [mine, entry(phone.id, { loginInformation: { userAgent: 'W'.repeat(512), deviceName: 'D'.repeat(100), clientVersion: null } })] } } }));
  await expect(page.getByRole('region', { name: 'Sessions' }).getByRole('listitem')).toHaveCount(2);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('signs out another session after a confirmation and a step-up, and reads the list again', async ({ page }) => {
  let listed = [mine, phone];
  let revokes = 0;
  const seen = await open(page, () => ({ body: { state: null, value: { sessions: listed } } }), {
    'POST /session/revoke': () => {
      if (++revokes === 1) return refusal('Bff.StepUpRequired');
      listed = [mine];
      return { body: { state: authenticated() } };
    },
    'POST /reauthentication/password': { body: { state: null } },
  });
  const region = page.getByRole('region', { name: 'Sessions' });
  await region.getByRole('button', { name: /^Sign out \u2068Work phone\u2069/ }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Sign out \u2068Work phone\u2069?' });
  await confirm.getByRole('button', { name: 'Sign out' }).click();
  const verify = page.getByRole('dialog', { name: 'Verify your identity' });
  await verify.getByLabel('Password').fill('right');
  await verify.getByLabel('Password').press('Enter');
  await expect(page.getByText('The session was signed out.')).toBeVisible();
  await expect(region.getByRole('listitem')).toHaveCount(1);
  expect(seen.filter((call) => call.path === '/session/revoke').map((call) => call.body)).toEqual([{ sessionId: phone.id }, { sessionId: phone.id }]);
});

test('signs out this device from its own row without a step-up', async ({ page }) => {
  const seen = await open(page, () => ({ body: { state: null, value: { sessions: [mine, phone] } } }), {
    'POST /session/revoke': { body: { state: { status: 'anonymous', csrf: 'csrf-2' } } },
  });
  await page.getByRole('button', { name: 'Sign out on this device' }).click();
  await page.getByRole('alertdialog', { name: 'Sign out on this device?' }).getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByTestId('result')).toHaveText('signed-out');
  expect(seen.filter((call) => call.method === 'POST').map((call) => [call.path, call.body])).toEqual([['/session/revoke', { sessionId: mine.id }]]);
});

test('a host without the list leaves only the two sign-out buttons, with no failure', async ({ page }) => {
  await open(page, () => ({ status: 404, body: { code: 'Backend.RequestFailed', source: 'backend', status: 404 } }));
  const region = page.getByRole('region', { name: 'Sessions' });
  await expect(region.getByRole('button', { name: 'Sign out everywhere' })).toBeVisible();
  await expect(region.getByText('Loading your sessions')).toBeHidden();
  await expect(region.getByRole('listitem')).toHaveCount(0);
  await expect(region.getByText('Your sessions could not be loaded.')).toHaveCount(0);
});
