import { expect, test, type Page } from '@playwright/test';

// The body of a dialog scrolls. While it overflows and nothing in it leaves the arrow keys to the scroll, the body takes
// the focus itself, so the text can be read from the keyboard in a browser that does not focus a scroll area by itself.
const body = (page: Page) => page.locator('dialog[open] [data-kit-body]');
const named = async (page: Page, focusable: boolean) => {
  if (focusable) {
    await expect(body(page)).toHaveAttribute('tabindex', '0');
    await expect(body(page)).toHaveRole('group');
    await expect(body(page)).toHaveAccessibleName('Terms');
  } else for (const name of ['tabindex', 'role', 'aria-labelledby']) await expect(body(page)).not.toHaveAttribute(name);
};

// WebKit stops the scroll when the key goes up: a press without a length moves nothing.
const held = { delay: 60 };

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('a long text without controls is reached with Tab, shows the focus and scrolls with the arrow keys', async ({ page }) => {
  await page.getByTestId('long').click();
  await expect(page.getByRole('button', { name: 'Accept' })).toBeFocused();
  await named(page, true);
  await page.keyboard.press('Shift+Tab');
  await expect(body(page)).toBeFocused();
  const ring = await body(page).evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth), offset: Number.parseFloat(style.outlineOffset) };
  });
  expect(ring.style).toBe('solid');
  expect(ring.width).toBeGreaterThanOrEqual(2);
  expect(ring.offset).toBe(-ring.width);
  await page.keyboard.press('ArrowDown', held);
  await expect.poll(() => body(page).evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
});

test('Tab still wraps inside the dialog with the body in the order', async ({ page }) => {
  await page.getByTestId('long').click();
  await named(page, true);
  await page.getByRole('button', { name: 'Close' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: 'Next content' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(body(page)).toBeFocused();
});

test('follows the content and the size of the window', async ({ page }) => {
  await page.getByTestId('long').click();
  await named(page, true);
  await page.getByRole('button', { name: 'Toggle length' }).click();
  await named(page, false);
  await page.setViewportSize({ width: 1280, height: 150 });
  await named(page, true);
  await page.setViewportSize({ width: 1280, height: 720 });
  await named(page, false);
  await page.getByRole('button', { name: 'Toggle length' }).click();
  await named(page, true);
});

test('a link scrolls the text from the keyboard, a field does not', async ({ page }) => {
  await page.getByTestId('long').click();
  await named(page, true);
  await page.getByRole('button', { name: 'Next content' }).click();
  await named(page, false);
  await page.getByRole('button', { name: 'Next content' }).click();
  await named(page, true);
});

test('keeps the focus of a person who reads when the text gets short', async ({ page }) => {
  await page.getByTestId('long').click();
  await named(page, true);
  await body(page).focus();
  await page.getByRole('button', { name: 'Toggle length' }).evaluate((element) => (element as HTMLElement).click());
  await expect(page.getByTestId('long-text').locator('p')).toHaveCount(1);
  await expect(body(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await named(page, false);
});

test('a destructive confirmation with a long text still starts on Cancel', async ({ page }) => {
  await page.getByRole('button', { name: 'Long destructive' }).click();
  await expect(body(page)).toHaveAttribute('tabindex', '0');
  await expect(page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' })).toBeFocused();
});
