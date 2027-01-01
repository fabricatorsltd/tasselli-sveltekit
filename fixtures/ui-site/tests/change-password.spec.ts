import { expect, test } from '@playwright/test';
import { authenticated, bff, refusal } from './ceremonies';

const fresh = {
  accountChange: { mode: 'freshFactor', removalLevel: 'multiFactor', maximumAgeSeconds: 300 },
  factors: { password: true, totp: true, passkeys: 0, recoveryCodes: true },
  stepUp: { assurance: 'multiFactor', methods: ['totp'] },
  reauthentication: { password: false, providers: [] },
};

test('a forced change, by keyboard: the error of a wrong password, the second factor, then the change', async ({ page }) => {
  const forced = authenticated({ ...fresh, password: { changeRequired: true, policy: { minimumLength: 12, maximumLength: 128, minimumCharacterClasses: 0 } } });
  let attempts = 0;
  const seen = await bff(page, {
    'GET /state': { body: forced },
    'POST /step-up/totp': { body: { state: null, value: { expiresAt: '2099-01-01T00:00:00Z' } } },
    'POST /step-up/totp/complete': { body: { state: null } },
    'POST /password/change': () => (++attempts === 1 ? refusal('Authentication.InvalidCredentials', 400) : { body: { state: authenticated(), value: { restrictionLifted: true, otherSessionsRevoked: 1 } } }),
  });
  await page.goto('/ceremonies.html?scene=change-password');
  await expect(page.getByRole('note')).toHaveText('Choose a new password before you go on.');
  const current = page.getByLabel('Current password');
  const next = page.getByLabel('New password');
  const change = async (password: string) => {
    await current.fill(password);
    await page.keyboard.press('Tab');
    await expect(next).toBeFocused();
    await next.fill('a-new-password');
    await page.keyboard.press('Enter');
    const code = page.getByRole('dialog', { name: 'Verify your identity' }).getByLabel('Authenticator code');
    await expect(code).toBeFocused();
    await code.fill('123456');
    await page.keyboard.press('Enter');
  };
  await change('wrong');
  await expect(page.getByRole('region', { name: 'Change your password' }).getByRole('alert')).toHaveText('The current password is not right. Try again.');
  await expect(current).toBeFocused();
  await expect(current).toHaveValue('');
  await change('right');
  await expect(page.getByText('Your password is changed. Your other devices were signed out.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Change your password' })).toBeFocused();
  await expect(page.getByTestId('result')).toHaveText('lifted');
  expect(seen.filter(({ path }) => path === '/password/change').map(({ body }) => body)).toEqual(['wrong', 'right'].map((currentPassword) => ({ currentPassword, newPassword: 'a-new-password' })));
});
