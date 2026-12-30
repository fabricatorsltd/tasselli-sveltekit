import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, defineProductContext, namespacedStore, type ContextStore, type KitContext } from './context.ts';
import { AppError } from '../../tasselli-bff/src/internal/app-error.ts';
import { contextLocks } from '../../tasselli-bff/src/internal/context-lock.ts';
import { seal } from '../../tasselli-bff/src/internal/crypto.ts';
import { recordName } from '../../tasselli-bff/src/internal/record-name.ts';
import { memoryContextStore, requestEvent, type TestRequestEvent } from './testing.ts';

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.padEnd(43, '01234'),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

type Drafts = { mine: { userId: string; text: string }[]; theme: string | null };
const drafts = defineProductContext<Drafts>({
  initial: () => ({ mine: [], theme: null }),
  validate: (value) => (value && typeof value === 'object' && Array.isArray((value as Drafts).mine) ? (value as Drafts) : undefined),
  on: {
    // Drafts are scoped to a person and survive sign-out; the theme choice is not and is dropped.
    signOut: (state) => ({ mine: state.mine, theme: null }),
  },
});

function setup(store: ContextStore = memoryContextStore()) {
  const layer = createContextLayer({ config, store, product: drafts });
  return { layer, store };
}

const cookieOf = (event: TestRequestEvent) => event.cookieWrites.filter((write) => write.name === '__Host-app-context').at(-1);

async function rejected(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, AppError);
    return error as AppError;
  }
  assert.fail('expected a rejection');
}

test('a new browser gets an opaque HttpOnly id and a sealed context; the next request reads it back', async () => {
  const { layer, store } = setup();
  const first = requestEvent();
  const csrf = await layer.withContext(first, async (context) => {
    context.product.theme = 'dark';
    return layer.csrfToken(first, context);
  });
  const cookie = cookieOf(first)!;
  assert.match(cookie.value!, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(cookie.options, { path: '/', secure: true, httpOnly: true, sameSite: 'lax', maxAge: 2_592_000 });
  const record = (store as ReturnType<typeof memoryContextStore>).records.get(await recordName(cookie.value!))!;
  assert.notInclude(new TextDecoder().decode(record.sealed), csrf, 'nothing readable in the stored bytes');
  assert.notInclude(new TextDecoder().decode(record.sealed), 'dark');
  const second = requestEvent({ cookies: { '__Host-app-context': cookie.value! } });
  const seen = await layer.withContext(second, async (context) => ({ csrf: await layer.csrfToken(second, context), matches: layer.matchesCsrf(context, csrf), theme: context.product.theme }));
  assert.deepEqual(seen, { csrf, matches: true, theme: 'dark' });
  assert.isUndefined(cookieOf(second), 'an existing id is not set again');
});

test('the context cookie is SameSite=Lax by default, None only on an explicit override, and nothing else', async () => {
  const sameSiteOf = async (options: Parameters<typeof createContextLayer>[0]) => {
    const layer = createContextLayer(options);
    const event = requestEvent();
    await layer.withContext(event, (context) => layer.csrfToken(event, context));
    return cookieOf(event)!.options!;
  };
  const store = memoryContextStore();
  assert.strictEqual((await sameSiteOf({ config, store })).sameSite, 'lax');
  assert.strictEqual((await sameSiteOf({ config, store, contextCookie: {} })).sameSite, 'lax');
  assert.deepEqual(await sameSiteOf({ config, store, contextCookie: { sameSite: 'none' } }), { path: '/', secure: true, httpOnly: true, sameSite: 'none', maxAge: 2_592_000 }, 'still Secure and HttpOnly');
  for (const sameSite of ['strict', 'None', 'LAX', '', null, 1]) {
    assert.throws(() => createContextLayer({ config, store, contextCookie: { sameSite: sameSite as never } }), TypeError, /lax' or 'none/, String(sameSite));
  }
});

test('a record sealed for another id, or changed, is discarded and the browser moves to a new id', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const first = requestEvent();
  await layer.withContext(first, async (context) => {
    context.product.theme = 'dark';
  });
  const victim = cookieOf(first)!.value!;
  const attacker = 'a'.repeat(43);
  await store.write(await recordName(attacker), store.records.get(await recordName(victim))!.sealed, null);
  const original = console.warn;
  console.warn = () => undefined;
  try {
    const replayed = requestEvent({ cookies: { '__Host-app-context': attacker } });
    assert.strictEqual(await layer.withContext(replayed, async (context) => context.product.theme), null, 'the copy does not open under another id');
    const moved = cookieOf(replayed)!.value!;
    assert.notStrictEqual(moved, attacker);
    assert.isFalse(store.records.has(await recordName(attacker)), 'the unreadable record is replaced');
    const record = store.records.get(await recordName(victim))!;
    record.sealed[40] = (record.sealed[40] ?? 0) ^ 1;
    const tampered = requestEvent({ cookies: { '__Host-app-context': victim } });
    assert.strictEqual(await layer.withContext(tampered, async (context) => context.product.theme), null);
  } finally {
    console.warn = original;
  }
});

test('expired contexts and expired ceremony state are dropped on read', async () => {
  const { layer } = setup();
  const first = requestEvent();
  await layer.withContext(first, async (context) => {
    context.stepUp = { token: 't', expiresAt: Date.now() - 1 };
    context.pending = { kind: 'mfa', expiresAt: Date.now() + 60_000 };
    context.receipts = [{ id: 'old', expiresAt: Date.now() - 1 }, { id: 'new', expiresAt: Date.now() + 60_000 }];
    context.cookies.gone = { value: 'x', expiresAt: Date.now() - 1 };
    context.cookies.kept = { value: 'y' };
  });
  const id = cookieOf(first)!.value!;
  const seen = await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => ({
    stepUp: context.stepUp,
    pending: context.pending?.kind,
    receipts: context.receipts?.map((receipt) => receipt.id),
    cookies: Object.keys(context.cookies),
  }));
  assert.deepEqual(seen, { stepUp: undefined, pending: 'mfa', receipts: ['new'], cookies: ['kept'] });
  await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => {
    context.expiresAt = Date.now() - 1;
    context.product.theme = 'dark';
  });
  assert.strictEqual(await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => context.product.theme), null);
});

