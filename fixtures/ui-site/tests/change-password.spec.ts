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

test('a lost authenticator app is replaced in a session opened with a recovery code, by keyboard', async ({ page }) => {
  const recovered = authenticated({ ...fresh, degradedRecovery: true, session: { id: 's1', assurance: 'recovery', authenticatedAt: '2026-01-01T00:00:00Z', absoluteExpiresAt: '2026-02-01T00:00:00Z', restriction: null, elevation: null } });
  const seen = await bff(page, {
    'GET /state': { body: recovered },
    'GET /factors': { body: { value: [{ id: 'f-1', name: 'Old phone', method: 'totp', createdAt: '2026-03-01T10:00:00Z' }] } },
    'POST /factors/totp/enrollment': { body: { state: null, value: { sharedSecret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/Example:ada?secret=JBSWY3DPEHPK3PXP' } } },
    'POST /factors/totp/enrollment/complete': { body: { state: null, value: { signInAgainForMfa: false } } },
  });
  await page.goto('/ceremonies.html?scene=replace-app');
  await page.getByRole('button', { name: 'Replace the authenticator app' }).press('Enter');
  const step = page.getByRole('region', { name: 'Replace your authenticator app' });
  await expect(step.getByLabel('Name')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(step.getByLabel('Authenticator code')).toBeFocused();
  await page.keyboard.type('123456');
  await page.keyboard.press('Enter');
  await expect(page.getByText('The new authenticator app is set up, and the old one no longer works.')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(seen.filter(({ method }) => method === 'POST').map(({ path }) => path)).toEqual(['/factors/totp/enrollment', '/factors/totp/enrollment/complete']);
});
