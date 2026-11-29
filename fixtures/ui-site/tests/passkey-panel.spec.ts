import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { anonymous, authenticated, bff, refusal, type Seen } from './ceremonies.js';

// The shipped SecurityPanel against Chromium's virtual authenticator (WebAuthn over CDP): a real
// navigator.credentials.create with the options the BFF hands out. WebAuthn needs a domain as its relying party, so
// the page is opened on localhost.

async function authenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { credentials: async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length };
}

const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64url');
const options = (expiresInMs: number) => ({
  publicKey: {
    challenge: b64(Array.from({ length: 32 }, (_, index) => index)),
    rp: { name: 'Fixture' },
    user: { id: b64([1, 2, 3, 4]), name: 'person@example.test', displayName: 'Person' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    timeout: 30_000,
  },
  expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
});

async function panel(page: Page, setup: { expiresInMs?: number; state?: () => unknown; refuseFirstCreate?: boolean }) {
  const begins: number[] = [];
  const seen = await bff(page, {
    'GET /state': () => ({ body: setup.state ? setup.state() : authenticated() }),
    'GET /factors': { body: { state: null, value: [] } },
    'POST /factors/passkeys/enrollment': () => (begins.push(1) === 1 ? refusal('Bff.StepUpRequired') : { body: { state: null, value: options(setup.expiresInMs ?? 300_000) } }),
    'POST /reauthentication/password': { body: { state: null } },
    'POST /factors/passkeys/enrollment/complete': { body: { state: null, value: {} } },
    'POST /cancel': { body: { state: null } },
  });
  if (setup.refuseFirstCreate) {
    // The browser refuses the automatic attempt for lack of the person's own press, as Safari and iOS do after a dialog.
    await page.addInitScript(() => {
      const real = navigator.credentials.create.bind(navigator.credentials);
      let first = true;
      navigator.credentials.create = (init?: CredentialCreationOptions) => {
        if (first) {
          first = false;
          return Promise.reject(new DOMException('A user gesture is required.', 'NotAllowedError'));
        }
        return real(init);
      };
    });
  }
  await page.goto(`http://localhost:${process.env.FIXTURE_UI_PORT ?? 41732}/ceremonies.html?scene=security`);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await page.locator('form').getByRole('button', { name: 'Add a passkey' }).click();
  const dialog = page.getByRole('dialog', { name: 'Verify your identity' });
  await dialog.getByLabel('Password').fill('right');
  await dialog.getByLabel('Password').press('Enter');
  await expect(dialog).toBeHidden();
  return { seen, begins };
}

const count = (seen: Seen[], path: string) => seen.filter((call) => call.path === path).length;

test('after the step-up the panel creates the passkey by itself once and completes, with no second press or begin', async ({ page }) => {
  const virtual = await authenticator(page);
  const { seen } = await panel(page, {});
  await expect(page.getByText('The passkey was added.')).toBeVisible();
  expect(await virtual.credentials()).toBe(1);
  expect(count(seen, '/factors/passkeys/enrollment')).toBe(2);
  expect(count(seen, '/factors/passkeys/enrollment/complete')).toBe(1);
  await expect(page.getByRole('button', { name: 'Create the passkey' })).toHaveCount(0);
});

test('when the browser wants a press, the button reuses the options: no extra begin, one credential, one completion', async ({ page }) => {
  const virtual = await authenticator(page);
  const { seen } = await panel(page, { refuseFirstCreate: true });
  const press = page.getByRole('button', { name: 'Create the passkey' });
  await expect(press).toBeVisible();
  expect(await virtual.credentials()).toBe(0);
  await press.click();
  await expect(page.getByText('The passkey was added.')).toBeVisible();
  expect(await virtual.credentials()).toBe(1);
  expect(count(seen, '/factors/passkeys/enrollment')).toBe(2);
  expect(count(seen, '/factors/passkeys/enrollment/complete')).toBe(1);
});

test('held options that expire leave the mounted panel by themselves, and nothing completes', async ({ page }) => {
  const virtual = await authenticator(page);
  // Usable for a press while at least the ceremony time (30 s plus the 5 s margin) is left: about three seconds here.
  const { seen } = await panel(page, { refuseFirstCreate: true, expiresInMs: 38_000 });
  await expect(page.getByRole('button', { name: 'Create the passkey' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create the passkey' })).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText('This step expired. Start again.')).toBeVisible();
  expect(count(seen, '/cancel')).toBe(1);
  expect(seen.find((call) => call.path === '/cancel')?.body, 'the expiry cancel names the session and binding that began it').toEqual({ session: 's1', binding: 'binding-1' });
  expect(count(seen, '/factors/passkeys/enrollment/complete')).toBe(0);
  expect(count(seen, '/factors/passkeys/enrollment')).toBe(2);
  expect(await virtual.credentials()).toBe(0);
});

test('a sign-out elsewhere in the browser clears held options from the mounted panel, and nothing completes', async ({ page }) => {
  const virtual = await authenticator(page);
  let signedIn = true;
  const { seen } = await panel(page, { refuseFirstCreate: true, state: () => (signedIn ? authenticated() : anonymous()) });
  const press = page.getByRole('button', { name: 'Create the passkey' });
  await expect(press).toBeVisible();
  signedIn = false;
  // The panel notices on its own (it rereads the state while options wait), without a remount.
  await expect(press).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText('This step expired. Start again.')).toBeVisible();
  expect(count(seen, '/factors/passkeys/enrollment/complete')).toBe(0);
  expect(await virtual.credentials()).toBe(0);
});

test('a press after a session change fails closed before the browser ceremony', async ({ page }) => {
  const virtual = await authenticator(page);
  let session = 's1';
  const { seen } = await panel(page, { refuseFirstCreate: true, state: () => authenticated({ session: { id: session, assurance: 'primary', authenticatedAt: '2026-01-01T00:00:00Z', absoluteExpiresAt: '2026-02-01T00:00:00Z', restriction: null, elevation: null } }) });
  const press = page.getByRole('button', { name: 'Create the passkey' });
  await expect(press).toBeVisible();
  session = 's2';
  await press.click();
  await expect(press).toHaveCount(0);
  await expect(page.getByText('This step expired. Start again.')).toBeVisible();
  expect(count(seen, '/factors/passkeys/enrollment/complete')).toBe(0);
  expect(await virtual.credentials()).toBe(0);
});

test('a tab that notices another tab signed in again drops its own options without cancelling the new session\'s work', async ({ context }) => {
  // One browser, two tabs, one BFF context: the server below is shared, as the sealed context is.
  let session = 's1';
  let newSessionPending = false;
  const seen: Seen[] = [];
  let begins = 0;
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api/, '');
    seen.push({ method: request.method(), path, body: undefined });
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const state = () => authenticated({ session: { id: session, assurance: 'primary', authenticatedAt: '2026-01-01T00:00:00Z', absoluteExpiresAt: '2026-02-01T00:00:00Z', restriction: null, elevation: null } });
    if (path === '/state') return json(state());
    if (path === '/factors') return json({ state: null, value: [] });
    if (path === '/factors/passkeys/enrollment') return ++begins === 1 ? json({ code: 'Bff.StepUpRequired', source: 'bff' }, 409) : json({ state: null, value: options(300_000) });
    if (path === '/reauthentication/password') return json({ state: null });
    if (path === '/cancel') {
      newSessionPending = false;
      return json({ state: state() });
    }
    return json({ code: 'Test.Unexpected' }, 500);
  });
  const first = await context.newPage();
  await authenticator(first);
  await first.addInitScript(() => {
    const real = navigator.credentials.create.bind(navigator.credentials);
    let refused = false;
    navigator.credentials.create = (init?: CredentialCreationOptions) => {
      if (!refused) {
        refused = true;
        return Promise.reject(new DOMException('A user gesture is required.', 'NotAllowedError'));
      }
      return real(init);
    };
  });
  await first.goto(`http://localhost:${process.env.FIXTURE_UI_PORT ?? 41732}/ceremonies.html?scene=security`);
  await first.getByRole('button', { name: 'Add a passkey' }).click();
  await first.locator('form').getByRole('button', { name: 'Add a passkey' }).click();
  const dialog = first.getByRole('dialog', { name: 'Verify your identity' });
  await dialog.getByLabel('Password').fill('right');
  await dialog.getByLabel('Password').press('Enter');
  const press = first.getByRole('button', { name: 'Create the passkey' });
  await expect(press).toBeVisible();

  // The other tab signs in again (a new session) and starts work the BFF holds for it.
  const second = await context.newPage();
  await second.goto(`http://localhost:${process.env.FIXTURE_UI_PORT ?? 41732}/ceremonies.html?scene=security`);
  session = 's2';
  newSessionPending = true;

  await expect(press).toHaveCount(0, { timeout: 10_000 });
  await expect(first.getByText('This step expired. Start again.')).toBeVisible();
  await first.waitForTimeout(500);
  expect(seen.filter((call) => call.path === '/cancel')).toHaveLength(0);
  expect(newSessionPending, 'the new session\'s pending work survives').toBe(true);
  expect(seen.filter((call) => call.path === '/factors/passkeys/enrollment/complete')).toHaveLength(0);
});