test('rotation moves the context to a new id and a new CSRF token; the old id opens nothing and the old token is refused', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const first = requestEvent();
  await layer.withContext(first, async (context) => {
    context.product.theme = 'dark';
  });
  const old = cookieOf(first)!.value!;
  const event = requestEvent({ cookies: { '__Host-app-context': old } });
  const [before, rotatedToken] = await layer.withContext(event, async (context) => {
    context.requestSalt = 'salt';
    const csrf = await layer.csrfToken(event, context);
    layer.rotateContext(event, context);
    assert.isUndefined(context.requestSalt, 'digests keyed by the old context do not carry over');
    return [csrf, await layer.csrfToken(event, context)];
  });
  assert.notStrictEqual(rotatedToken, before);
  const rotated = cookieOf(event)!.value!;
  assert.notStrictEqual(rotated, old);
  assert.isFalse(store.records.has(await recordName(old)));
  const next = requestEvent({ cookies: { '__Host-app-context': rotated } });
  const after = await layer.withContext(next, async (context) => ({
    csrf: await layer.csrfToken(next, context),
    oldAccepted: layer.matchesCsrf(context, before),
    newAccepted: layer.matchesCsrf(context, rotatedToken),
    theme: context.product.theme,
  }));
  assert.deepEqual(after, { csrf: rotatedToken, oldAccepted: false, newAccepted: true, theme: 'dark' });
});

test('a checkpoint stores the context before the action ends', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const event = requestEvent();
  await layer.withContext(event, async (context) => {
    context.refreshRetry = 'request-1';
    await layer.checkpoint(event, context);
    assert.strictEqual(store.records.size, 1, 'written mid-action');
    context.refreshRetry = undefined;
  });
  const record = store.records.get(await recordName(cookieOf(event)!.value!))!;
  assert.strictEqual(record.version, 2, 'the final write follows the checkpoint');
});

test('calls for one browser outside GET and HEAD run one after the other', async () => {
  const { layer } = setup();
  const first = requestEvent();
  await layer.withContext(first, async (context) => void (context.product.theme = 'x'));
  const cookies = { '__Host-app-context': cookieOf(first)!.value! };
  const order: string[] = [];
  await Promise.all([
    layer.withContext(requestEvent({ cookies, method: 'POST' }), async (context) => {
      order.push('a-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      context.product.mine.push({ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'a' });
      order.push('a-end');
    }),
    layer.withContext(requestEvent({ cookies, method: 'POST' }), async (context) => {
      order.push('b-start');
      context.product.mine.push({ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'b' });
    }),
  ]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start']);
  assert.deepEqual(await layer.withContext(requestEvent({ cookies }), async (context) => context.product.mine.map((draft) => draft.text)), ['a', 'b']);
});

// SvelteKit runs the server loads of one page render in parallel, each with its own copy of the request event that
// shares the request's cookie jar.
const loadsOf = (event: TestRequestEvent, count: number) => Array.from({ length: count }, () => ({ ...event }) as TestRequestEvent);

test('parallel loads of one request from a new browser share one id and one CSRF token', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const event = requestEvent();
  const tokens = await Promise.all(
    loadsOf(event, 3).map((load) =>
      layer.withContext(load, async (context) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return layer.csrfToken(load, context);
      }),
    ),
  );
  assert.strictEqual(new Set(tokens).size, 1, 'every load hands out the same token');
  const ids = new Set(event.cookieWrites.filter((write) => write.name === '__Host-app-context').map((write) => write.value));
  assert.strictEqual(ids.size, 1, 'every cookie write names the same id');
  const [id] = [...ids];
  assert.strictEqual(store.records.size, 0, 'handing out the token still stores nothing');
  const next = requestEvent({ cookies: { '__Host-app-context': id! } });
  assert.isTrue(await layer.withContext(next, async (context) => layer.matchesCsrf(context, tokens[0]!)), 'the next request accepts the token');
});

test('parallel loads of one request from a new browser run one after the other and see what the first stored', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const event = requestEvent();
  const order: string[] = [];
  const seen = await Promise.all(
    loadsOf(event, 2).map((load, index) =>
      layer.withContext(load, async (context) => {
        order.push(`${index}-start`);
        const before = context.product.theme;
        await new Promise((resolve) => setTimeout(resolve, 5));
        context.product.theme ??= `load-${index}`;
        order.push(`${index}-end`);
        return [before, await layer.csrfToken(load, context)];
      }),
    ),
  );
  assert.deepEqual(order, ['0-start', '0-end', '1-start', '1-end']);
  assert.deepEqual(seen.map(([before]) => before), [null, 'load-0']);
  assert.strictEqual(seen[0]![1], seen[1]![1]);
  assert.strictEqual(store.records.size, 1);
  assert.isTrue(store.records.has(await recordName(cookieOf(event)!.value!)), 'the record is the one of the id the cookie names');
});

test('a load that waited behind a rotation of the same request follows the rotated id', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const event = requestEvent();
  const [, [rotatedToken, laterToken, theme]] = await Promise.all([
    layer.withContext(event, async (context) => {
      context.product.theme = 'dark';
      layer.rotateContext(event, context);
      return layer.csrfToken(event, context);
    }),
    layer.withContext({ ...event } as TestRequestEvent, async (context) => [await layer.csrfToken(event, context), await layer.csrfToken(event, context), context.product.theme] as const),
  ]);
  assert.strictEqual(rotatedToken, laterToken);
  assert.strictEqual(theme, 'dark', 'the waiting load opens the rotated record');
  const id = cookieOf(event)!.value!;
  assert.deepEqual([...store.records.keys()], [await recordName(id)], 'the last cookie write names the stored record');
  const next = requestEvent({ cookies: { '__Host-app-context': id } });
  assert.isTrue(await layer.withContext(next, async (context) => layer.matchesCsrf(context, rotatedToken!)));
});

