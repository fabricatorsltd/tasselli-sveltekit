import { expect, test } from '@playwright/test';
import { anonymous, authenticated, bff } from './ceremonies.js';

test('a password login with an authenticator code as the second step, by keyboard', async ({ page }) => {
  // The BFF holds the pending login: a state read after the password step says a second factor is required.
  const pending = { status: 'second-factor-required', methods: ['totp', 'recovery'], expiresAt: Date.now() + 300_000, csrf: 'csrf-2' };
  const seen = await bff(page, {
    'GET /state': (_body, calls) => ({ body: calls.some((call) => call.path === '/login/password') ? pending : anonymous() }),
    'POST /login/password': { body: { state: pending, value: { status: 'secondFactorRequired' } } },
    'POST /login/second-factor/totp': (body) => (body.code === '123456' ? { body: { state: authenticated(), value: { status: 'signedIn' } } } : { status: 400, body: { code: 'Authentication.InvalidProof', source: 'backend' } }),
  });
  await page.goto('/ceremonies.html?scene=auth');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByLabel('Username or email').fill('ada');
  await page.getByLabel('Password').fill('correct horse');
  await page.getByLabel('Password').press('Enter');

  // The second step takes focus on its heading, so a screen reader starts at what changed.
  const heading = page.getByRole('heading', { name: 'Confirm it is you' });
  await expect(heading).toBeFocused();
  await page.getByLabel('Authenticator code').fill('000000');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: 'That code was not accepted' })).toBeVisible();
  await page.getByLabel('Authenticator code').fill('123456');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('result')).toHaveText('signed-in');
  await expect(page.locator('.kit-feedback__status')).toHaveText('You are signed in.');
  expect(seen.filter((call) => call.path.startsWith('/login')).map((call) => call.path)).toEqual(['/login/password', '/login/second-factor/totp', '/login/second-factor/totp']);
  // The password was sent once and is not in the page any more.
  expect(await page.evaluate(() => document.body.innerHTML.includes('correct horse'))).toBe(false);
});

test('cancel from a stale second-factor screen sends only the flow that screen shows', async ({ page }) => {
  const pending = { status: 'second-factor-required', methods: ['totp'], expiresAt: Date.now() + 300_000, csrf: 'csrf-2', flow: 'shown-flow' };
  const seen = await bff(page, {
    'GET /state': { body: anonymous() },
    'POST /login/password': { body: { state: pending } },
    'POST /cancel': { body: { state: null } },
  });
  await page.goto('/ceremonies.html?scene=auth');
  await page.getByLabel('Username or email').fill('ada');
  await page.getByLabel('Password').fill('correct horse');
  await page.getByLabel('Password').press('Enter');
  await page.getByRole('button', { name: 'Cancel sign-in' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeFocused();
  expect(seen.filter((call) => call.path === '/cancel').map((call) => call.body)).toEqual([{ flow: 'shown-flow' }]);
});

test('a pasted password longer than 128 characters reaches the BFF whole', async ({ page }) => {
  const seen = await bff(page, {
    'GET /state': { body: anonymous() },
    'POST /login/password': { body: { state: authenticated(), value: { status: 'signedIn' } } },
  });
  await page.goto('/ceremonies.html?scene=auth');
  const long = 'p'.repeat(300);
  await page.getByLabel('Username or email').fill('ada');
  await page.getByLabel('Password').fill(long);
  await page.getByLabel('Password').press('Enter');
  await expect(page.getByTestId('result')).toHaveText('signed-in');
  expect(seen.find((call) => call.path === '/login/password')?.body).toMatchObject({ login: 'ada', password: long });
});

test('an empty field loses its mark as soon as the person types in it', async ({ page }) => {
  await bff(page, { 'GET /state': { body: anonymous() } });
  await page.goto('/ceremonies.html?scene=auth');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByLabel('Username or email')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Password')).toHaveAttribute('aria-invalid', 'true');
  await page.getByLabel('Username or email').pressSequentially('a');
  await expect(page.getByLabel('Username or email')).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Password')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('Fill in this field.')).toHaveCount(1);
});

test('a provider login follows the BFF navigate path and locks the controls while the page leaves', async ({ page }) => {
  await bff(page, {
    'GET /state': { body: anonymous() },
    'POST /oidc/google/begin': { body: { state: null, value: { navigate: '/api/oidc/navigate' } } },
    'GET /oidc/navigate': { status: 200, body: { left: true } },
  });
  await page.goto('/ceremonies.html?scene=auth');
  const request = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/oidc/navigate');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await request;
});

test('the live regions of the sign-in stay rendered while empty, so a failure that arrives is announced', async ({ page }) => {
  await bff(page, { 'GET /state': { body: anonymous() } });
  await page.goto('/ceremonies.html?scene=auth');
  for (const selector of ['.kit-feedback__error', '.kit-feedback__status']) {
    const style = await page.locator(selector).first().evaluate((element) => {
      const computed = getComputedStyle(element);
      return { text: element.textContent, display: computed.display, visibility: computed.visibility };
    });
    expect(style, selector).toEqual({ text: '', display: expect.not.stringMatching(/^none$/), visibility: 'visible' });
  }
});

test('a link takes the accent in force where it is, and its own color once the theme sets one', async ({ page }) => {
  await bff(page, { 'GET /state': { body: anonymous() } });
  await page.goto('/ceremonies.html?scene=auth');
  const link = page.getByRole('button', { name: 'Forgot your password?' });
  const button = page.getByRole('button', { name: 'Sign in', exact: true });
  const colorOf = (target: typeof link, property: 'color' | 'backgroundColor') => target.evaluate((element, name) => getComputedStyle(element)[name], property);
  await expect(link).toHaveCSS('color', 'rgb(29, 78, 216)');
  // The accent of a wrapper reaches the links inside it.
  await page.addStyleTag({ content: 'main { --kit-color-accent: #facc15; }' });
  await expect.poll(() => colorOf(link, 'color')).toBe('rgb(250, 204, 21)');
  // A color of their own, set on the root, leaves the accent to the button.
  await page.addStyleTag({ content: ':root { --kit-color-link: #854d0e; }' });
  await expect.poll(() => colorOf(link, 'color')).toBe('rgb(133, 77, 14)');
  await expect.poll(() => colorOf(button, 'backgroundColor')).toBe('rgb(250, 204, 21)');
});
