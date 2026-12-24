import { expect, test } from '@playwright/test';
import { authenticated, bff } from './ceremonies.js';

// The shipped WebhookSubscriptions with an action hidden, in a real browser: focus after a confirmation whose button left
// the page, once the native dialog closed.

const subscription = {
  id: '00000000-0000-4000-8000-000000000001',
  url: 'https://hooks.example/in',
  types: [],
  allTypes: true,
  description: 'Billing',
  state: 'enabled',
  disabledReason: null,
  createdAt: '2026-12-01T08:00:00Z',
  urlChangedAt: '2026-12-01T08:00:00Z',
  failingSince: null,
  pausedUntil: null,
  secrets: [{ id: '00000000-0000-4000-8000-000000000101', createdAt: '2026-12-01T08:00:00Z', expiresAt: null }],
  version: 3,
};

test('with "Enable" hidden, "Disable" by keyboard ends on the heading', async ({ page }) => {
  const seen = await bff(page, {
    'GET /state': { body: authenticated() },
    'GET /webhooks/subscriptions': { body: { subscriptions: [subscription] } },
    'GET /webhooks/types': { body: { types: [] } },
    [`POST /webhooks/subscriptions/${subscription.id}/disable`]: { body: { ...subscription, state: 'disabled', disabledReason: 'person', version: 4 } },
  });
  await page.goto('/ceremonies.html?scene=webhooks&hide=enable');
  await page.getByRole('button', { name: /^Disable / }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('it cannot be enabled again on this page');
  await dialog.getByRole('button', { name: 'Disable' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Endpoint disabled.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Webhooks' })).toBeFocused();
  await expect(page.getByRole('button', { name: /^Enable / })).toHaveCount(0);
  expect(seen.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([{ version: 3 }]);
});