test('a load that waited behind a rotation of a request that carries the cookie follows the rotated id', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const first = requestEvent();
  await layer.withContext(first, async (context) => {
    context.product.theme = 'light';
  });
  const known = cookieOf(first)!.value!;
  const oldToken = await layer.withContext(requestEvent({ cookies: { '__Host-app-context': known } }), (context) => layer.csrfToken(requestEvent(), context));
  // A form action: every call of the request holds the lock, so the second waits for the rotation.
  const event = requestEvent({ cookies: { '__Host-app-context': known }, method: 'POST' });
  const [rotatedToken, [laterToken, theme, oldAccepted]] = await Promise.all([
    layer.withContext({ ...event } as TestRequestEvent, async (context) => {
      context.product.theme = 'dark';
      layer.rotateContext(event, context);
      return layer.csrfToken(event, context);
    }),
    layer.withContext({ ...event } as TestRequestEvent, async (context) => [await layer.csrfToken(event, context), context.product.theme, layer.matchesCsrf(context, oldToken)] as const),
  ]);
  assert.strictEqual(laterToken, rotatedToken, 'the waiting load hands out the rotated token');
  assert.strictEqual(theme, 'dark');
  assert.isFalse(oldAccepted, 'after following, a token for the pre-rotation id is refused');
  const id = cookieOf(event)!.value!;
  assert.notStrictEqual(id, known);
  assert.deepEqual([...store.records.keys()], [await recordName(id)]);
});

test('parallel loads of a request that carries the cookie keep its id and set no cookie', async () => {
  const { layer } = setup();
  const first = requestEvent();
  const csrf = await layer.withContext(first, (context) => layer.csrfToken(first, context));
  const event = requestEvent({ cookies: { '__Host-app-context': cookieOf(first)!.value! } });
  const tokens = await Promise.all(loadsOf(event, 3).map((load) => layer.withContext(load, (context) => layer.csrfToken(load, context))));
  assert.deepEqual(tokens, [csrf, csrf, csrf]);
  assert.deepEqual(event.cookieWrites, []);
});

test('new browsers in separate requests get separate ids, even at the same time', async () => {
  const { layer } = setup();
  const events = [requestEvent(), requestEvent()];
  const tokens = await Promise.all(events.map((event) => layer.withContext(event, (context) => layer.csrfToken(event, context))));
  assert.notStrictEqual(cookieOf(events[0]!)!.value, cookieOf(events[1]!)!.value);
  assert.notStrictEqual(tokens[0], tokens[1]);
});

test('a write that loses to another writer answers 409; a failing store answers 503', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const first = requestEvent();
  await layer.withContext(first, async (context) => void (context.product.theme = 'x'));
  const id = cookieOf(first)!.value!;
  const conflict = await rejected(
    layer.withContext(requestEvent({ cookies: { '__Host-app-context': id }, method: 'POST' }), async (context) => {
      context.product.theme = 'changed';
      const record = store.records.get(await recordName(id))!;
      await store.write(await recordName(id), record.sealed, record.version);
    }),
  );
  assert.deepEqual([conflict.code, conflict.status], ['Bff.ContextConflict', 409]);
  // A read opened side by side merges over a write that changed nothing it changed.
  await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => {
    context.product.theme = 'merged';
    const record = store.records.get(await recordName(id))!;
    await store.write(await recordName(id), record.sealed, record.version);
  });
  assert.strictEqual(await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => context.product.theme), 'merged');
  const broken: ContextStore = { ...store, read: () => Promise.reject(Object.assign(new Error('disk on fire /var/secret'), { code: 'EIO' })) };
  const logs: string[] = [];
  const original = console.error;
  console.error = (line: string) => logs.push(line);
  try {
    const unavailable = await rejected(createContextLayer({ config, store: broken }).withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async () => undefined));
    assert.deepEqual([unavailable.code, unavailable.status], ['Bff.ContextUnavailable', 503]);
    assert.match(logs[0]!, /Context read failed: EIO$/);
    assert.notInclude(logs.join(), '/var/secret');
  } finally {
    console.error = original;
  }
});

test('product state is validated and the identity hooks decide what survives', async () => {
  const { layer } = setup();
  const context = await layer.withContext(requestEvent(), async (opened) => opened);
  context.product = { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'draft' }], theme: 'dark' };
  layer.identityEvent(context, 'signOut');
  assert.deepEqual(context.product, { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'draft' }], theme: null }, 'person-scoped drafts survive sign-out');
  context.product.theme = 'dark';
  layer.identityEvent(context, 'revokeAll');
  assert.deepEqual(context.product, { mine: [], theme: null }, 'an event without a hook resets the state');
});

test('an identity event leaves an empty slot when the product cannot make its initial state', async () => {
  let broken = false;
  const initial = () => {
    if (broken) throw new Error('product bug');
    return { mine: [], theme: null };
  };
  const layer = createContextLayer<Drafts>({ config, store: memoryContextStore(), product: defineProductContext<Drafts>({ ...drafts, initial, on: {} }) });
  const id = await storedBrowser(layer, (context) => void (context.product.theme = 'dark'));
  const open = <T>(action: (context: KitContext<Drafts>) => T) => layer.withContext(requestEvent({ cookies: { '__Host-app-context': id }, method: 'POST' }), async (context) => action(context));
  const failure = await open((context) => {
    broken = true;
    try {
      layer.identityEvent(context, 'signOut');
    } finally {
      broken = false;
    }
  }).then(() => undefined, (error: unknown) => error);
  assert.match(String(failure), /product bug/);
  assert.deepEqual(await open((context) => context.product), { mine: [], theme: null });
});

test('without the store settings the context layer answers 503 Bff.InvalidConfiguration', async () => {
  const plain = defineBffConfig(() => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en' }));
  const error = await rejected(createContextLayer({ config: plain, store: memoryContextStore() }).withContext(requestEvent(), async () => undefined));
  assert.deepEqual([error.code, error.status], ['Bff.InvalidConfiguration', 503]);
});

test('a new browser that only looks gets no record; a handed-out CSRF token sets the cookie and stores nothing', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  for (let index = 0; index < 20; index++) {
    const event = requestEvent();
    await layer.withContext(event, async (context) => context.product.theme);
    assert.isUndefined(cookieOf(event));
  }
  for (let index = 0; index < 20; index++) {
    const event = requestEvent();
    assert.match(await layer.withContext(event, async (context) => layer.csrfToken(event, context)), /^[A-Za-z0-9_-]{43}$/);
    assert.match(cookieOf(event)!.value!, /^[A-Za-z0-9_-]{43}$/);
  }
  assert.strictEqual(store.records.size, 0, 'reading the token stores no record');
  const event = requestEvent();
  const csrf = await layer.withContext(event, async (context) => layer.csrfToken(event, context));
  const id = cookieOf(event)!.value!;
  const back = requestEvent({ cookies: { '__Host-app-context': id } });
  const seen = await layer.withContext(back, async (context) => ({ token: await layer.csrfToken(back, context), matches: layer.matchesCsrf(context, csrf) }));
  assert.deepEqual(seen, { token: csrf, matches: true }, 'the token follows the id, without a record');
  assert.isUndefined(cookieOf(back), 'the cookie is not set again');
  assert.strictEqual(store.records.size, 0);
  await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => void (context.product.theme = 'dark'));
  assert.strictEqual(store.records.size, 1, 'a real change stores the record under the same id');
  const version = store.records.get(await recordName(id))!.version;
  await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => context.product.theme);
  assert.strictEqual(store.records.get(await recordName(id))!.version, version, 'an unchanged context is not written again');
  const fresh = await layer.withContext(requestEvent(), async (context) => layer.matchesCsrf(context, csrf));
  assert.isFalse(fresh, 'a browser without the id has no token to match');
});

