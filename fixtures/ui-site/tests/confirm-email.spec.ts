import { expect, test } from '@playwright/test';
import { anonymous, bff } from './ceremonies.js';

const token = `${'s'.repeat(22)}.${'t'.repeat(43)}`;

test('an emailed link confirms only on the button, with the token out of the address, the CSRF token and a request id', async ({ page }) => {
  const seen = await bff(page, {
    'GET /state': { body: anonymous() },
    'POST /email-confirmation/complete': { body: { state: anonymous() } },
  });
  const sent: Array<Record<string, string>> = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/email-confirmation/complete') sent.push(request.headers());
  });
  await page.goto(`/ceremonies.html?scene=confirm-email#token=${token}`);
  const confirm = page.getByRole('button', { name: 'Confirm email address' });
  await expect(confirm).toHaveAttribute('aria-disabled', 'false');
  // Opening the link (what a mail scanner does) sent nothing and left no token in the address.
  expect(seen.filter((call) => call.path !== '/state')).toEqual([]);
  expect(page.url()).not.toContain(token);
  expect(await page.evaluate(() => location.hash)).toBe('');

  await confirm.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('result')).toHaveText('confirmed');
  await expect(page.locator('.kit-feedback__status')).toHaveText('Your email address is confirmed.');
  await expect(page.getByRole('heading', { name: 'Confirm your email address' })).toBeFocused();
  expect(seen.filter((call) => call.path === '/email-confirmation/complete').map((call) => call.body)).toEqual([{ token }]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!['x-app-csrf']).toBe('csrf-1');
  expect(sent[0]!['x-app-request-id']).toMatch(/^[A-Za-z0-9_-]{20,64}$/);
  expect(sent[0]!.referer, 'no Referer leaves the page').toBeUndefined();
  expect(await page.evaluate(() => document.body.innerHTML.includes('ssssssssssssssssssssss.'))).toBe(false);
});

test('a refused link reads the same for every reason and offers no retry', async ({ page }) => {
  await bff(page, {
    'GET /state': { body: anonymous() },
    'POST /email-confirmation/complete': { status: 400, body: { code: 'Authentication.InvalidProof', source: 'backend', status: 400 } },
  });
  await page.goto(`/ceremonies.html?scene=confirm-email#token=${token}`);
  await page.getByRole('button', { name: 'Confirm email address' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'This link does not work any more.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm email address' })).toHaveCount(0);
});

test('a refresh after the intake finds no token and sends nothing; the link is gone from the address for good', async ({ page }) => {
  const seen = await bff(page, { 'GET /state': { body: anonymous() } });
  await page.goto(`/ceremonies.html?scene=confirm-email#token=${token}`);
  await expect(page.getByRole('button', { name: 'Confirm email address' })).toHaveAttribute('aria-disabled', 'false');
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: 'This page needs the link from your email.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm email address' })).toHaveCount(0);
  expect(page.url()).not.toContain(token);
  expect(seen.filter((call) => call.path !== '/state')).toEqual([]);
});

test('leaving and coming back keeps the token out of every address in the history and sends nothing', async ({ page }) => {
  const seen = await bff(page, { 'GET /state': { body: anonymous() } });
  await page.goto(`/ceremonies.html?scene=confirm-email#token=${token}`);
  await expect(page.getByRole('button', { name: 'Confirm email address' })).toHaveAttribute('aria-disabled', 'false');
  const visited: string[] = [];
  page.on('framenavigated', (frame) => frame === page.mainFrame() && visited.push(frame.url()));
  await page.goto('/ceremonies.html?scene=stepup');
  await page.goBack();
  expect(page.url()).toMatch(/scene=confirm-email$/);
  await page.goForward();
  await page.goBack();
  for (const address of [...visited, page.url()]) expect(address).not.toContain(token);
  // Whether the browser restored the page from its cache or loaded it again, nothing was sent.
  expect(seen.filter((call) => call.path !== '/state')).toEqual([]);
});
