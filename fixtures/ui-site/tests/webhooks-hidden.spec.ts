import { expect, test } from '@playwright/test';
import { authenticated, bff } from './ceremonies.js';

// The shipped WebhookSubscriptions with an action hidden, in a real browser: focus after a confirmation whose button left
// the page, once the native dialog closed, and after a control that goes from a dialog that stays open.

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

const delivery = {
  id: '00000000-0000-4000-8000-000000000201',
  messageId: 'msg_1',
  type: 'invoice.paid',
  state: 'failed',
  endReason: 'expired',
  attempts: 3,
  createdAt: '2026-12-02T08:00:00Z',
  nextDue: null,
  lastClass: 'status',
  lastStatusCode: 500,
  completedAt: '2026-12-02T09:00:00Z',
};

for (const [action, open, role, name] of [
  ['redeliver', /^Open the delivery log/, 'button', /^Send the delivery of/],
  ['recoverAcrossUrlChange', /^Recover missed events/, 'checkbox', /^Include events that failed/],
] as const) {
  test(`"${action}" hidden while its control has focus leaves focus on the open dialog, and Tab goes on in it`, async ({ page }) => {
    await bff(page, {
      'GET /state': { body: authenticated() },
      'GET /webhooks/subscriptions': { body: { subscriptions: [subscription] } },
      'GET /webhooks/types': { body: { types: [] } },
      [`GET /webhooks/subscriptions/${subscription.id}/deliveries`]: { body: { items: [delivery], nextAfter: null } },
    });
    await page.goto('/ceremonies.html?scene=webhooks');
    await page.getByRole('button', { name: open }).press('Enter');
    const dialog = page.getByRole('dialog');
    const control = dialog.getByRole(role, { name });
    await control.focus();
    await page.evaluate((detail) => dispatchEvent(new CustomEvent('hide-action', { detail })), action);
    await expect(control).toHaveCount(0);
    await expect(dialog).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.locator(':focus')).toHaveCount(1);
  });
}