test('rotation renews the context lifetime with the cookie', async () => {
  const { layer } = setup();
  const first = requestEvent();
  await layer.withContext(first, async (context) => {
    context.expiresAt = Date.now() + 1_000;
    layer.rotateContext(first, context);
    assert.approximately(context.expiresAt, Date.now() + 30 * 86_400_000, 5_000);
  });
  assert.strictEqual(cookieOf(first)!.options!.maxAge, 2_592_000);
});

test('while a backend cookie has no expiry the context cookie lives for the browser session only', async () => {
  const { layer } = setup();
  const event = requestEvent();
  await layer.withContext(event, async (context) => {
    context.cookies['__Host-tasselli-refresh'] = { value: 'r', path: '/' };
    layer.rotateContext(event, context);
  });
  const transient = cookieOf(event)!;
  assert.notProperty(transient.options!, 'maxAge');
  const next = requestEvent({ cookies: { '__Host-app-context': transient.value! } });
  await layer.withContext(next, async (context) => {
    context.cookies['__Host-tasselli-refresh'] = { value: 'r', path: '/', expiresAt: Date.now() + 86_400_000 };
  });
  assert.strictEqual(cookieOf(next)!.options!.maxAge, 2_592_000, 'a persistent session gets the persistent cookie back');
});

test('a product validator that throws resets only the product state', async () => {
  const store = memoryContextStore();
  let explode = false;
  const touchy = defineProductContext<Drafts>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => {
      if (explode) throw new Error('bad state');
      return value as Drafts;
    },
  });
  const layer = createContextLayer({ config, store, product: touchy });
  const first = requestEvent();
  await layer.withContext(first, async (context) => {
    context.cookies.kept = { value: 'v' };
    context.product.theme = 'dark';
  });
  explode = true;
  const seen = await layer.withContext(requestEvent({ cookies: { '__Host-app-context': cookieOf(first)!.value! } }), async (context) => ({ cookies: Object.keys(context.cookies), theme: context.product.theme }));
  assert.deepEqual(seen, { cookies: ['kept'], theme: null });
});

test('namespaced stores share one store and never see or replace each other\'s records', async () => {
  assert.throws(() => namespacedStore(memoryContextStore(), 'a:b'), TypeError);
  assert.throws(() => namespacedStore(memoryContextStore(), ''), TypeError);
  const shared = memoryContextStore();
  const appA = setup(namespacedStore(shared, 'app-a')).layer;
  const site = setup(namespacedStore(shared, 'site')).layer;
  const first = requestEvent();
  await appA.withContext(first, async (context) => void (context.product.theme = 'app-a'));
  const id = cookieOf(first)!.value!;
  assert.deepEqual([...shared.records.keys()], [`app-a:${await recordName(id)}`]);
  // The same browser id under the other namespace is a new browser, and its write does not touch the first record.
  const other = requestEvent({ cookies: { '__Host-app-context': id } });
  const seen = await site.withContext(other, async (context) => {
    const theme = context.product.theme;
    context.product.theme = 'site';
    return theme;
  });
  assert.isNull(seen);
  assert.sameMembers([...shared.records.keys()], [`app-a:${await recordName(id)}`, `site:${await recordName(id)}`]);
  const again = requestEvent({ cookies: { '__Host-app-context': id } });
  assert.strictEqual(await appA.withContext(again, async (context) => context.product.theme), 'app-a');
  // Rotation moves the record inside its namespace.
  const rotate = requestEvent({ cookies: { '__Host-app-context': id } });
  await appA.withContext(rotate, async (context) => appA.rotateContext(rotate, context));
  const moved = cookieOf(rotate)!.value!;
  assert.sameMembers([...shared.records.keys()], [`app-a:${await recordName(moved)}`, `site:${await recordName(id)}`]);
});

for (const [what, over] of [['a store', (store: ContextStore) => store], ['a namespace', (store: ContextStore) => namespacedStore(store, 'app-a')]] as const) {
  test(`no name ${what} gets is the value of a cookie, and none opens a record`, async () => {
    const inner = memoryContextStore();
    const names = new Set<string>();
    const see = (...seen: string[]) => seen.forEach((name) => names.add(name));
    const watched: ContextStore = {
      read: (name) => (see(name), inner.read(name)),
      write: (name, sealed, version) => (see(name), inner.write(name, sealed, version)),
      rotate: (from, to, sealed, version) => (see(from, to), inner.rotate(from, to, sealed, version)),
      remove: (name) => (see(name), inner.remove(name)),
    };
    const { layer } = setup(over(watched));
    const first = await storedBrowser(layer, (context) => void (context.product.theme = 'dark'));
    const event = requestEvent({ cookies: { '__Host-app-context': first }, method: 'POST' });
    await layer.withContext(event, async (context) => {
      // The next id is known to the store before the rotation, and the ended record is removed by hand.
      contextLocks.get(layer)!.prepareRotation(context as KitContext<unknown>);
      layer.rotateContext(event, context);
      contextLocks.get(layer)!.end(context as KitContext<unknown>);
      const [name, record] = [...inner.records][0]!;
      await inner.write(name, record.sealed, record.version);
    });
    const rotated = cookieOf(event)!.value!;
    assert.strictEqual(names.size, 2, 'the two records');
    assert.isTrue([...inner.records.keys()].every((name) => names.has(name)));
    for (const name of [...names]) {
      assert.isFalse(name.includes(first) || name.includes(rotated));
      const copied = name.slice(-43);
      assert.match(copied, /^[A-Za-z0-9_-]{43}$/, 'the shape a store got before');
      assert.isNull(await layer.withContext(requestEvent({ cookies: { '__Host-app-context': copied } }), async (context) => context.product.theme));
    }
    assert.strictEqual(await layer.withContext(requestEvent({ cookies: { '__Host-app-context': rotated } }), async (context) => context.product.theme), 'dark');
  });
}

