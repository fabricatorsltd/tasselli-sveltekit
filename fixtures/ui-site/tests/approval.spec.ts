import { devices, expect, test, type Page } from '@playwright/test';

// The QR approval in a real layout: which of the code and the link shows, what is announced, where focus goes. The page
// carries its own stand-in for the BFF (see `src/Approval.svelte`).

const open = (page: Page, query: string) => page.goto(`/approval.html?${query}`);
const picture = (page: Page) => page.getByRole('img', { name: 'QR code to scan with the app on your phone' });
const link = (page: Page) => page.getByRole('link', { name: 'Open in the app' });
const status = (page: Page) => page.locator('.kit-approval').getByRole('status');

for (const step of ['sign-in', 'step-up']) {
  test(`${step}: the code and the number wait for the phone, a refusal asks for a new code, and that one is approved`, async ({ page }) => {
    await open(page, `step=${step}&state=refused`);
    await expect(picture(page)).toBeVisible();
    await expect(link(page)).toBeHidden();
    await expect(page.getByRole('button', { name: 'Show the QR code' })).toBeHidden();
    await expect(status(page)).toContainText('42');
    await expect(status(page)).toContainText('Waiting for your phone');
    await expect(status(page)).toHaveText('The request was refused. If you still want to continue, get a new code.');
    await expect(picture(page)).toBeHidden();
    await page.getByRole('button', { name: 'New code' }).click();
    await expect(status(page)).toContainText('43');
    await expect(status(page)).toContainText('Continue on your phone');
    await expect(page.getByTestId('result')).toHaveText(step === 'sign-in' ? 'signed-in' : 'verified');
  });
}

test('an expired code says so', async ({ page }) => {
  await open(page, 'state=expired');
  await expect(status(page)).toHaveText('This code expired. Get a new one to continue.');
});

test('the dialog puts focus on the approval, then "New code", then Cancel, and Escape closes it', async ({ page }) => {
  await open(page, 'step=step-up');
  await expect(page.getByRole('group', { name: 'App on your phone' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'New code' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('without a renderer the link shows on a wide screen too', async ({ page }) => {
  await open(page, 'qr=off');
  await expect(link(page)).toBeVisible();
  await expect(page.locator('.kit-approval img')).toHaveCount(0);
});

test('a narrow window shows the link instead of the code, and nothing overflows', async ({ page }) => {
  for (const step of ['sign-in', 'step-up']) {
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, `step=${step}&lang=it`);
    await expect(page.getByRole('link', { name: "Apri nell'app" })).toBeVisible();
    await expect(page.locator('.kit-approval img')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  }
});

test('a touch screen shows the link at any width', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ...devices['iPad Pro 11 landscape'], defaultBrowserType: undefined, baseURL } as never);
  const page = await context.newPage();
  await open(page, '');
  await expect(link(page)).toBeVisible();
  await expect(picture(page)).toBeHidden();
  const reveal = page.getByRole('button', { name: 'Show the QR code' });
  await reveal.click();
  await expect(picture(page)).toBeVisible();
  await expect(picture(page)).toBeFocused();
  await expect(reveal).toHaveCount(0);
  await expect(link(page)).toBeVisible();
  await context.close();
});
