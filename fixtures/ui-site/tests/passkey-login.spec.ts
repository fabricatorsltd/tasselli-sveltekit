import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { anonymous, authenticated, bff, type Seen } from './ceremonies.js';

// Passkey sign-in in Chromium with its virtual authenticator (WebAuthn over CDP) and synthetic credentials: one
// discoverable (resident), one the browser cannot list by itself (non-resident), as an older enrollment may have made.
// The BFF below hands out the options a product route would and checks each assertion as a backend does: the challenge
// it issued, the page's origin, the relying party hash, the user presence flag and the signature of the credential.

const rpId = 'localhost';
const page = (scene: string) => `http://localhost:${process.env.FIXTURE_UI_PORT ?? 41732}/ceremonies.html?scene=${scene}`;
const b64 = (bytes: Uint8Array | Buffer) => Buffer.from(bytes).toString('base64url');

interface Synthetic {
  id: string;
  resident: boolean;
  publicKey: KeyObject;
}

// `present` is whether the person touches the authenticator at once; `touch()` does it later.
async function authenticator(target: Page, credentials: Array<{ resident: boolean }>, present = true): Promise<Synthetic[] & { touch(): Promise<void> }> {
  const cdp = await target.context().newCDPSession(target);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: present },
  });
  const made: Synthetic[] = [];
  for (const [index, { resident }] of credentials.entries()) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const id = randomBytes(16);
    await cdp.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: id.toString('base64'),
        isResidentCredential: resident,
        rpId,
        privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        signCount: 0,
        ...(resident ? { userHandle: Buffer.from(`person-${index}`).toString('base64') } : {}),
      },
    });
    made.push({ id: b64(id), resident, publicKey: createPublicKey(publicKey.export({ format: 'pem', type: 'spki' })) });
  }
  return Object.assign(made, {
    touch: async () => void (await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: true })),
  });
}