test('a record stored under the id itself, as before, is not opened by that id', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const id = 'o'.repeat(43);
  const record = JSON.stringify({ schema: 1, expiresAt: Date.now() + 86_400_000, cookies: { access: { value: 'a1' } }, product: { mine: [], theme: 'dark' } });
  await store.write(id, await seal('q'.repeat(43), id, record), null);
  for (const method of ['GET', 'POST']) {
    const event = requestEvent({ cookies: { '__Host-app-context': id }, method });
    const seen = await layer.withContext(event, async (context) => ({ cookies: context.cookies, theme: context.product.theme }));
    assert.deepEqual(seen, { cookies: {}, theme: null }, method);
  }
  assert.strictEqual(store.records.get(id)!.version, 1, 'it is left to the time of the store');
});

test('settings that declare a shared store refuse a single-node store, also behind a namespace', async () => {
  const shared = defineBffConfig(
    () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateKey: 'q'.padEnd(43, '01234') }),
    { sealedContext: true, contextStore: 'shared' },
  );
  const singleNode: ContextStore = { ...memoryContextStore(), singleNode: true };
  for (const store of [singleNode, namespacedStore(singleNode, 'shop')]) {
    const refused = await rejected(createContextLayer({ config: shared, store }).withContext(requestEvent(), async () => undefined));
    assert.deepEqual([refused.code, refused.status], ['Bff.InvalidConfiguration', 503]);
  }
  const event = requestEvent();
  await createContextLayer({ config: shared, store: memoryContextStore() }).withContext(event, async (context) => {
    context.cookies.binding = { value: 'kept' };
  });
  assert.strictEqual(cookieOf(event)?.name, '__Host-app-context', 'a shared store works without a directory or the single-node flag');
  await createContextLayer({ config, store: singleNode }).withContext(requestEvent(), async () => undefined);
});

// GET and HEAD calls of a browser with a stored context open side by side and store under the lock, merged.

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
};

async function storedBrowser(layer: ReturnType<typeof setup>['layer'], change: (context: KitContext<Drafts>) => void = (context) => void (context.product.theme = 'x')) {
  const first = requestEvent();
  await layer.withContext(first, async (context) => change(context));
  return cookieOf(first)!.value!;
}

test('a context lifetime that is no duration is refused when the layer is made', () => {
  const store = memoryContextStore();
  for (const lifetimeMs of [Number.NaN, 0, -1, 999, Infinity, '2592000000' as never]) assert.throws(() => createContextLayer({ config, store, lifetimeMs }), TypeError, 'lifetimeMs', String(lifetimeMs));
  for (const lifetimeMs of [undefined, 1000, 1500.5, 400 * 86_400_000]) assert.doesNotThrow(() => createContextLayer({ config, store, lifetimeMs }));
});

test('GET calls of one browser run side by side; changes to different fields merge', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const id = await storedBrowser(layer);
  const cookies = { '__Host-app-context': id };
  const order: string[] = [];
  const both = gate();
  let started = 0;
  const call = (name: string, change: (context: KitContext<Drafts>) => void) =>
    layer.withContext(requestEvent({ cookies }), async (context) => {
      order.push(`${name}-start`);
      if (++started === 2) both.open();
      await both.opened;
      change(context);
      order.push(`${name}-end`);
    });
  await Promise.all([
    call('a', (context) => void (context.product.theme = 'dark')),
    call('b', (context) => void context.product.mine.push({ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'b' })),
  ]);
  // Either may open first; both opened before either ended.
  assert.sameMembers(order.slice(0, 2), ['a-start', 'b-start'], 'the second opened while the first was running');
  assert.deepEqual(await layer.withContext(requestEvent({ cookies }), async (context) => context.product), { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'b' }], theme: 'dark' });
  assert.strictEqual(store.records.get(await recordName(id))!.version, 3, 'each change stored once');
});