// One browser, two tabs, one BFF context, as the sealed context is shared. The server below keeps the contract of
// `/cancel`: a cancel naming a session and a binding drops the held work only while both are current, a session without
// a binding is refused, and one naming none drops it as before. `held` is whose work the BFF holds now.
async function sharedBff(context: BrowserContext) {
  const world = { session: 's1' as string | undefined, binding: 'binding-1', held: undefined as string | undefined, cancels: [] as unknown[], completes: 0, begins: 0 };
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api/, '');
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const state = () => (world.session === undefined ? anonymous() : authenticated({ session: { id: world.session, assurance: 'primary', authenticatedAt: '2026-01-01T00:00:00Z', absoluteExpiresAt: '2026-02-01T00:00:00Z', restriction: null, elevation: null } }, world.binding));
    if (path === '/state') return json(state());
    if (path === '/factors') return json({ state: null, value: [] });
    if (path === '/factors/passkeys/enrollment') {
      if (++world.begins === 1) return json({ code: 'Bff.StepUpRequired', source: 'bff' }, 409);
      world.held = world.session;
      return json({ state: null, value: options(300_000) });
    }
    if (path === '/reauthentication/password') return json({ state: null });
    if (path === '/factors/passkeys/enrollment/complete') return (world.completes++, json({ state: null, value: {} }));
    if (path === '/cancel') {
      const text = request.postData();
      const body = text ? (JSON.parse(text) as { session?: string; binding?: string }) : {};
      world.cancels.push(body);
      if (body.session !== undefined && body.binding === undefined) return json({ code: 'Bff.InvalidInput', source: 'bff' }, 400);
      if (body.session === undefined || (world.session !== undefined && body.session === world.session && body.binding === world.binding)) world.held = undefined;
      return json({ state: state() });
    }
    return json({ code: 'Test.Unexpected' }, 500);
  });
  return world;
}

