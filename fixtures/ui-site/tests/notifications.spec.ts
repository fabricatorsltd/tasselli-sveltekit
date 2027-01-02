import { expect, test, type Page } from '@playwright/test';
import { authenticated, bff, refusal } from './ceremonies.js';

// The shipped notification bell and settings in Chromium against the real presentation client; the spec answers the
// BFF's /notifications routes (page.route) with the wire shapes of createNotifications. The disclosure behavior a
// simulated DOM cannot prove: the popover's place, Tab into it, Escape with focus back, a press outside, the polite
// count, and the layout of a narrow screen.

const guid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n: number, extra: Record<string, unknown> = {}) => ({
  id: guid(n),
  type: 'app.notice',
  tone: 'info',
  title: `Notice ${n}`,
  text: `Something happened ${n}.`,
  link: `/inbox/${n}`,
  locale: 'en',
  createdAt: `2026-12-0${n}T08:00:00Z`,
  read: false,
  ...extra,
});
const settings = {
  digest: { enabled: true, hour: 8, weekday: 1 },
  types: [
    { type: 'app.comment', category: 'work', mandatory: false, channels: { inApp: 'on', mail: 'immediate' } },
    { type: 'tasselli.security.signed-in', category: null, mandatory: true, channels: { inApp: 'on', mail: 'off' } },
  ],
};

async function open(page: Page, count: { unread: number; capped: boolean }, query = '', more: Parameters<typeof bff>[1] = {}) {
  const seen = await bff(page, {
    'GET /state': { body: authenticated() },
    'GET /notifications/unread': () => ({ body: count }),
    'GET /notifications': { body: { items: [item(2), item(1, { read: true })], unread: 1, unreadCapped: false, nextAfter: null } },
    'GET /notifications/scopes': { body: { scopes: [{ scope: 'team:1', label: 'Team one' }] } },
    'GET /notifications/preferences': { body: settings },
    [`POST /notifications/${guid(2)}/read`]: { status: 204 },
    'PUT /notifications/preferences/app.comment': { status: 204 },
    'PUT /notifications/preferences/digest': { status: 204 },
    ...more,
  });
  await page.goto(`/ceremonies.html?scene=notifications${query}`);
  return seen;
}