test('GET calls that change one field to different values: the later write answers 409; the same value merges', async () => {
  const { layer } = setup();
  const id = await storedBrowser(layer);
  const cookies = { '__Host-app-context': id };
  const both = gate();
  // Both open before either stores; b changes its copy only once a stored, so a is the earlier write whichever
  // call the store read answered first.
  const firstStored = gate();
  let started = 0;
  const call = (theme: string, after?: Promise<void>) =>
    layer.withContext(requestEvent({ cookies }), async (context) => {
      if (++started === 2) both.open();
      await both.opened;
      await after;
      context.product.theme = theme;
    });
  const first = call('a');
  void first.then(firstStored.open, firstStored.open);
  const results = await Promise.allSettled([first, call('b', firstStored.opened)]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  const error = (results[1] as PromiseRejectedResult).reason as AppError;
  assert.deepEqual([error.code, error.status], ['Bff.ContextConflict', 409]);
  assert.strictEqual(await layer.withContext(requestEvent({ cookies }), async (context) => context.product.theme), 'a', 'the first write stays');
  started = 0;
  const again = gate();
  const same = () =>
    layer.withContext(requestEvent({ cookies }), async (context) => {
      if (++started === 2) again.open();
      await again.opened;
      context.product.theme = 'same';
    });
  await Promise.all([same(), same()]);
});

test('concurrent backend cookie updates merge per cookie; a cookie both changed keeps the stored one', async () => {
  const { layer } = setup();
  const id = await storedBrowser(layer, (context) => {
    context.cookies = { access: { value: 'a1', expiresAt: Date.now() + 60_000 }, kept: { value: 'k1' }, gone: { value: 'g1' } };
  });
  const cookies = { '__Host-app-context': id };
  const both = gate();
  // Both open before either stores; the second changes its copy only once the first stored, so the first's cookies
  // are the stored ones whichever call the store read answered first.
  const firstStored = gate();
  let started = 0;
  const call = (change: (jar: KitContext<Drafts>['cookies']) => void, after?: Promise<void>) =>
    layer.withContext(requestEvent({ cookies }), async (context) => {
      if (++started === 2) both.open();
      await both.opened;
      await after;
      change(context.cookies);
    });
  const first = call((jar) => {
    jar.access = { value: 'a2', expiresAt: Date.now() + 120_000 };
    jar.first = { value: 'f' };
    delete jar.gone;
  });
  void first.then(firstStored.open, firstStored.open);
  await Promise.all([
    first,
    call((jar) => {
      // Answered from the credentials of before the first call's change: the stored cookie wins.
      delete jar.access;
      jar.second = { value: 's' };
      jar.kept = { value: 'k2' };
    }, firstStored.opened),
  ]);
  const jar = await layer.withContext(requestEvent({ cookies }), async (context) => Object.fromEntries(Object.entries(context.cookies).map(([name, cookie]) => [name, cookie.value])));
  assert.deepEqual(jar, { access: 'a2', kept: 'k2', first: 'f', second: 's' });
});

test('a checkpoint of a GET call claims: when another call stored the same change first, it answers 409', async () => {
  const { layer } = setup();
  const id = await storedBrowser(layer, (context) => void (context.stepUp = { token: 'proof', expiresAt: Date.now() + 60_000 }));
  const cookies = { '__Host-app-context': id };
  const both = gate();
  // Both open with the unspent proof; the second spends its copy only once the first's checkpoint stored.
  const firstClaimed = gate();
  let started = 0;
  const spend = (after?: Promise<void>) =>
    layer.withContext(requestEvent({ cookies }), async (context) => {
      if (++started === 2) both.open();
      await both.opened;
      await after;
      if (context.stepUp?.used) throw new AppError('Bff.StepUpRequired', 409);
      context.stepUp!.used = true;
      const event = requestEvent({ cookies });
      await layer.checkpoint(event, context);
      if (!after) firstClaimed.open();
      return 'sent';
    });
  const results = await Promise.allSettled([spend(), spend(firstClaimed.opened)]);
  assert.deepEqual(results.map((result) => (result.status === 'fulfilled' ? result.value : (result.reason as AppError).code)), ['sent', 'Bff.ContextConflict']);
});

test('a GET write that loses to another process merges and retries; a record removed meanwhile is never written again', async () => {
  const inner = memoryContextStore();
  let foreign = true;
  let writes = 0;
  const { layer } = setup({
    ...inner,
    read: (id) => inner.read(id),
    rotate: (from, to, sealed, version) => inner.rotate(from, to, sealed, version),
    remove: (id) => inner.remove(id),
    write: async (id, sealed, version) => {
      writes++;
      if (foreign && version !== null) {
        foreign = false;
        // Another process stores the record first (here an equal copy under a new version).
        const record = inner.records.get(id)!;
        await inner.write(id, record.sealed, record.version);
      }
      return inner.write(id, sealed, version);
    },
  });
  const id = await storedBrowser(layer);
  writes = 0;
  const cookies = { '__Host-app-context': id };
  await layer.withContext(requestEvent({ cookies }), async (context) => void (context.product.theme = 'retried'));
  assert.strictEqual(writes, 2, 'one lost write, one merged retry');
  assert.strictEqual(await layer.withContext(requestEvent({ cookies }), async (context) => context.product.theme), 'retried');
  const removed = await rejected(
    layer.withContext(requestEvent({ cookies }), async (context) => {
      await inner.remove(await recordName(id));
      context.product.theme = 'resurrected';
    }),
  );
  assert.deepEqual([removed.code, removed.status], ['Bff.ContextConflict', 409]);
  assert.isFalse(inner.records.has(await recordName(id)), 'the removed record stays removed');
});

test('a GET call that overlaps a rotation of its request stores its change under the rotated id; a call that opens after follows it', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const known = await storedBrowser(layer, (context) => void (context.product.theme = 'light'));
  const event = requestEvent({ cookies: { '__Host-app-context': known } });
  const both = gate();
  const rotated = gate();
  let started = 0;
  const rotating = layer.withContext({ ...event } as TestRequestEvent, async (context) => {
    if (++started === 2) both.open();
    await both.opened;
    context.product.theme = 'dark';
    layer.rotateContext(event, context);
    return layer.csrfToken(event, context);
  });
  const overlapping = layer.withContext({ ...event } as TestRequestEvent, async (context) => {
    if (++started === 2) both.open();
    await both.opened;
    await rotated.opened;
    context.product.mine.push({ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'overlap' });
    return layer.csrfToken(event, context);
  });
  const rotatedToken = await rotating;
  rotated.open();
  const overlapToken = await overlapping;
  assert.strictEqual(overlapToken, rotatedToken, 'once the rotation is stored, the token names the new id');
  const id = cookieOf(event)!.value!;
  assert.notStrictEqual(id, known);
  assert.deepEqual([...store.records.keys()], [await recordName(id)], 'the old id is gone and nothing wrote it again');
  const after = await layer.withContext({ ...event } as TestRequestEvent, async (context) => [await layer.csrfToken(event, context), context.product] as const);
  assert.deepEqual(after, [rotatedToken, { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'overlap' }], theme: 'dark' }]);
  assert.strictEqual(cookieOf(event)!.value, id, 'the browser stays on the rotated id');
});

test('a __proto__ key in product state merges as an own member and never reaches Object.prototype', async () => {
  const store = memoryContextStore();
  const { layer } = setup(store);
  const id = await storedBrowser(layer);
  const cookies = { '__Host-app-context': id };
  const both = gate();
  let started = 0;
  const call = (change: (context: KitContext<Drafts>) => void) =>
    layer.withContext(requestEvent({ cookies }), async (context) => {
      if (++started === 2) both.open();
      await both.opened;
      change(context);
    });
  try {
    await Promise.all([
      call((context) => {
        context.product = JSON.parse('{"mine":[],"theme":"x","__proto__":{"polluted":true},"nested":{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"a":1}}') as Drafts;
      }),
      call((context) => void (context.product.mine = [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'other' }])),
    ]);
    assert.isUndefined(({} as { polluted?: unknown }).polluted, 'Object.prototype is untouched');
    const product = await layer.withContext(requestEvent({ cookies }), async (context) => context.product as unknown as Record<string, unknown>);
    assert.strictEqual(Object.getPrototypeOf(product), Object.prototype);
    assert.isTrue(Object.hasOwn(product, '__proto__'), 'kept as an own member');
    assert.deepEqual(Object.getOwnPropertyDescriptor(product, '__proto__')!.value, { polluted: true });
    const nested = product.nested as Record<string, unknown>;
    assert.strictEqual(Object.getPrototypeOf(nested), Object.prototype);
    assert.isTrue(Object.hasOwn(nested, '__proto__'));
    assert.deepEqual(product.mine, [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'other' }], 'the other call merged in');
  } finally {
    delete (Object.prototype as { polluted?: unknown }).polluted;
  }
});