// A product-like BFF: discoverable options from `/login/passkey`, and from `/login/passkey/identifier` options whose
// allowCredentials list the credentials of the person named (`ada`); nobody else has any.
function signInBff(target: Page, credentials: Synthetic[]) {
  const issued = new Map<string, string>();
  const verified: Array<{ path: string; credential: string }> = [];
  let signedIn = false;
  const options = (path: string, allow?: Synthetic[]) => {
    const challenge = b64(randomBytes(32));
    issued.set(path, challenge);
    return {
      state: null,
      value: {
        publicKey: { challenge, rpId, timeout: 4000, userVerification: 'preferred', ...(allow ? { allowCredentials: allow.map((item) => ({ type: 'public-key', id: item.id })) } : {}) },
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    };
  };
  const check = (path: string, body: { credential?: { id?: string; response?: Record<string, string> } }) => {
    const challenge = issued.get(path);
    issued.delete(path);
    const found = credentials.find((item) => item.id === body.credential?.id);
    const response = body.credential?.response;
    if (!challenge || !found || !response) return false;
    const clientData = JSON.parse(Buffer.from(response.clientDataJSON!, 'base64url').toString('utf8')) as { type: string; challenge: string; origin: string };
    const authData = Buffer.from(response.authenticatorData!, 'base64url');
    const rpHash = createHash('sha256').update(rpId).digest();
    const signed = Buffer.concat([authData, createHash('sha256').update(Buffer.from(response.clientDataJSON!, 'base64url')).digest()]);
    return (
      clientData.type === 'webauthn.get' &&
      clientData.challenge === challenge &&
      clientData.origin === new URL(page('auth')).origin &&
      authData.subarray(0, 32).equals(rpHash) &&
      (authData[32]! & 1) === 1 &&
      verify('sha256', signed, found.publicKey, Buffer.from(response.signature!, 'base64url'))
    );
  };
  const complete = (path: string) => (body: { credential?: { id?: string; response?: Record<string, string> } }) => {
    if (!check(path, body)) return { status: 400, body: { code: 'Authentication.InvalidProof', source: 'backend' } };
    verified.push({ path, credential: body.credential!.id! });
    signedIn = true;
    return { body: { state: authenticated(), value: { status: 'signedIn' } } };
  };
  const seen = bff(target, {
    'GET /state': () => ({ body: signedIn ? authenticated() : anonymous() }),
    'POST /login/passkey': () => ({ body: options('/login/passkey') }),
    'POST /login/passkey/complete': complete('/login/passkey'),
    'POST /login/password': (body: { password?: string }) => {
      if (body.password !== 'right') return { status: 401, body: { code: 'Authentication.InvalidCredentials', source: 'backend' } };
      signedIn = true;
      return { body: { state: authenticated(), value: { status: 'signedIn' } } };
    },
    'POST /login/passkey/identifier': (body: { login?: string }) => ({ body: options('/login/passkey/identifier', body.login === 'ada' ? credentials : []) }),
    'POST /login/passkey/identifier/complete': complete('/login/passkey/identifier'),
  });
  return { seen, verified, signOut: () => void (signedIn = false) };
}

const count = (seen: Seen[], path: string) => seen.filter((call) => call.path === path).length;

test('a non-resident passkey signs in from the allow-list once the person names themselves, never discoverably', async ({ page: target }) => {
  const [credential] = await authenticator(target, [{ resident: false }]);
  const { seen: pending, verified } = signInBff(target, [credential!]);
  const seen = await pending;
  await target.goto(page('auth-identifier'));
  const button = target.getByRole('button', { name: 'Sign in with a passkey' });

  // Nothing typed: discoverable options, and the browser has no passkey it can list for this site.
  await button.click();
  await expect(target.getByText('The passkey request was cancelled or timed out.')).toBeVisible({ timeout: 15_000 });
  expect(count(seen, '/login/passkey/complete')).toBe(0);

  await target.getByLabel('Username or email').fill('ada');
  await button.click();
  await expect(target.getByTestId('result')).toHaveText('signed-in');
  expect(seen.find((call) => call.path === '/login/passkey/identifier')?.body).toEqual({ login: 'ada' });
  expect(verified).toEqual([{ path: '/login/passkey/identifier', credential: credential!.id }]);
});

test('a resident passkey still signs in discoverably with the field empty, and from the allow-list when named', async ({ page: target }) => {
  const [credential] = await authenticator(target, [{ resident: true }]);
  const { seen: pending, verified, signOut } = signInBff(target, [credential!]);
  const seen = await pending;
  await target.goto(page('auth-identifier'));
  await target.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(target.getByTestId('result')).toHaveText('signed-in');
  expect(count(seen, '/login/passkey/identifier')).toBe(0);
  expect(verified).toEqual([{ path: '/login/passkey', credential: credential!.id }]);

  signOut();
  await target.reload();
  await target.getByLabel('Username or email').fill('ada');
  await target.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(target.getByTestId('result')).toHaveText('signed-in');
  expect(verified.at(-1)).toEqual({ path: '/login/passkey/identifier', credential: credential!.id });
});

// The begin answers an empty allowCredentials for an unknown login, which WebAuthn reads as a discoverable request: a
// non-resident passkey cannot answer it (a resident one could, and the backend would still refuse it for that subject).
test('an empty allow-list for an unknown login offers no non-resident passkey, and nothing completes', async ({ page: target }) => {
  const [credential] = await authenticator(target, [{ resident: false }]);
  const { seen: pending } = signInBff(target, [credential!]);
  const seen = await pending;
  await target.goto(page('auth-identifier'));
  await target.getByLabel('Username or email').fill('grace');
  await target.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(target.getByText('The passkey request was cancelled or timed out.')).toBeVisible({ timeout: 15_000 });
  expect(count(seen, '/login/passkey/identifier/complete')).toBe(0);
});

// The browser's autofill list is not part of the page, so a spec cannot open it: the virtual authenticator picks for
// the person as soon as it may.
test('a passkey offered in the autofill of the login field signs in with no button pressed', async ({ page: target }) => {
  const [credential] = await authenticator(target, [{ resident: true }]);
  const { seen: pending, verified } = signInBff(target, [credential!]);
  const seen = await pending;
  await target.goto(page('auth-autofill'));
  await expect(target.getByTestId('result')).toHaveText('signed-in');
  expect(verified).toEqual([{ path: '/login/passkey', credential: credential!.id }]);
  expect(count(seen, '/login/passkey')).toBe(1);
});

test('the passkey button works while the autofill waits', async ({ page: target }) => {
  const key = await authenticator(target, [{ resident: true }], false);
  const { seen: pending, verified } = signInBff(target, key);
  const seen = await pending;
  await target.goto(page('auth-autofill'));
  await expect(target.getByLabel('Username or email')).toHaveAttribute('autocomplete', 'username webauthn');
  await expect.poll(() => count(seen, '/login/passkey')).toBe(1);
  await target.waitForTimeout(500);

  await target.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect.poll(() => count(seen, '/login/passkey')).toBe(2);
  await key.touch();
  await expect(target.getByTestId('result')).toHaveText('signed-in');
  expect(verified).toEqual([{ path: '/login/passkey', credential: key[0]!.id }]);
});

test('a wrong password offers the passkeys again, and the right one signs in over the waiting request', async ({ page: target }) => {
  const key = await authenticator(target, [{ resident: true }], false);
  const { seen: pending, verified } = signInBff(target, key);
  const seen = await pending;
  await target.goto(page('auth-autofill'));
  await expect.poll(() => count(seen, '/login/passkey')).toBe(1);

  await target.getByLabel('Username or email').fill('ada');
  await target.getByLabel('Password', { exact: true }).fill('wrong');
  await target.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.poll(() => count(seen, '/login/passkey')).toBe(2);

  await target.getByLabel('Password', { exact: true }).fill('right');
  await target.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(target.getByTestId('result')).toHaveText('signed-in');
  expect(verified).toEqual([]);
});

test('no passkey request starts on load without passkeyAutofill', async ({ page: target }) => {
  const [credential] = await authenticator(target, [{ resident: true }]);
  const { seen: pending } = signInBff(target, [credential!]);
  const seen = await pending;
  await target.goto(page('auth-identifier'));
  await expect.poll(() => count(seen, '/state')).toBe(1);
  await target.waitForTimeout(500);
  expect(count(seen, '/login/passkey')).toBe(0);
  await expect(target.getByTestId('result')).toHaveText('none');
});
