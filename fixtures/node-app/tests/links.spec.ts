import { expect, test, type Page } from '@playwright/test';

// The emailed-link pages of the real SvelteKit build, in Chromium: with JavaScript off (what a person without scripts
// or a mail scanner gets) and on (the boot-time capture before the router starts, then the explicit confirmation).
const token = `${'s'.repeat(21)}g.${'t'.repeat(42)}w`;

// Playwright's text engine skips <noscript>, so the message is checked as an element: parsed as markup (scripting is
// off) and laid out with a box.
async function expectNoScriptLine(page: Page, text: string) {
  const line = page.locator('noscript p');
  await expect(line).toHaveCount(1);
  expect(await line.evaluate((element) => [element.textContent, element.getBoundingClientRect().height > 0])).toEqual([text, true]);
}

function apiCalls(page: Page): string[] {
  const calls: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) calls.push(`${request.method()} ${url.pathname}`);
  });
  return calls;
}

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('the confirmation page explains, offers no button and sends nothing, with the link headers', async ({ page }) => {
    const calls = apiCalls(page);
    const response = await page.goto(`/confirm-email#token=${token}`);
    expect(response?.status()).toBe(200);
    const headers = response!.headers();
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers['x-robots-tag']).toContain('noindex');
    await expect(page.getByRole('heading', { name: 'Confirm your email address' })).toBeVisible();
    await expectNoScriptLine(page, 'This page needs JavaScript to confirm your address. Turn it on and open the link from the email again.');
    await expect(page.getByRole('button')).toHaveCount(0);
    await page.reload();
    expect(calls).toEqual([]);
  });

  test('the reset page explains, offers no form and sends nothing', async ({ page }) => {
    const calls = apiCalls(page);
    const response = await page.goto(`/reset-password#token=${token}`);
    expect(response?.headers()['referrer-policy']).toBe('no-referrer');
    await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible();
    await expectNoScriptLine(page, 'This page needs JavaScript to set your password. Turn it on and open the link from the email again.');
    await expect(page.locator('input, button, form')).toHaveCount(0);
    expect(calls).toEqual([]);
  });
});

test.describe('with JavaScript', () => {
  // The page is served over plain HTTP here, which is not a secure context, so the presentation client (Web Crypto)
  // cannot send writes; fixtures/ui-site proves the confirmation POST in Chromium on a secure origin.
  test('the token is taken before the router starts, and opening the page sends nothing', async ({ page }) => {
    const calls = apiCalls(page);
    await page.goto(`/confirm-email?lang=en#token=${token}`);
    await expect(page.getByRole('button', { name: 'Confirm email address' })).toHaveAttribute('aria-disabled', 'false');
    // Neither the address bar nor the router's page.url ever held the fragment past boot.
    expect(page.url()).toBe('http://app.example/confirm-email?lang=en');
    await expect(page.getByTestId('router-url')).toHaveText('http://app.example/confirm-email?lang=en');
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('This page needs the link from your email.');
    expect(calls.filter((call) => call.startsWith('POST'))).toEqual([]);
  });

  test('the reset page takes its token at boot too and shows the form', async ({ page }) => {
    await page.goto(`/reset-password#token=${token}`);
    await expect(page.getByLabel('New password')).toBeVisible();
    expect(page.url()).toBe('http://app.example/reset-password');
  });
});