test('a frozen product state held by the action is replaced by the merge, not written into', async () => {
  const { layer } = setup();
  const id = await storedBrowser(layer);
  const cookies = { '__Host-app-context': id };
  const both = gate();
  const stored = gate();
  const holding = layer.withContext(requestEvent({ cookies }), async (context) => {
    context.product = Object.freeze({ ...context.product, mine: Object.freeze([...context.product.mine]) as Drafts['mine'] });
    both.open();
    await stored.opened;
    context.stepUp = { token: 'proof', expiresAt: Date.now() + 60_000 };
    await layer.checkpoint(requestEvent({ cookies }), context);
    return context.product.theme;
  });
  await both.opened;
  await layer.withContext(requestEvent({ cookies }), async (context) => void (context.product.theme = 'dark'));
  stored.open();
  assert.strictEqual(await holding, 'dark', 'the merge took the stored product state in');
});

// The read-only mode a realtime upgrade opens the context in: its answer never carries cookies.
function countingStore() {
  const inner = memoryContextStore();
  const writes: string[] = [];
  const store: ContextStore & { records: typeof inner.records; writes: string[] } = {
    records: inner.records,
    writes,
    read: (id) => inner.read(id),
    write: (id, sealed, version) => (writes.push(`write ${id}`), inner.write(id, sealed, version)),
    rotate: (from, to, sealed, version) => (writes.push(`rotate ${from}`), inner.rotate(from, to, sealed, version)),
    remove: (id) => inner.remove(id),
  };
  return store;
}

async function storedForCookieless(layer: ReturnType<typeof setup>['layer'], init: (context: KitContext<Drafts>) => void = () => undefined) {
  const first = requestEvent();
  await layer.withContext(first, async (context) => {
    context.product.theme = 'dark';
    init(context);
  });
  return cookieOf(first)!.value!;
}

test('a cookieless open refuses a rotation, a transient flag change and a never-stored record, and writes nothing', async () => {
  const store = countingStore();
  const { layer } = setup(store);
  const id = await storedForCookieless(layer, (context) => {
    context.cookies.access = { value: 'a', expiresAt: Date.now() + 60_000 };
  });
  const before = store.records.get(await recordName(id))!.version;
  store.writes.length = 0;
  const open = (cookies: Record<string, string>, action: (context: KitContext<Drafts>, event: TestRequestEvent) => void) => {
    const event = requestEvent({ cookies });
    return { event, run: layer.withContext(event, async (context) => action(context, event), { cookieless: true }) };
  };

  const rotated = open({ '__Host-app-context': id }, (context, event) => layer.rotateContext(event, context));
  assert.deepEqual([(await rejected(rotated.run)).code, (await rejected(rotated.run)).status], ['Bff.SignInRequired', 401]);
  const transient = open({ '__Host-app-context': id }, (context) => {
    context.cookies.access = { value: 'b' };
  });
  assert.strictEqual((await rejected(transient.run)).code, 'Bff.SignInRequired', 'a browser-session cookie would need a new context cookie');
  const unknown = open({ '__Host-app-context': 'n'.repeat(43) }, (context) => {
    context.product.theme = 'light';
  });
  assert.strictEqual((await rejected(unknown.run)).code, 'Bff.SignInRequired', 'a record never stored needs its first cookie');
  const looked = open({ '__Host-app-context': 'n'.repeat(43) }, () => undefined);
  await looked.run;

  assert.deepEqual(store.writes, [], 'no write and no rotation reached the store');
  assert.strictEqual(store.records.get(await recordName(id))!.version, before);
  for (const event of [rotated.event, transient.event, unknown.event, looked.event]) assert.deepEqual(event.cookieWrites, []);
});

test('a cookieless open refuses a discarded record before replacing it', async () => {
  const store = countingStore();
  const { layer } = setup(store);
  const id = await storedForCookieless(layer);
  const damaged = store.records.get(await recordName(id))!.sealed;
  damaged[40] = (damaged[40] ?? 0) ^ 1;
  store.writes.length = 0;
  const event = requestEvent({ cookies: { '__Host-app-context': id } });
  const original = console.warn;
  console.warn = () => undefined;
  try {
    assert.strictEqual((await rejected(layer.withContext(event, async () => undefined, { cookieless: true }))).code, 'Bff.SignInRequired');
  } finally {
    console.warn = original;
  }
  assert.deepEqual(store.writes, []);
  assert.deepEqual(event.cookieWrites, []);
});

test('a cookieless open stores a change under the same id and flag, also through a checkpoint', async () => {
  const store = countingStore();
  const { layer } = setup(store);
  const id = await storedForCookieless(layer, (context) => {
    context.cookies.access = { value: 'a', expiresAt: Date.now() + 60_000 };
  });
  store.writes.length = 0;
  const event = requestEvent({ cookies: { '__Host-app-context': id } });
  await layer.withContext(event, async (context) => {
    // A refresh: the request id is checkpointed before the send, then the new credential replaces the old one.
    context.refreshRetry = 'r'.repeat(43);
    await layer.checkpoint(event, context);
    context.cookies.access = { value: 'b', expiresAt: Date.now() + 120_000 };
    delete context.refreshRetry;
  }, { cookieless: true });
  assert.deepEqual(store.writes, Array(2).fill(`write ${await recordName(id)}`));
  assert.deepEqual(event.cookieWrites, []);
  const seen = await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => context.cookies.access?.value);
  assert.strictEqual(seen, 'b');
});

test('a cookieless open hands out no token for a browser without a cookie', async () => {
  const { layer } = setup(countingStore());
  const event = requestEvent();
  assert.strictEqual((await rejected(layer.withContext(event, async (context) => layer.csrfToken(event, context), { cookieless: true }))).code, 'Bff.SignInRequired');
  assert.deepEqual(event.cookieWrites, []);
});

