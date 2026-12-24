import { expect, test, type Page } from '@playwright/test';

const counts = async (page: Page) => JSON.parse((await page.getByTestId('counts').textContent()) ?? '{}') as Record<string, number>;
const dialog = (page: Page) => page.getByRole('alertdialog');

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test.describe('modal dialog behavior', () => {
  test('opens as a modal in the top layer, moves focus inside and makes the page inert', async ({ page }) => {
    await page.getByRole('button', { name: 'Plain' }).click();
    const modal = dialog(page);
    await expect(modal).toBeVisible();
    expect(await modal.evaluate((element) => element.matches(':modal'))).toBe(true);
    expect(await modal.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    // The page behind is inert: it cannot take focus, and a point over it belongs to the dialog's backdrop.
    const behind = await page.getByTestId('before').evaluate((element) => {
      (element as HTMLElement).focus();
      const box = element.getBoundingClientRect();
      return { focused: document.activeElement === element, topmost: document.elementFromPoint(box.x + 2, box.y + 2) === element };
    });
    expect(behind).toEqual({ focused: false, topmost: false });
  });

  test('keeps Tab and Shift+Tab inside the dialog', async ({ page }) => {
    await page.getByRole('button', { name: 'Plain' }).click();
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press('Tab');
      expect(await dialog(page).evaluate((element) => element.contains(document.activeElement)), `Tab ${step}`).toBe(true);
    }
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press('Shift+Tab');
      expect(await dialog(page).evaluate((element) => element.contains(document.activeElement)), `Shift+Tab ${step}`).toBe(true);
    }
  });

  test('a double click where Confirm appears opens the dialog and confirms nothing', async ({ page }) => {
    await page.getByRole('button', { name: 'Plain' }).click();
    const confirm = page.getByRole('dialog').or(page.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' });
    const box = (await confirm.boundingBox())!;
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    // The trigger moved under the spot where Confirm appears, so both clicks land there, as one double click.
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.getByRole('button', { name: 'Plain' }).evaluate((element, spot) => {
      Object.assign((element as HTMLElement).style, { position: 'fixed', left: `${spot.x - 20}px`, top: `${spot.y - 10}px` });
    }, at);
    await page.mouse.dblclick(at.x, at.y, { delay: 20 });
    await expect(page.getByRole('alertdialog')).toBeVisible();
    expect((await counts(page)).plain).toBe(0);
    await page.mouse.click(at.x, at.y);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expect((await counts(page)).plain).toBe(1);
  });

  test('closes on Escape and returns focus to the trigger', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Plain' });
    await trigger.focus();
    await trigger.press('Enter');
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('closes on a click on the backdrop and returns focus', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Plain' });
    await trigger.click();
    await expect(dialog(page)).toBeVisible();
    await page.mouse.click(2, 2);
    await expect(dialog(page)).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('a blocking dialog survives Escape pressed twice and a click on the backdrop', async ({ page }) => {
    await page.getByTestId('block').click();
    const blocking = page.getByRole('dialog', { name: 'Blocking' });
    await expect(blocking).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.mouse.click(2, 2);
    await expect(blocking).toBeVisible();
    await page.getByRole('button', { name: 'Answer' }).click();
    await expect(blocking).toBeHidden();
  });

  test('confirms from the dialog, closes it and shows the toast in a live region', async ({ page }) => {
    await page.getByRole('button', { name: 'Plain' }).click();
    await dialog(page).getByRole('button', { name: 'Confirm' }).click();
    await expect(dialog(page)).toBeHidden();
    expect((await counts(page)).plain).toBe(1);
    await expect(page.getByRole('status').filter({ hasText: 'Plain done' })).toBeVisible();
  });
});

test.describe('shift to skip, with real key events', () => {
  test('a plain click, Enter and Space open the dialog and run nothing', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Skippable' });
    await trigger.click();
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await trigger.focus();
    await page.keyboard.press('Space');
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).skip).toBe(0);
  });

  test('Shift+click runs the action once and opens no dialog', async ({ page }) => {
    await page.getByRole('button', { name: 'Skippable' }).click({ modifiers: ['Shift'] });
    await expect.poll(async () => (await counts(page)).skip).toBe(1);
    await expect(dialog(page)).toBeHidden();
  });

  test('Shift+Enter on the focused trigger runs the action once and opens no dialog', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Skippable' });
    await trigger.focus();
    await page.keyboard.press('Shift+Enter');
    await expect.poll(async () => (await counts(page)).skip).toBe(1);
    await page.waitForTimeout(150);
    expect((await counts(page)).skip).toBe(1);
    await expect(dialog(page)).toBeHidden();
  });

  test('Shift+Space on the focused trigger runs the action once and the click after the key opens no dialog', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Skippable' });
    await trigger.focus();
    await page.keyboard.press('Shift+Space');
    await expect.poll(async () => (await counts(page)).skip).toBe(1);
    await page.waitForTimeout(150);
    expect((await counts(page)).skip).toBe(1);
    await expect(dialog(page)).toBeHidden();
  });

  test('the hint is tied to the trigger and shows on focus', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Skippable' });
    await expect(trigger).toHaveAccessibleDescription('Hold Shift to skip this confirmation.');
    // Keyboard focus (focus-visible) shows the hint: Tab onto the trigger from the one before it.
    await page.getByRole('button', { name: 'Danger' }).focus();
    await page.keyboard.press('Tab');
    await expect(trigger).toBeFocused();
    await expect(page.getByText('Hold Shift to skip this confirmation.').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText('Hold Shift to skip this confirmation.').first()).toBeHidden();
  });

  test('step-up wins: Shift opens the dialog for a protected action', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Protected' });
    await trigger.click({ modifiers: ['Shift'] });
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await trigger.focus();
    await page.keyboard.press('Shift+Enter');
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).stepUp).toBe(0);
  });

  test('a skip refused for a step-up goes to the step-up handler and runs again', async ({ page }) => {
    await page.getByRole('button', { name: 'Refused' }).click({ modifiers: ['Shift'] });
    await expect.poll(async () => (await counts(page)).retried).toBe(1);
    expect(await counts(page)).toMatchObject({ refused: 2, verified: 1 });
    await expect(dialog(page)).toBeHidden();
  });

  test('a typed confirmation cannot be skipped', async ({ page }) => {
    await page.getByRole('button', { name: 'Typed' }).click({ modifiers: ['Shift'] });
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).typed).toBe(0);
    await dialog(page).getByLabel('Type acme to confirm').fill('acme');
    await dialog(page).getByRole('button', { name: 'Confirm' }).click();
    await expect.poll(async () => (await counts(page)).typed).toBe(1);
  });
});

test.describe('touch', () => {
  test.use({ hasTouch: true });

  test('a tap shows the dialog', async ({ page }) => {
    await page.getByRole('button', { name: 'Skippable' }).tap();
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).skip).toBe(0);
  });

  test('a tap with Shift held (a tablet keyboard) shows the dialog', async ({ page }) => {
    await page.getByRole('button', { name: 'Skippable' }).tap({ modifiers: ['Shift'] });
    await expect(dialog(page)).toBeVisible();
    expect((await counts(page)).skip).toBe(0);
  });
});

test.describe('motion and contrast', () => {
  test('reduced motion removes the dialog animation', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Plain' }).click();
    const duration = await dialog(page).evaluate((element) => getComputedStyle(element).animationDuration);
    expect(Number.parseFloat(duration)).toBeLessThan(0.001);
  });

  test('forced colors keep the dialog and its buttons visibly bordered', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await page.getByRole('button', { name: 'Plain' }).click();
    const border = await dialog(page).evaluate((element) => getComputedStyle(element).borderTopWidth);
    expect(Number.parseFloat(border)).toBeGreaterThan(0);
  });
});
