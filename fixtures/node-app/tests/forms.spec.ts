import { expect, test } from '@playwright/test';

// The forms that post to SvelteKit actions, as a browser without JavaScript sends them: the Origin header is the
// browser's own, decided by the page's referrer policy.
test('a signed-in person confirms an email address with JavaScript off', async ({ browser }) => {
  const signedIn = await browser.newContext();
  const page = await signedIn.newPage();
  await page.goto('/sign-in/password');
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(page.getByTestId('outcome')).toHaveText('200 signedIn');
  const plain = await browser.newContext({ javaScriptEnabled: false, storageState: await signedIn.storageState() });
  const form = await plain.newPage();
  await form.goto('/settings/email');
  const [answer] = await Promise.all([form.waitForResponse((response) => response.request().method() === 'POST'), form.getByRole('button', { name: 'Email me a code' }).click()]);
  expect(await answer.request().headerValue('origin')).toBe('https://app.example');
  expect(answer.status()).toBe(200);
  await expect(form.getByText('Enter the 6-digit code from the email.')).toBeVisible();
  await plain.close();
  await signedIn.close();
});