test('a cookieless checkpoint that would rotate refuses before the store sees it', async () => {
  const store = countingStore();
  const { layer } = setup(store);
  const id = await storedForCookieless(layer);
  store.writes.length = 0;
  const event = requestEvent({ cookies: { '__Host-app-context': id }, method: 'POST' });
  const error = await rejected(
    layer.withContext(event, async (context) => {
      layer.rotateContext(event, context);
      await layer.checkpoint(event, context);
    }, { cookieless: true }),
  );
  assert.strictEqual(error.code, 'Bff.SignInRequired');
  assert.deepEqual(store.writes, []);
});

function callLog() {
  const inner = memoryContextStore();
  const calls: string[] = [];
  const store: ContextStore = {
    read: (id) => (calls.push('read'), inner.read(id)),
    write: (id, sealed, version) => (calls.push('write'), inner.write(id, sealed, version)),
    rotate: (from, to, sealed, version) => (calls.push('rotate'), inner.rotate(from, to, sealed, version)),
    remove: (id) => (calls.push('remove'), inner.remove(id)),
  };
  return { store, inner, calls };
}

test('an anonymous request without a context cookie makes no store call; a load after a write of the request sees it', async () => {
  const { store, calls } = callLog();
  const { layer } = setup(store);
  const event = requestEvent();
  const tokens = await Promise.all([1, 2, 3].map(() => layer.withContext({ ...event } as TestRequestEvent, (context) => layer.csrfToken(event, context))));
  assert.strictEqual(new Set(tokens).size, 1);
  assert.deepEqual(calls, [], 'three loads and a token, no read');
  await layer.withContext({ ...event } as TestRequestEvent, async (context) => void (context.product.theme = 'first'));
  const theme = await layer.withContext({ ...event } as TestRequestEvent, async (context) => context.product.theme);
  assert.strictEqual(theme, 'first');
  assert.deepEqual(calls, ['write'], 'the record this request stored is not read back');
  const later = requestEvent({ cookies: { '__Host-app-context': cookieOf(event)!.value! } });
  assert.strictEqual(await layer.withContext(later, async (context) => context.product.theme), 'first');
  assert.deepEqual(calls, ['write', 'read'], 'the next request reads it');
});

test('the parallel loads of one request read the store once and see what an earlier load of the request stored', async () => {
  const { store, inner, calls } = callLog();
  const { layer } = setup(store);
  const id = await storedBrowser(layer);
  calls.length = 0;
  const event = requestEvent({ cookies: { '__Host-app-context': id } });
  const themes = await Promise.all(Array.from({ length: 7 }, () => layer.withContext({ ...event } as TestRequestEvent, async (context) => context.product.theme)));
  assert.deepEqual(themes, Array(7).fill('x'));
  assert.deepEqual(calls, ['read'], 'seven loads, one read');
  await layer.withContext({ ...event } as TestRequestEvent, async (context) => void (context.product.theme = 'y'));
  assert.deepEqual(calls, ['read', 'read', 'write'], 'a write still checks the store under the lock');
  assert.strictEqual(await layer.withContext({ ...event } as TestRequestEvent, async (context) => context.product.theme), 'y');
  assert.deepEqual(calls, ['read', 'read', 'write'], 'a later load of the request starts from the record it stored');
  // Another process stores meanwhile: the next write of the request still merges over it.
  const record = inner.records.get(await recordName(id))!;
  await inner.write(await recordName(id), record.sealed, record.version);
  await layer.withContext({ ...event } as TestRequestEvent, async (context) => void (context.product.theme = 'z'));
  assert.strictEqual(await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => context.product.theme), 'z');
});

test('after a change of the state key, the previous one still opens a record and admits an open page, until it is unset', async () => {
  const [old, next] = ['o'.padEnd(43, '01234'), 'n'.padEnd(43, '01234')];
  const { singleNode: _single, ...store } = memoryContextStore();
  // One instance with these keys, over the store every instance shares.
  const instance = (stateKey: string, stateKeyPrevious?: string) => createContextLayer({
    config: defineBffConfig(() => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateKey, stateKeyPrevious }), { sealedContext: true, contextStore: 'shared' }),
    store,
    product: drafts,
  });
  const first = requestEvent({ method: 'POST' });
  await instance(old).withContext(first, async (context) => void (context.product.theme = 'dark'));
  const page = cookieOf(first)!.value!;
  const visit = async (layer: ReturnType<typeof instance>, method: string, action?: (context: KitContext<Drafts>) => void) => {
    const event = requestEvent({ method, cookies: { '__Host-app-context': page } });
    const seen = await layer.withContext(event, async (context) => {
      const token = await layer.csrfToken(event, context);
      action?.(context);
      return { theme: context.product.theme, token };
    });
    return { ...seen, moved: cookieOf(event)?.value };
  };
  const oldToken = (await visit(instance(old), 'GET')).token;

  for (const method of ['GET', 'POST']) {
    const event = requestEvent({ method, cookies: { '__Host-app-context': page } });
    const layer = instance(next, old);
    await layer.withContext(event, async (context) => {
      assert.strictEqual(context.product.theme, 'dark', method);
      const token = await layer.csrfToken(event, context);
      assert.notStrictEqual(token, oldToken, 'a new page gets the token of the new key');
      assert.deepEqual([oldToken, token, 'x'.repeat(43)].map((candidate) => layer.matchesCsrf(context, candidate)), [true, true, false], method);
    });
  }
  // The next write seals under the new key: the previous one is no longer needed for this record.
  assert.isUndefined((await visit(instance(next, old), 'POST', (context) => void (context.product.theme = 'light'))).moved);
  assert.strictEqual((await visit(instance(next), 'GET')).theme, 'light');
  // An instance not changed yet that knows the new key as its other one reads that record too, and admits both pages.
  const waiting = instance(old, next);
  const newToken = (await visit(instance(next), 'GET')).token;
  const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': page } });
  await waiting.withContext(event, async (context) => {
    assert.strictEqual(context.product.theme, 'light');
    assert.deepEqual([oldToken, newToken].map((token) => waiting.matchesCsrf(context, token)), [true, true]);
  });
  // Without it the record is unreadable: a new visitor, and the old token opens nothing.
  const last = requestEvent({ method: 'POST', cookies: { '__Host-app-context': page } });
  const alone = instance('z'.padEnd(43, '01234'));
  await alone.withContext(last, async (context) => {
    assert.isNull(context.product.theme);
    assert.isFalse(alone.matchesCsrf(context, newToken));
  });
});