test('the bell names its count, opens the inbox below it, takes Tab inside and gives focus back on Escape', async ({ page }) => {
  await open(page, { unread: 1, capped: false });
  const bell = page.getByRole('button', { name: 'Notifications, 1 unread' });
  await expect(bell).toBeVisible();
  await expect(bell).toHaveAttribute('aria-expanded', 'false');
  await bell.focus();
  await page.keyboard.press('Enter');
  await expect(bell).toHaveAttribute('aria-expanded', 'true');
  const inbox = page.getByRole('region', { name: 'Notifications' });
  await expect(inbox.getByRole('listitem')).toHaveCount(2);
  const [button, panel] = [await bell.boundingBox(), await inbox.boundingBox()];
  expect(panel!.y).toBeGreaterThan(button!.y + button!.height - 1);
  await page.keyboard.press('Tab');
  await expect(inbox.getByRole('button', { name: 'Mark all as read' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bell).toHaveAttribute('aria-expanded', 'false');
  await expect(bell).toBeFocused();
  await expect(inbox).toHaveCount(0);
});

test('a press outside closes the inbox, and marking an item read posts it through the client', async ({ page }) => {
  const seen = await open(page, { unread: 1, capped: false });
  const bell = page.getByRole('button', { name: /^Notifications/ });
  await bell.click();
  const inbox = page.getByRole('region', { name: 'Notifications' });
  await inbox.getByRole('button', { name: /^Mark .*Notice 2.* as read$/ }).click();
  await expect(inbox.getByRole('status')).toHaveText('Marked as read.');
  expect(seen.filter((call) => call.method === 'POST').map((call) => call.path)).toEqual([`/notifications/${guid(2)}/read`]);
  await page.mouse.click(5, 400);
  await expect(bell).toHaveAttribute('aria-expanded', 'false');
});

test('removing an item from the keyboard moves focus to the next one, and a mandatory one comes back to be read first', async ({ page }) => {
  const removed = `/notifications/${guid(1)}/remove`;
  const seen = await open(page, { unread: 1, capped: false }, '&removable', {
    'GET /notifications': (_body, calls) => ({ body: { items: [item(2), item(1, { read: true })].slice(0, calls.some((call) => call.path === removed) ? 1 : 2), unread: 1, unreadCapped: false, nextAfter: null } }),
    [`POST /notifications/${guid(2)}/remove`]: refusal('Notifications.Mandatory'),
    [`POST ${removed}`]: { status: 204 },
  });
  const bell = page.getByRole('button', { name: /^Notifications/ });
  await bell.click();
  const inbox = page.getByRole('region', { name: 'Notifications' });
  const items = inbox.getByRole('listitem');
  await inbox.getByRole('button', { name: /^Remove .*Notice 2/ }).press('Enter');
  const reason = 'This notification is required: read it first, then remove it.';
  await expect(inbox.getByRole('alert')).toHaveText(reason);
  await expect(items.first().getByText(reason)).toBeVisible();
  expect((await inbox.getByRole('alert').boundingBox())!.width).toBeLessThanOrEqual(1);
  await expect(items).toHaveCount(2);
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(inbox.getByRole('button', { name: /^Mark .*Notice 2.* as read$/ })).toBeFocused();
  await inbox.getByRole('button', { name: /^Remove .*Notice 1/ }).press('Space');
  await expect(inbox.getByRole('status')).toHaveText('Notification removed.');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toBeFocused();
  expect(seen.filter((call) => call.method === 'POST').map((call) => call.path)).toEqual([`/notifications/${guid(2)}/remove`, removed]);
  await page.keyboard.press('Escape');
  await expect(bell).toBeFocused();
});

test('the two buttons of an item stay inside a narrow screen, large enough for a finger', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page, { unread: 1, capped: false }, '&removable');
  await page.getByRole('button', { name: /^Notifications/ }).click();
  const inbox = page.getByRole('region', { name: 'Notifications' });
  const edge = (await inbox.boundingBox())!;
  const panel = (await page.locator('.kit-bell__panel').boundingBox())!;
  expect(panel.x).toBeGreaterThanOrEqual(0);
  expect(panel.x + panel.width).toBeLessThanOrEqual(320);
  for (const name of [/^Mark .*Notice 2/, /^Remove .*Notice 2/, /^Remove .*Notice 1/]) {
    const box = (await inbox.getByRole('button', { name }).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(edge.x);
    expect(box.x + box.width).toBeLessThanOrEqual(edge.x + edge.width);
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
  }
});

test('a new count is announced politely, and a capped one reads 999+', async ({ page }) => {
  const count = { unread: 1, capped: false };
  await open(page, count);
  const live = page.locator('.kit-bell__live');
  await expect(live).toHaveAttribute('role', 'status');
  await expect(page.getByRole('button', { name: 'Notifications, 1 unread' })).toBeVisible();
  await expect(live).toHaveText('');
  Object.assign(count, { unread: 999, capped: true });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(live).toHaveText('More than 999 unread notifications');
  const bell = page.getByRole('button', { name: 'Notifications, more than 999 unread' });
  await expect(bell.locator('.kit-bell__badge')).toHaveText('999+');
});

test('the open inbox and the settings stay inside a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page, { unread: 1, capped: false });
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('listitem')).toHaveCount(2);
  await expect(page.getByRole('table')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('with push the settings stay a table on a narrow screen, with room for the email choice', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const [comment, security] = settings.types;
  const types = [{ ...comment, channels: { ...comment!.channels, push: 'on' } }, { ...comment, type: 'app.report-ready' }, { ...security, channels: { ...security!.channels, push: 'on' } }];
  const seen = await open(page, { unread: 0, capped: false }, '', { 'GET /notifications/preferences': { body: { ...settings, types } } });
  const table = page.getByRole('table');
  await expect(table.getByRole('columnheader')).toHaveText(['Notification', 'In the app', 'By email', 'Push']);
  await expect(table.getByRole('row')).toHaveCount(4);
  await expect(table.getByRole('row').nth(3).getByRole('cell')).toHaveText(['On', 'Off', 'On']);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // Fonts differ between systems. Arial, or a font with its widths, is on each of them.
  await page.addStyleTag({ content: ':root, :root * { --kit-font-family: Arial, "Liberation Sans", sans-serif !important; }' });
  const choice = table.getByRole('combobox', { name: 'app.comment by email' });
  const mail = (await choice.boundingBox())!;
  // What the longest choice needs.
  const needed = await choice.evaluate((select) => {
    const copy = select.cloneNode(true) as HTMLElement;
    copy.style.cssText = 'position: absolute; inline-size: max-content; min-inline-size: 0; max-inline-size: none';
    select.after(copy);
    const { width } = copy.getBoundingClientRect();
    copy.remove();
    return width;
  });
  const push = table.getByRole('switch', { name: 'app.comment by push' });
  expect(mail.width).toBeGreaterThanOrEqual(Math.floor(needed));
  expect(mail.x + mail.width).toBeLessThanOrEqual((await push.boundingBox())!.x);
  await push.press('Space');
  await expect.poll(() => seen.filter((call) => call.method === 'PUT')).toEqual([{ method: 'PUT', path: '/notifications/preferences/app.comment', body: { channel: 'push', setting: 'off' } }]);
});

test('the settings save a channel and the digest with PUT through the client, the mandatory row locked', async ({ page }) => {
  const seen = await open(page, { unread: 0, capped: false });
  const table = page.getByRole('table');
  await expect(table.getByRole('row')).toHaveCount(3);
  await expect(table.getByRole('row').nth(2).getByRole('switch')).toHaveCount(0);
  await table.getByRole('switch', { name: 'app.comment in the app' }).press('Space');
  await page.getByRole('combobox', { name: 'Day of the weekly digest' }).selectOption({ label: 'Friday' });
  await expect(page.getByText('Times are in the Europe/Rome time zone.')).toBeVisible();
  await expect.poll(() => seen.filter((call) => call.method === 'PUT').length).toBe(2);
  expect(seen.filter((call) => call.method === 'PUT')).toEqual([
    { method: 'PUT', path: '/notifications/preferences/app.comment', body: { channel: 'inApp', setting: 'off' } },
    { method: 'PUT', path: '/notifications/preferences/digest', body: { enabled: true, hour: 8, weekday: 5 } },
  ]);
  await expect(page.getByText('Saved.')).toBeVisible();
});
