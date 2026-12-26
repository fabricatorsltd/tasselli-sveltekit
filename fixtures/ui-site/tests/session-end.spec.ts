import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const minute = 60_000;
const start = Date.parse('2026-12-26T10:00:00.000Z');
const ada = '0f8fad5b-d9cb-469f-a165-70867728950e';

// The host of one browser: its clock is the one of the page's plus `ahead`, and every page of the context asks it.
async function host(context: BrowserContext, { minutes = 60, ahead = 0, older = false } = {}) {
  const at = { now: start, session: { id: 's1', userId: ada } as { id: string; userId: string } | null, endsAt: start + ahead + minutes * minute, reads: [] as string[] };
  await context.route('**/api/state*', (route) => {
    at.reads.push(new URL(route.request().url()).search);
    const { session } = at;
    const end = older ? {} : { endsAt: new Date(at.endsAt).toISOString() };
    const clock = older ? {} : { serverTime: new Date(at.now + ahead).toISOString() };
    return route.fulfill({ json: session ? { status: 'authenticated', csrf: 'c', binding: session.id, identity: { userId: session.userId, session: { id: session.id, assurance: 'primary', ...end }, ...clock } } : { status: 'anonymous', csrf: 'c' } });
  });
  await context.route('**/sign-in', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Sign in</title>' }));
  await context.addInitScript(() => {
    const ask = window.fetch;
    const counter = Object.assign(window, { asking: 0 });
    window.fetch = (...request) => {
      counter.asking += 1;
      return ask(...request).finally(() => setTimeout(() => (counter.asking -= 1)));
    };
  });
  // One clock for every page of the browser, standing until a test moves it.
  await context.clock.install({ time: start });
  await context.clock.pauseAt(start);
  const pages: Page[] = [];
  return Object.assign(at, {
    async open(query = '') {
      const page = await context.newPage();
      await page.goto(`/session-end.html${query}`);
      pages.push(page);
      await expect(page.getByTestId('last')).toBeVisible();
      return page;
    },
    async pass(ms: number) {
      // Second by second at the end, where the tests put what they wait for.
      for (let rest = ms, step; rest > 0; rest -= step) {
        step = rest > 5_000 ? Math.min(rest - 5_000, 20_000) : Math.min(rest, 1_000);
        at.now += step;
        await context.clock.runFor(step);
        // A read started: its answer comes in real time, while the clock of the pages stands.
        for (const page of pages) if (await page.evaluate(() => (window as unknown as { asking: number }).asking > 0)) await settle();
      }
      await settle();
    },
  });
  async function settle() {
    // The answers arrive in real time; what they start runs on the clock of the page.
    for (let turn = 0; turn < 3; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      at.now += 100;
      await context.clock.runFor(100);
    }
  }
}

const notice = (page: Page) => page.getByRole('region', { name: 'End of the session' });
const live = (page: Page, role: 'status' | 'alert') => page.locator(`[data-session-end] > [role="${role}"]`);

test('warns twice and says the end, never moves the focus and keeps what was written', async ({ context }) => {
  const app = await host(context, { minutes: 12, ahead: 5 * 60 * minute });
  const page = await app.open();
  const field = page.getByLabel('Message');
  await field.pressSequentially('Dear Ada');
  // The regions are in the page, empty, before anything is said.
  await expect(live(page, 'status')).toHaveText('');
  await expect(live(page, 'alert')).toHaveText('');
  await expect(notice(page)).toHaveCount(0);

  await app.pass(2 * minute);
  await expect(notice(page)).toContainText('Your session ends in 10 minutes.');
  await expect(live(page, 'status')).toContainText('Your session ends in 10 minutes.');
  await expect(live(page, 'alert')).toHaveText('');
  await app.pass(3 * minute);
  await expect(notice(page)).toContainText(/Your session ends in [67] minutes\./);
  await expect(live(page, 'status')).toHaveText('');

  await app.pass(5 * minute);
  await expect(live(page, 'alert')).toContainText('Your session ends in');
  await app.pass(minute);
  await expect(notice(page)).toContainText('ends in less than a minute.');
  await app.pass(minute);
  await expect(notice(page)).toContainText('Your session has ended.');
  await expect(live(page, 'alert')).toContainText('Your session has ended.');
  await expect(page.getByTestId('ends')).toHaveText('time');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('Dear Ada');
  expect(page.url()).toContain('/session-end.html');
  // The first read is of a page that knows nothing yet: it does not renew the session either.
  expect(new Set(app.reads)).toEqual(new Set(['?renew=false']));
  const before = app.reads.length;
  await app.pass(10 * minute);
  expect(app.reads.length).toBe(before);
});

// What a screen reader is told: each text put in a live region, and each region put in the page with a text in it.
const listen = (page: Page) =>
  page.evaluate(() => {
    const heard: string[] = [];
    Object.assign(window, { heard });
    new MutationObserver((changes) => {
      for (const { target, addedNodes } of changes) {
        const told = new Set<Element>();
        const region = (target instanceof Element ? target : target.parentElement)?.closest('[data-session-end] > [role]');
        if (region) told.add(region);
        for (const node of addedNodes) if (node instanceof Element) for (const inside of node.querySelectorAll('[data-session-end] > [role], :scope[data-session-end] > [role]')) told.add(inside);
        for (const one of told) if (one.isConnected && one.textContent) heard.push(`${one.getAttribute('role')}: ${one.textContent}`);
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
const heard = (page: Page) => page.evaluate(() => (window as unknown as { heard: string[] }).heard);

test('says each stage once', async ({ context }) => {
  const app = await host(context, { minutes: 11 });
  const page = await app.open();
  await listen(page);
  await app.pass(minute + 1_000);
  await app.pass(8 * minute - 10_000);
  for (let second = 0; second < 12; second += 1) await app.pass(1_000);
  await app.pass(2 * minute + 3_000);
  const all = await heard(page);
  expect(all).toHaveLength(3);
  expect(all[0]).toMatch(/^status: Your session ends in 10 minutes/);
  expect(all[1]).toMatch(/^alert: Your session ends in 2 minutes/);
  expect(all[2]).toMatch(/^alert: Your session has ended/);
});

test('does not say a stage again when the notice is closed, moves into a dialog or back', async ({ context }) => {
  const app = await host(context, { minutes: 11 });
  const page = await app.open();
  await listen(page);
  await app.pass(minute + 1_000);
  expect(await heard(page)).toHaveLength(1);
  await expect(live(page, 'status')).not.toHaveText('');
  await page.getByRole('button', { name: 'Open dialog' }).click();
  await expect(page.getByRole('dialog', { name: 'Rename' }).getByRole('region', { name: 'End of the session' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(notice(page)).toBeVisible();
  expect(await heard(page)).toHaveLength(1);

  await app.pass(8 * minute);
  expect(await heard(page)).toHaveLength(2);
  await expect(live(page, 'alert')).not.toHaveText('');
  await notice(page).getByRole('button', { name: 'Close this notice' }).click();
  await expect(notice(page)).toHaveCount(0);
  await expect(live(page, 'alert')).toHaveText('');
  expect(await heard(page)).toHaveLength(2);
});

test('goes from the inner of two dialogs to the outer one, and home from a dialog that is taken away', async ({ context }) => {
  const app = await host(context, { minutes: 11 });
  const page = await app.open();
  await page.getByRole('button', { name: 'Open dialog' }).click();
  await page.getByRole('button', { name: 'Open details' }).click();
  await expect(page.getByRole('textbox', { name: 'Detail' })).toBeFocused();
  await app.pass(minute + 1_000);
  const where = () => page.evaluate(() => document.querySelector('[data-session-end]')!.closest('dialog')?.querySelector('h2')?.textContent);
  await expect.poll(where).toBe('Details');
  await page.keyboard.press('Escape');
  await expect.poll(where).toBe('Rename');
  await expect(notice(page)).toBeVisible();
  await page.getByRole('button', { name: 'Open details' }).click();
  await expect.poll(where).toBe('Details');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect.poll(where).toBe(undefined);

  await page.getByRole('button', { name: 'Open question' }).click();
  await expect.poll(where).toBe('Question');
  // With nothing else to focus, the first focus is on the dialog and not on the notice.
  await expect(page.getByRole('dialog', { name: 'Question' })).toBeFocused();
  await page.getByRole('button', { name: 'Take question away', includeHidden: true }).evaluate((element) => (element as HTMLElement).click());
  await expect.poll(where).toBe(undefined);
  await expect(notice(page)).toBeVisible();
});

for (const size of [{ width: 1000, height: 600 }, { width: 320, height: 256 }]) {
  test(`does not hide the focused field of a long dialog, nor lose the place in it, at ${size.width}x${size.height}`, async ({ context }) => {
    const app = await host(context, { minutes: 11 });
    const page = await app.open();
    await page.setViewportSize(size);
    await page.getByRole('button', { name: 'Open long form' }).click();
    const dialog = page.getByRole('dialog', { name: 'Long form' });
    await expect(page.getByLabel('Field 1', { exact: true })).toBeFocused();
    const last = await page.evaluate(() => {
      const body = document.querySelector('dialog[open] [data-kit-body]')!;
      body.scrollTop = 200;
      const edge = Math.min(body.getBoundingClientRect().bottom, innerHeight);
      const field = [...body.querySelectorAll('input')].findLast((input) => input.getBoundingClientRect().bottom <= edge)!;
      field.focus({ preventScroll: true });
      return field.getBoundingClientRect().bottom;
    });
    expect(last).toBeGreaterThan(0);
    await app.pass(minute + 1_000);
    await expect(dialog.getByRole('region', { name: 'End of the session' })).toHaveCount(1);
    const box = () =>
      page.evaluate(() => {
        const field = document.activeElement!.getBoundingClientRect();
        const body = document.querySelector('dialog[open] [data-kit-body]')!;
        const [inside, around] = [body.getBoundingClientRect(), body.parentElement!.getBoundingClientRect()];
        const [top, bottom] = [Math.max(inside.top, around.top, 0), Math.min(inside.bottom, around.bottom, innerHeight)];
        return { hidden: field.top < top - 1 || field.bottom > bottom + 1, on: document.activeElement!.localName, height: inside.height, scrolled: body.scrollTop, wide: around.right > innerWidth };
      });
    await expect.poll(async () => (await box()).hidden).toBe(false);
    const now = await box();
    expect([now.on, now.wide]).toEqual(['input', false]);
    // Room to read and write in, and the footer can still be reached.
    expect(now.height).toBeGreaterThanOrEqual(80);
    expect(now.scrolled).toBeGreaterThan(100);
    await dialog.getByRole('button', { name: 'Close this notice' }).scrollIntoViewIfNeeded();
    await dialog.getByRole('button', { name: 'Close this notice' }).click();
    await expect(notice(page)).toHaveCount(0);
    expect(await dialog.locator('[data-kit-body]').getAttribute('style')).toBeFalsy();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
  });
}

test('closed by a person who came to it first, it leaves the focus on what follows it', async ({ context }) => {
  const app = await host(context, { minutes: 9 });
  const page = await app.open();
  await app.pass(1_000);
  await notice(page).getByRole('button', { name: 'Close this notice' }).focus();
  await page.keyboard.press('Enter');
  await expect(notice(page)).toHaveCount(0);
  await expect(page.getByLabel('Message')).toBeFocused();
});

test('is in the flow of the page, links the sign-in in a new tab and here, and gives the focus back when closed', async ({ context }) => {
  const app = await host(context, { minutes: 9 });
  const page = await app.open();
  await page.setViewportSize({ width: 320, height: 640 });
  await app.pass(1_000);
  await expect(notice(page)).toBeVisible();
  const field = page.getByLabel('Message');
  const boxes = [await notice(page).boundingBox(), await field.boundingBox()];
  expect(boxes[0]!.y + boxes[0]!.height).toBeLessThanOrEqual(boxes[1]!.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await expect(page.getByRole('link', { name: 'Sign in again in a new tab' })).toHaveAttribute('target', '_blank');
  await expect(page.getByRole('link', { name: 'Sign in here' })).toHaveAccessibleDescription('Signing in here leaves this page: what you have not saved is lost.');
  await field.focus();
  // Not with Tab, which skips buttons in WebKit on macOS by default.
  await notice(page).getByRole('button', { name: 'Close this notice' }).focus();
  await expect(notice(page).getByRole('button', { name: 'Close this notice' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(notice(page)).toHaveCount(0);
  await expect(field).toBeFocused();
  await app.pass(8 * minute);
  await expect(notice(page)).toBeVisible();
});

test('a new sign-in in another tab takes the notice away, and the tabs share their reads', async ({ context }) => {
  const app = await host(context, { minutes: 11 });
  const one = await app.open();
  const two = await app.open();
  await app.pass(1_500);
  const before = app.reads.length;
  await app.pass(minute);
  await expect(notice(one)).toBeVisible();
  await expect(notice(two)).toBeVisible();
  expect(app.reads.length - before).toBe(1);

  app.session = { id: 's2', userId: ada };
  app.endsAt = app.now + 60 * minute;
  const three = await app.open();
  await app.pass(1_000);
  expect(app.reads.length - before).toBe(2);
  await expect(notice(three)).toHaveCount(0);
  await expect(notice(one)).toHaveCount(0);
  await expect(notice(two)).toHaveCount(0);
});

test('while a modal dialog is open the notice is in it, reachable, and goes back when it closes', async ({ context }) => {
  const app = await host(context, { minutes: 11 });
  const page = await app.open();
  await page.getByRole('button', { name: 'Open dialog' }).click();
  await expect(page.getByRole('textbox', { name: 'Name' })).toBeFocused();
  await app.pass(minute + 1_000);
  const dialog = page.getByRole('dialog', { name: 'Rename' });
  await expect(dialog.getByRole('region', { name: 'End of the session' })).toBeVisible();
  await expect(dialog.locator('[role="status"]')).toContainText('Your session ends in');
  await expect(page.getByRole('textbox', { name: 'Name' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Close this notice' }).focus();
  await expect(dialog.getByRole('button', { name: 'Close this notice' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(notice(page)).toBeVisible();
  // A dialog opened later gets it too.
  await page.getByRole('button', { name: 'Open dialog' }).click();
  await expect(dialog.getByRole('region', { name: 'End of the session' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Name' })).toBeFocused();
  // Without the component nothing of it is left, and the rest of the page is.
  await page.getByRole('button', { name: 'Remove notice', includeHidden: true }).evaluate((element) => (element as HTMLElement).click());
  await expect(page.locator('[data-session-end]')).toHaveCount(0);
  await expect(page.getByTestId('last')).toHaveCount(1);
});

test('shows nothing for a host that does not say when the session ends', async ({ context }) => {
  const app = await host(context, { older: true });
  const page = await app.open();
  await expect.poll(() => app.reads.length).toBe(1);
  await context.clock.runFor(65 * minute);
  await expect(notice(page)).toHaveCount(0);
  expect(app.reads).toHaveLength(1);
});

// A page with forms whose session is over, and what the browser posted from it.
async function over(context: BrowserContext, query = '?forms') {
  const posted: string[] = [];
  await context.route(/\/(orders|sign-out|sign-in)(\?|$)/, (route) => {
    const request = route.request();
    posted.push(`${request.method()} ${new URL(request.url()).pathname} ${request.postData() ?? ''}`.trim());
    return route.fulfill({ contentType: 'text/html', body: '<title>Gone</title>' });
  });
  const app = await host(context, { minutes: 1 });
  const page = await app.open(query);
  await page.getByLabel('Order').fill('Ten boxes');
  await app.pass(minute + 1_000);
  await expect(notice(page)).toContainText('Your session has ended.');
  return { app, page, posted };
}

test('keeps a form of the browser on the page after the end, and says when it can be sent again', async ({ context }) => {
  const { app, page, posted } = await over(context);
  await page.getByRole('button', { name: 'Close this notice' }).click();
  await expect(notice(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Save order' }).click();
  await app.pass(1_000);
  await expect(notice(page)).toBeInViewport();
  await expect(live(page, 'alert')).toContainText('Your session has ended.');
  await expect(page.getByLabel('Order')).toHaveValue('Ten boxes');
  await page.getByLabel('Order').press('Enter');
  await page.getByRole('button', { name: 'Post from a search' }).click();
  await app.pass(1_000);
  expect(posted).toEqual([]);

  app.session = { id: 's2', userId: ada };
  app.endsAt = app.now + 60 * minute;
  await page.getByRole('button', { name: 'Save order' }).click();
  await app.pass(1_000);
  await expect(notice(page)).toContainText('You are signed in. The form was not sent: send it again.');
  await expect(live(page, 'alert')).toContainText('The form was not sent');
  await expect(notice(page).getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save order' })).toBeFocused();
  expect(posted).toEqual([]);
  await page.getByRole('button', { name: 'Save order' }).click();
  await expect(page).toHaveTitle('Gone');
  expect(posted).toEqual(['POST /orders action=Ten+boxes&kind=draft']);
});

test('gives the focus back when its links go and it stays to say that a form was not sent', async ({ context }) => {
  const { app, page } = await over(context, '?forms');
  await page.getByRole('button', { name: 'Save order' }).click();
  await app.pass(3_000);
  await notice(page).getByRole('link', { name: 'Sign in again in a new tab' }).focus();
  app.session = { id: 's2', userId: ada };
  app.endsAt = app.now + 60 * minute;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await app.pass(1_000);
  await expect(notice(page)).toContainText('The form was not sent');
  await expect(page.getByRole('button', { name: 'Save order' })).toBeFocused();
});

test('keeps the form of a person from being sent under another one', async ({ context }) => {
  const { app, page, posted } = await over(context);
  app.session = { id: 's2', userId: '7c9e6679-7425-40de-944b-e07fc1f90ae7' };
  app.endsAt = app.now + 60 * minute;
  for (let press = 0; press < 2; press += 1) {
    await page.getByRole('button', { name: 'Save order' }).click();
    await app.pass(1_000);
    await expect(notice(page)).toContainText('Another person has signed in');
  }
  await expect(page.getByLabel('Order')).toHaveValue('Ten boxes');
  expect(posted).toEqual([]);
});

test('leaves alone the forms that a script handles, that sign in or out, or that only read', async ({ context }) => {
  const { app, page, posted } = await over(context);
  await page.getByRole('button', { name: 'Save by script' }).click();
  await expect(page.getByTestId('handled')).toHaveText('1');
  for (const [name, sent] of [['Sign in natively', 'POST /sign-in'], ['Sign out', 'POST /sign-out'], ['Search', 'GET /orders']] as const) {
    await expect(notice(page)).toContainText('Your session has ended.');
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page).toHaveTitle('Gone');
    expect(posted.splice(0)).toEqual([sent]);
    // Loaded again, the page finds out by itself that the session is over still.
    await page.goBack();
    await app.pass(1_000);
  }
});

test('holds no form when the page says so', async ({ context }) => {
  const { page, posted } = await over(context, '?forms&free');
  await page.getByRole('button', { name: 'Save order' }).click();
  await expect(page).toHaveTitle('Gone');
  expect(posted).toEqual(['POST /orders action=Ten+boxes&kind=draft']);
});

test('speaks Italian from the catalog', async ({ context }) => {
  const app = await host(context, { minutes: 9 });
  const page = await app.open('?it');
  await app.pass(1_000);
  await expect(page.getByRole('region', { name: 'Fine della sessione' })).toContainText(/La sessione termina tra [89] minuti\./);
});
