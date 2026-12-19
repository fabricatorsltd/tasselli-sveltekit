import { expect, test } from '@playwright/test';

// The behavior a simulated DOM cannot prove: Escape clears the text before it closes, in the real browser, with the real
// native dialog, and Ctrl+K opens the palette from a text field of the page.
test.beforeEach(async ({ page }) => {
  await page.goto('/palette.html');
});

const palette = (page: import('@playwright/test').Page) => page.getByRole('dialog', { name: 'Search' });

test('Escape clears a non-empty input and leaves the palette open, then closes it on an empty input', async ({ page }) => {
  await page.getByTestId('opener').click();
  const input = page.getByRole('combobox');
  await expect(palette(page)).toBeVisible();
  await input.fill('ord');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('');
  await expect(palette(page)).toBeVisible();
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(palette(page)).toBeHidden();
  await expect(page.getByTestId('opener')).toBeFocused();
});

test('Escape clears the text again on a second open, even without a user activation between the presses', async ({ page }) => {
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.getByRole('combobox');
  await input.fill('a');
  await page.keyboard.press('Escape');
  await input.fill('b');
  await page.keyboard.press('Escape');
  await expect(palette(page)).toBeVisible();
  await expect(input).toHaveValue('');
});

test('Ctrl+K opens it from a text field, Arrow keys and Enter choose a command and focus returns', async ({ page }) => {
  await page.getByTestId('page-field').focus();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(palette(page)).toBeVisible();
  await expect(page.getByRole('combobox')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(palette(page)).toBeHidden();
  await expect(page.getByTestId('chosen')).toHaveText('invoices');
  await expect(page.getByTestId('page-field')).toBeFocused();
});