// Opens the panel in a new tab and holds passkey options for a press after a real step-up.
async function holdOptions(context: BrowserContext) {
  const page = await context.newPage();
  await authenticator(page);
  await page.addInitScript(() => {
    const real = navigator.credentials.create.bind(navigator.credentials);
    let refused = false;
    navigator.credentials.create = (init?: CredentialCreationOptions) => {
      if (!refused) {
        refused = true;
        return Promise.reject(new DOMException('A user gesture is required.', 'NotAllowedError'));
      }
      return real(init);
    };
  });
  await page.goto(`http://localhost:${process.env.FIXTURE_UI_PORT ?? 41732}/ceremonies.html?scene=security`);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await page.locator('form').getByRole('button', { name: 'Add a passkey' }).click();
  const dialog = page.getByRole('dialog', { name: 'Verify your identity' });
  await dialog.getByLabel('Password').fill('right');
  await dialog.getByLabel('Password').press('Enter');
  await expect(page.getByRole('button', { name: 'Create the passkey' })).toBeVisible();
  return page;
}

async function end(page: Page, ending: 'Cancel' | 'unmount') {
  if (ending === 'Cancel') await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  else await page.getByRole('button', { name: 'Close the panel' }).click();
  await expect(page.getByRole('button', { name: 'Create the passkey' })).toHaveCount(0);
}

for (const ending of ['Cancel', 'unmount'] as const) {
  test(`a same-session ${ending} still drops the enrollment the BFF holds`, async ({ context }) => {
    const world = await sharedBff(context);
    const page = await holdOptions(context);
    expect(world.held).toBe('s1');
    await end(page, ending);
    await expect.poll(() => world.cancels).toEqual([{ session: 's1', binding: 'binding-1' }]);
    expect(world.held, 'the enrollment is dropped').toBeUndefined();
    expect(world.completes).toBe(0);
  });

  for (const change of ['another sign-in', 'a sign-out'] as const) {
    test(`a stale tab's ${ending} right after ${change} elsewhere, before it notices, leaves the new session's work`, async ({ context }) => {
      const world = await sharedBff(context);
      const page = await holdOptions(context);
      // The other tab changes the session and starts work the BFF holds for it; the stale tab acts inside its
      // detection window (it rereads the state every five seconds while options wait).
      const other = await context.newPage();
      await other.goto(`http://localhost:${process.env.FIXTURE_UI_PORT ?? 41732}/ceremonies.html?scene=security`);
      world.session = change === 'another sign-in' ? 's2' : undefined;
      world.held = change === 'another sign-in' ? 's2' : 'pending sign-in';
      await end(page, ending);
      await expect.poll(() => world.cancels.length).toBe(1);
      expect(world.held, "the new session's work survives").toBe(change === 'another sign-in' ? 's2' : 'pending sign-in');
      expect(world.cancels).toEqual([{ session: 's1', binding: 'binding-1' }]);
      expect(world.completes).toBe(0);
    });
  }

  test(`a stale tab's ${ending} after the binding changed under the same session leaves the work held under the new binding`, async ({ context }) => {
    const world = await sharedBff(context);
    const page = await holdOptions(context);
    world.binding = 'binding-2';
    world.held = 's1 under binding-2';
    await end(page, ending);
    await expect.poll(() => world.cancels.length).toBe(1);
    expect(world.cancels).toEqual([{ session: 's1', binding: 'binding-1' }]);
    expect(world.held, 'the work held under the new binding survives').toBe('s1 under binding-2');
    expect(world.completes).toBe(0);
  });
}
