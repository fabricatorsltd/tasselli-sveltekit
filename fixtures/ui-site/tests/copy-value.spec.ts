import { expect, test } from '@playwright/test';

// The shipped CopyValue in Chromium when the browser refuses the clipboard: what a simulated DOM cannot prove is the text
// a person copies by hand from the selection, with its line breaks and spaces.

test('a refused clipboard selects the value as it is, and says to copy it by hand', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new DOMException('Denied.', 'NotAllowedError')) } });
  });
  await page.goto('/ceremonies.html?scene=copy-value');
  const button = page.getByRole('button', { name: 'Copy the key' });
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').first()).toHaveText('Copy failed. Select the text and copy it by hand.');
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('JBSW  Y3DP\nEHPK 3PXP');
  await expect(button).toBeFocused();
});

test('a long value wraps inside a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/ceremonies.html?scene=copy-value');
  await page.locator('.kit-copy__value > code').first().evaluate((element) => (element.textContent = 'W'.repeat(400)));
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
