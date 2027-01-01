import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

// An element hidden with display:none or visibility:hidden leaves the accessibility tree; a region must stay in it
// while empty so that text arriving later is announced as a change.
const rendered = (page: Page, selector: string) =>
  page.evaluate(
    (css) =>
      [...document.querySelectorAll(css)].map((element) => {
        const style = getComputedStyle(element);
        return { display: style.display, visibility: style.visibility };
      }),
    selector,
  );

test.describe('live regions', () => {
  test('stay rendered while empty', async ({ page }) => {
    const empty = await page.evaluate(() => {
      for (const element of document.querySelectorAll('.kit-field__error, .kit-select__error')) if (!element.textContent) return true;
      return false;
    });
    expect(empty).toBe(true);
    for (const selector of ['.kit-field__error', '.kit-select__error', '.kit-confirm__error', '.kit-confirm__status', '.kit-table__state', '.kit-code__feedback']) {
      for (const style of await rendered(page, selector)) expect(style, selector).toEqual({ display: expect.not.stringMatching(/^none$/), visibility: 'visible' });
    }
  });

  test('an empty field error takes no room', async ({ page }) => {
    const height = await page.evaluate(() => {
      const field = document.querySelector('.kit-select__error') as HTMLElement;
      return field.getBoundingClientRect().height;
    });
    expect(height).toBeLessThanOrEqual(1);
  });
});

test.describe('table', () => {
  test('announces the empty state and keeps one status region while it loads', async ({ page }) => {
    const table = page.locator('.kit-table').filter({ has: page.getByRole('table', { name: 'Empty people' }) });
    const status = table.getByRole('status');
    await expect(status).toHaveText('Nothing to show.');
    const before = await status.elementHandle();
    await page.getByTestId('toggle-loading').click();
    await expect(status).toHaveText('Loading');
    expect(await status.evaluate((element, previous) => element === previous, before)).toBe(true);
    await page.getByTestId('toggle-loading').click();
    await expect(status).toHaveText('Nothing to show.');
  });

  test('a narrow table shows the column label next to an inline cell, hidden from assistive technology', async ({ page }) => {
    const table = page.getByRole('table', { name: 'Narrow people' });
    const label = table.getByRole('cell').locator('.kit-table__label');
    await expect(label).toBeVisible();
    await expect(label).toHaveText('Role');
    await expect(label).toHaveAttribute('aria-hidden', 'true');
    await expect(table.getByRole('cell')).not.toHaveAccessibleName(/Role/);
    const wide = page.getByRole('table', { name: 'People', exact: true });
    await expect(wide.getByRole('cell').first().locator('.kit-table__label')).toBeHidden();
  });
});

test.describe('shift hint', () => {
  test('wraps at a narrow width instead of overflowing', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    // The hint follows keyboard focus (focus-visible): Tab onto the trigger.
    await page.getByRole('button', { name: 'Danger' }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Skippable' })).toBeFocused();
    const hint = page.getByText('Hold Shift to skip this confirmation.').first();
    await expect(hint).toBeVisible();
    const box = await hint.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    expect(await hint.evaluate((element) => getComputedStyle(element).whiteSpace)).not.toBe('nowrap');
  });
});

test.describe('shift hint on a touch-only device', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });

  test('is not shown after a tap', async ({ page }) => {
    expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(false);
    const trigger = page.getByRole('button', { name: 'Skippable' });
    await trigger.tap();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).tap();
    await expect(trigger).toBeFocused();
    // Past the hint's transition: a hint on its way in would still read as hidden at once.
    await page.waitForTimeout(400);
    expect(await page.locator('.kit-confirm__hint').first().evaluate((element) => getComputedStyle(element).visibility)).toBe('hidden');
  });
});

test.describe('motion preference', () => {
  test('data-motion="standard" keeps the animation under a reduced-motion system setting', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => document.documentElement.setAttribute('data-motion', 'standard'));
    const duration = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--kit-duration').trim());
    expect(duration.endsWith('ms') ? Number.parseFloat(duration) : Number.parseFloat(duration) * 1000).toBe(150);
  });

  test('without data-motion the system setting applies', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(Number.parseFloat(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--kit-duration')))).toBeLessThan(1);
  });
});

test.describe('toast', () => {
  test('sits in a landmark of its own, and its message arrives in a live region that was there before', async ({ page }) => {
    const region = page.getByRole('region', { name: 'Messages' });
    await expect(region).toHaveCount(1);
    expect(await region.evaluate((element) => element.closest('main') === null)).toBe(true);
    const live = await region.getByRole('status').elementHandle();
    await page.getByRole('button', { name: 'Plain', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Confirm' }).click();
    await expect(region.getByRole('status')).toContainText('Plain done');
    expect(await region.getByRole('status').evaluate((element, before) => element === before, live)).toBe(true);
  });
});
