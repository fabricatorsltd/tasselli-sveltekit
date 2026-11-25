import { expect, test } from '@playwright/test';
import { authenticated, bff, refusal } from './ceremonies.js';

const confirm = (page: import('@playwright/test').Page) => page.getByRole('alertdialog');
const stepUp = (page: import('@playwright/test').Page) => page.getByRole('dialog', { name: 'Verify your identity' });

test('the step-up dialog opens over the confirmation, verifies, and the action then runs once', async ({ page }) => {
  let protectedCalls = 0;
  const seen = await bff(page, {
    'GET /state': { body: authenticated() },
    'POST /protected': () => (++protectedCalls === 1 ? refusal('Bff.StepUpRequired') : { body: { state: null, value: { done: true } } }),
    'POST /reauthentication/password': (body) => (body.password === 'right' ? { body: { state: null } } : { status: 400, body: { code: 'Authentication.InvalidProof', source: 'backend' } }),
  });
  await page.goto('/ceremonies.html?scene=stepup');
  const trigger = page.getByRole('button', { name: 'Protected delete' });
  await trigger.focus();
  await trigger.press('Enter');
  await expect(confirm(page)).toBeVisible();
  await confirm(page).getByRole('button', { name: 'Confirm' }).click();

  // Both dialogs are modal: the step-up dialog is on top, holds focus, and the confirmation behind it is inert.
  await expect(stepUp(page)).toBeVisible();
  expect(await stepUp(page).evaluate((element) => element.matches(':modal'))).toBe(true);
  const password = stepUp(page).getByLabel('Password');
  await expect(password).toBeFocused();
  expect(await confirm(page).evaluate((element) => element.contains(document.activeElement))).toBe(false);

  // A wrong password keeps it open with the message.
  await password.fill('wrong');
  await password.press('Enter');
  await expect(stepUp(page).getByRole('alert')).toContainText('That code was not accepted');
  await expect(password).toHaveValue('');

  await password.fill('right');
  await password.press('Enter');
  await expect(stepUp(page)).toBeHidden();
  await expect(confirm(page)).toBeHidden();
  await expect(page.getByTestId('result')).toHaveText('deleted');
  expect(protectedCalls).toBe(2);
  expect(seen.filter((call) => call.path === '/reauthentication/password').map((call) => call.body)).toEqual([{ password: 'wrong' }, { password: 'right' }]);
  // The proof never reaches the page: the password is the only secret it sent.
  expect(JSON.stringify(seen)).not.toContain('proof');
  await expect(trigger).toBeFocused();
});

test('Escape closes only the step-up dialog; the confirmation stays with the step-up message and keeps focus', async ({ page }) => {
  await bff(page, {
    'GET /state': { body: authenticated() },
    'POST /protected': refusal('Bff.StepUpRequired'),
  });
  await page.goto('/ceremonies.html?scene=stepup');
  await page.getByRole('button', { name: 'Protected delete' }).click();
  await confirm(page).getByRole('button', { name: 'Confirm' }).click();
  await expect(stepUp(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(stepUp(page)).toBeHidden();
  await expect(confirm(page)).toBeVisible();
  await expect(confirm(page).getByRole('alert')).toHaveText('Verify your identity to continue.');
  expect(await confirm(page).evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await expect(page.getByTestId('result')).toHaveText('none');
});

test('while a verification runs the method radios keep focus and an arrow key does not change the method', async ({ page }) => {
  const strong = authenticated({ stepUp: { assurance: 'strong', methods: ['totp'] }, factors: { password: true, totp: true, passkeys: 0, recoveryCodes: false } });
  await bff(page, { 'GET /state': { body: strong }, 'POST /protected': refusal('Bff.StepUpRequired') });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/reauthentication/password', async (route) => {
    await gate;
    await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ code: 'Authentication.InvalidProof', source: 'backend' }) });
  });
  await page.goto('/ceremonies.html?scene=stepup');
  await page.getByRole('button', { name: 'Protected delete' }).click();
  await confirm(page).getByRole('button', { name: 'Confirm' }).click();
  const password = stepUp(page).locator('input[type="password"]');
  await expect(password).toBeFocused();
  await password.fill('pw');
  await password.press('Enter');
  const group = stepUp(page).getByRole('group', { name: 'Verification method' });
  await expect(group).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Shift+Tab');
  const chosen = group.getByRole('radio', { name: 'Password' });
  await expect(chosen).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(chosen).toBeChecked();
  await expect(group.getByRole('radio', { name: 'Authenticator app' })).not.toBeChecked();
  await expect(password).toBeVisible();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  release();
  await expect(stepUp(page).getByRole('alert')).toContainText('That code was not accepted');
});
