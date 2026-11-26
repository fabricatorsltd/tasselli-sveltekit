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
