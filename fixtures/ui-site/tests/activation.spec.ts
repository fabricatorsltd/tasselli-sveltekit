import { expect, test, type Page } from '@playwright/test';

const counts = async (page: Page) => JSON.parse((await page.getByTestId('counts').textContent()) ?? '{}') as Record<string, number>;
const dialog = (page: Page) => page.getByRole('alertdialog');

// Playwright sends a key that is already down as a repeat (`event.repeat` true), the way a held key auto-repeats.
async function hold(page: Page, key: string, times = 12) {
  for (let step = 0; step < times; step += 1) {
    await page.keyboard.down(key);
    await page.waitForTimeout(40);
  }
  await page.keyboard.up(key);
}

// Counts every transition of a dialog of the page to open, from now on.
async function watchOpenings(page: Page) {
  await page.evaluate(() => {
    const state = window as unknown as { openings: number };
    state.openings = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) if ((record.target as HTMLDialogElement).open && record.oldValue === null) state.openings += 1;
    });
    for (const element of document.querySelectorAll('dialog')) observer.observe(element, { attributes: true, attributeFilter: ['open'], attributeOldValue: true });
  });
  return () => page.evaluate(() => (window as unknown as { openings: number }).openings);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test.describe('a held key', () => {
  for (const { label, count, initial } of [
    { label: 'Plain', count: 'plain', initial: 'Confirm' },
    { label: 'Danger', count: 'danger', initial: 'Cancel' },
  ]) {
    test(`Enter held on the ${label} trigger opens the dialog once and runs nothing`, async ({ page }) => {
      const openings = await watchOpenings(page);
      await page.getByRole('button', { name: label, exact: true }).focus();
      await hold(page, 'Enter');
      await page.waitForTimeout(150);
      expect((await counts(page))[count]).toBe(0);
      expect(await openings()).toBe(1);
      await expect(dialog(page)).toBeVisible();
      await expect(dialog(page).getByRole('button', { name: initial })).toBeFocused();
    });
  }

  test('Space held on the trigger opens the dialog once on release and runs nothing', async ({ page }) => {
    const openings = await watchOpenings(page);
    await page.getByRole('button', { name: 'Plain', exact: true }).focus();
    await hold(page, ' ');
    await page.waitForTimeout(150);
    expect((await counts(page)).plain).toBe(0);
    expect(await openings()).toBe(1);
  });

  test('a fresh Enter on Confirm runs the action once and a held one runs it once', async ({ page }) => {
    const openings = await watchOpenings(page);
    await page.getByRole('button', { name: 'Plain', exact: true }).click();
    await expect(dialog(page).getByRole('button', { name: 'Confirm' })).toBeFocused();
    await hold(page, 'Enter');
    await page.waitForTimeout(150);
    expect((await counts(page)).plain).toBe(1);
    expect(await openings()).toBe(1);
    await expect(dialog(page)).toBeHidden();
  });

  test('a click without a pointer or key (a screen reader, element.click) still confirms', async ({ page }) => {
    await page.getByRole('button', { name: 'Plain', exact: true }).click();
    await dialog(page)
      .getByRole('button', { name: 'Confirm' })
      .evaluate((button) => (button as HTMLElement).click());
    await expect.poll(async () => (await counts(page)).plain).toBe(1);
    await expect(dialog(page)).toBeHidden();
  });

  test('Shift+Enter held on a skippable trigger runs the action once', async ({ page }) => {
    await page.getByRole('button', { name: 'Skippable' }).focus();
    await page.keyboard.down('Shift');
    await hold(page, 'Enter');
    await page.keyboard.up('Shift');
    await page.waitForTimeout(150);
    expect((await counts(page)).skip).toBe(1);
    await expect(dialog(page)).toBeHidden();
  });
});

test.describe('after a keyboard skip', () => {
  test('the trigger takes a key press again when the key is released elsewhere', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Skippable' });
    await trigger.focus();
    await page.keyboard.down('Shift');
    await page.keyboard.down('Enter');
    await expect.poll(async () => (await counts(page)).skip).toBe(1);
    await page.getByTestId('after').focus();
    await page.keyboard.up('Enter');
    await page.keyboard.up('Shift');
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).skip).toBe(1);
  });

  test('a failed skip opens the dialog with the message in its description, and the trigger works after it', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Failing' });
    await trigger.focus();
    await page.keyboard.press('Shift+Space');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toHaveAccessibleDescription(/Something went wrong\. Try again\./);
    expect((await counts(page)).failing).toBe(1);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Space');
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).failing).toBe(1);
  });
});

test.describe('select', () => {
  test('keeps the chevron inside the control, centered', async ({ page }) => {
    const select = await page.getByRole('combobox', { name: 'Role' }).boundingBox();
    const icon = await page.locator('.kit-select__icon').boundingBox();
    expect(icon!.x).toBeGreaterThan(select!.x);
    expect(icon!.x + icon!.width).toBeLessThan(select!.x + select!.width);
    expect(Math.abs(icon!.y + icon!.height / 2 - (select!.y + select!.height / 2))).toBeLessThan(2);
  });
});

test.describe('clicks on the skip path', () => {
  test('Shift+double click runs the action once', async ({ page }) => {
    await page.getByRole('button', { name: 'Skippable' }).dblclick({ modifiers: ['Shift'] });
    await page.waitForTimeout(150);
    expect((await counts(page)).skip).toBe(1);
    await expect(dialog(page)).toBeHidden();
  });

  test('a pen with Shift skips, like a mouse', async ({ page }) => {
    // Chromium only: the DevTools protocol sends a trusted pen press with Shift (modifier 8).
    const cdp = await page.context().newCDPSession(page);
    const trigger = page.getByRole('button', { name: 'Skippable' });
    await trigger.evaluate((element) => element.addEventListener('pointerdown', (event) => ((window as unknown as { seen: string }).seen = (event as PointerEvent).pointerType)));
    const box = (await trigger.boundingBox())!;
    for (const type of ['mousePressed', 'mouseReleased'] as const) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: box.x + box.width / 2, y: box.y + box.height / 2, button: 'left', clickCount: 1, modifiers: 8, pointerType: 'pen' });
    }
    expect(await page.evaluate(() => (window as unknown as { seen: string }).seen)).toBe('pen');
    await expect.poll(async () => (await counts(page)).skip).toBe(1);
    await expect(dialog(page)).toBeHidden();
  });

  test('a Shift+Enter a script dispatches opens the dialog', async ({ page }) => {
    await page
      .getByRole('button', { name: 'Skippable' })
      .evaluate((button) => button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })));
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).skip).toBe(0);
  });

  test('a click a script dispatches with shiftKey opens the dialog', async ({ page }) => {
    await page
      .getByRole('button', { name: 'Skippable' })
      .evaluate((button) => button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true, detail: 1 })));
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).skip).toBe(0);
  });
});

test.describe('opening and closing fast', () => {
  test('rapid Enter and Escape cycles leave the last opened dialog open', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Plain', exact: true });
    await trigger.focus();
    for (let cycle = 0; cycle < 6; cycle += 1) {
      await page.keyboard.press('Enter');
      await page.keyboard.press('Escape');
    }
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    await expect(dialog(page)).toBeVisible();
    expect(await dialog(page).evaluate((element) => element.contains(document.activeElement))).toBe(true);
    expect((await counts(page)).plain).toBe(0);
  });

  test('a plain double click on the trigger leaves the dialog open', async ({ page }) => {
    await page.getByRole('button', { name: 'Plain', exact: true }).dblclick();
    await page.waitForTimeout(200);
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).plain).toBe(0);
  });
});
