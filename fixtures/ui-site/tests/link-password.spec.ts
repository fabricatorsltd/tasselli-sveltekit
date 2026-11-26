import { expect, test } from '@playwright/test';
import { anonymous, bff } from './ceremonies.js';

const token = `${'s'.repeat(22)}.${'t'.repeat(43)}`;

test('a reset link: no request on load, a policy refusal keeps the link, the save sends the token and the password once', async ({ page }) => {
  const sent: Array<Record<string, string>> = [];
  const seen = await bff(page, {
    'GET /state': { body: anonymous() },
    'GET /password-policy': { body: { state: anonymous(), value: { minimumLength: 12, maximumLength: 128 } } },
    'POST /password-reset/complete': (body: { newPassword: string }) =>
      body.newPassword.length < 12 ? { status: 422, body: { code: 'Authentication.PasswordPolicy', source: 'backend', status: 422 } } : { body: { state: anonymous() } },
  });
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/password-reset/complete') sent.push(request.headers());
  });
  await page.goto(`/ceremonies.html?scene=link-password#token=${token}`);
  await expect(page.getByText('At least 12 characters, at most 128.')).toBeVisible();
  expect(page.url()).not.toContain(token);
  expect(seen.filter((call) => call.method === 'POST')).toEqual([]);

  const password = page.getByLabel('New password');
  await password.fill('short');
  await password.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: 'This password does not meet the rules.' })).toBeVisible();
  await expect(password).toHaveValue('');
  await password.fill('a good long password');
  await password.press('Enter');
  await expect(page.getByTestId('result')).toHaveText('saved');
  await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeFocused();
  const posts = seen.filter((call) => call.method === 'POST').map((call) => call.body);
  expect(posts).toEqual([
    { token, newPassword: 'short' },
    { token, newPassword: 'a good long password' },
  ]);
  for (const headers of sent) {
    expect(headers['x-app-csrf']).toBe('csrf-1');
    expect(headers.referer).toBeUndefined();
  }
  expect(await page.evaluate(() => document.body.innerHTML.includes('a good long password') || document.body.innerHTML.includes('ssssssssssssssssssssss.'))).toBe(false);
});

test('a refused write ends the page: the inputs go and nothing can be sent again', async ({ page }) => {
  const seen = await bff(page, {
    'GET /state': { body: anonymous() },
    'GET /password-policy': { status: 404, body: {} },
    'POST /password-reset/complete': { status: 409, body: { code: 'Authentication.PasswordWriteRefused', source: 'backend', status: 409 } },
  });
  await page.goto(`/ceremonies.html?scene=link-password#token=${token}`);
  await page.getByLabel('New password').fill('a good long password');
  await page.getByLabel('New password').press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: 'Your password was not changed, and this link cannot be used again.' })).toBeVisible();
  await expect(page.getByLabel('New password')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save password' })).toHaveCount(0);
  expect(seen.filter((call) => call.method === 'POST')).toHaveLength(1);
});
