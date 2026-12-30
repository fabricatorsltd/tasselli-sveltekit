import { assert, test } from 'vitest';
import { AppRequestError, createClient, errorReference, operationOutcome, requestError, traceCode, type AuthState } from './client.ts';

function recorder(responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('unexpected call');
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

async function rejected(promise: Promise<unknown>): Promise<AppRequestError> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, AppRequestError);
    return error as AppRequestError;
  }
  assert.fail('expected a rejection');
}

test('readState and get read JSON with credentials and no cache', async () => {
  const { calls, fetch } = recorder([Response.json({ csrf: 'c', status: 'anonymous' }), Response.json([1])]);
  const client = createClient({ fetch, apiBase: '/bff' });
  assert.deepEqual(await client.readState(), { csrf: 'c', status: 'anonymous' });
  assert.deepEqual(await client.get('/bff/orders'), [1]);
  assert.strictEqual(calls[0]!.url, '/bff/state');
  assert.strictEqual(calls[0]!.init.credentials, 'same-origin');
  assert.strictEqual(calls[0]!.init.cache, 'no-store');
});

test('a write sends the CSRF token and a request id that a retry of the same write reuses', async () => {
  const { calls, fetch } = recorder([
    new Error('offline'),
    new Response('{"code":"Bff.BackendUnavailable"}', { status: 503, headers: { 'content-type': 'application/json' } }),
    Response.json({ ok: true }),
    Response.json({ ok: true }),
  ]);
  const client = createClient({ fetch });
  const offline = await rejected(client.post('/api/orders', 'token', { item: 1 }));
  assert.deepEqual([offline.code, offline.status, offline.outcomeUnknown], ['Bff.NetworkFailure', 0, true]);
  const unavailable = await rejected(client.post('/api/orders', 'token', { item: 1 }));
  assert.isTrue(unavailable.outcomeUnknown);
  assert.deepEqual(await client.post('/api/orders', 'token', { item: 1 }), { ok: true });
  await client.post('/api/orders', 'token', { item: 1 });
  const ids = calls.map((call) => new Headers(call.init.headers).get('x-app-request-id'));
  assert.strictEqual(ids[0], ids[1]);
  assert.strictEqual(ids[1], ids[2], 'the same write keeps its id until a definitive answer');
  assert.notStrictEqual(ids[2], ids[3], 'after success the next write is a new one');
  assert.match(ids[0]!, /^[0-9a-f]{32}$/);
  assert.strictEqual(new Headers(calls[0]!.init.headers).get('x-app-csrf'), 'token');
});

test('a refusal ends the id; header names are options', async () => {
  const { calls, fetch } = recorder([Response.json({ code: 'Orders.Locked' }, { status: 409 }), Response.json({})]);
  const client = createClient({ fetch, headers: { csrf: 'X-Shop-CSRF', requestId: 'X-Shop-Request' } });
  await rejected(client.post('/api/orders', 't', {}));
  await client.post('/api/orders', 't', {});
  const first = new Headers(calls[0]!.init.headers);
  const second = new Headers(calls[1]!.init.headers);
  assert.strictEqual(first.get('x-shop-csrf'), 't');
  assert.notStrictEqual(first.get('x-shop-request'), second.get('x-shop-request'));
});

test('error envelopes become typed errors with the trace id, retry time and params', async () => {
  const error = await requestError(
    Response.json(
      { code: 'Integrations.RateLimited', source: 'backend', traceId: '0af7651916cd43dd8448eb211c80319c', params: { limit: 3, '<x>': 1 } },
      { status: 429, headers: { 'retry-after': '9999' } },
    ),
  );
  assert.deepEqual(
    [error.code, error.source, error.status, error.retryAfterSeconds, error.traceId, error.params, error.outcomeUnknown],
    ['Integrations.RateLimited', 'backend', 429, 300, '0af7651916cd43dd8448eb211c80319c', { limit: 3 }, false],
  );
  const bare = await requestError(new Response('<html>', { status: 502, headers: { 'x-trace-id': '4bf92f3577b34da6a3ce929d0e0e4736' } }));
  assert.deepEqual([bare.code, bare.source, bare.traceId, bare.outcomeUnknown], ['Bff.RequestRejected', 'bff', '4bf92f3577b34da6a3ce929d0e0e4736', true]);
  const hostile = await requestError(Response.json({ code: '<script>', source: 'x' }, { status: 400 }));
  assert.deepEqual([hostile.code, hostile.source], ['Bff.RequestRejected', 'bff']);
  assert.strictEqual(errorReference(error), '0af7651916cd43dd8448eb211c80319c');
  assert.strictEqual(errorReference(new Error('x')), undefined);
  assert.strictEqual(traceCode('0'.repeat(32)), undefined);
});

test('a file refused for lack of memory was not sent, and carries its wait', async () => {
  const busy = await requestError(Response.json({ code: 'Bff.UploadsBusy', source: 'bff' }, { status: 503, headers: { 'retry-after': '40' } }));
  assert.deepEqual([busy.code, busy.status, busy.outcomeUnknown, busy.retryAfterSeconds], ['Bff.UploadsBusy', 503, false, 40]);
  const lost = await requestError(Response.json({ code: 'Bff.BackendUnavailable', source: 'bff' }, { status: 503 }));
  assert.isTrue(lost.outcomeUnknown);
});

test('a cut-off answer to a write is an unknown outcome', async () => {
  const { fetch } = recorder([new Response('{"ok":', { status: 200 })]);
  const error = await rejected(createClient({ fetch }).post('/api/orders', 't'));
  assert.deepEqual([error.code, error.outcomeUnknown], ['Bff.ResponseInterrupted', true]);
});

test('an empty answer is undefined and ends the request id', async () => {
  const { calls, fetch } = recorder([new Response(null, { status: 204 }), new Response(null, { status: 204 }), new Response('', { status: 200 })]);
  const client = createClient({ fetch });
  assert.strictEqual(await client.post('/api/orders/1/cancel', 't'), undefined);
  await client.post('/api/orders/1/cancel', 't');
  assert.notStrictEqual(new Headers(calls[0]!.init.headers).get('x-app-request-id'), new Headers(calls[1]!.init.headers).get('x-app-request-id'));
  assert.strictEqual(await client.get('/api/ping'), undefined);
});

const anonymous = (csrf: string) => ({ status: 'anonymous', csrf });

test('operation reads the token from the state, posts under the API base and keeps the token of the answer', async () => {
  const { calls, fetch } = recorder([
    Response.json(anonymous('token-1')),
    Response.json({ state: { status: 'authenticated', csrf: 'token-2' }, value: { status: 'signedIn' } }),
    Response.json({ state: null, value: { publicKey: {} } }),
    new Response(null, { status: 204 }),
  ]);
  const client = createClient({ fetch });
  const answer = await client.operation<{ status: string }>('/login/password', { login: 'a', password: 'p' });
  assert.deepEqual(answer.value, { status: 'signedIn' });
  assert.strictEqual(calls[0]!.url, '/api/state');
  assert.strictEqual(calls[1]!.url, '/api/login/password');
  assert.strictEqual(calls[1]!.init.method, 'POST');
  assert.strictEqual(new Headers(calls[1]!.init.headers).get('x-app-csrf'), 'token-1');
  assert.strictEqual(new Headers(calls[1]!.init.headers).get('content-type'), 'application/json');
  await client.operation('/step-up/passkey');
  assert.strictEqual(new Headers(calls[2]!.init.headers).get('x-app-csrf'), 'token-2', 'the rotated token of the answer');
  assert.strictEqual(calls[2]!.init.body, '{}');
  await client.operation('/factors/remove', { factorId: 'f' }, { method: 'DELETE' });
  assert.strictEqual(calls[3]!.init.method, 'DELETE');
  assert.strictEqual(new Headers(calls[3]!.init.headers).get('x-app-csrf'), 'token-2', 'a null state keeps the token');
});

test('operation sends PUT and PATCH writes with their body, and the state types the OIDC outcome', async () => {
  const { calls, fetch } = recorder([Response.json(anonymous('t')), new Response(null, { status: 204 }), new Response(null, { status: 204 })]);
  const client = createClient({ fetch });
  await client.operation('/profile/save', { name: 'A' }, { method: 'PUT' });
  await client.operation('/profile/rename', { name: 'B' }, { method: 'PATCH' });
  assert.deepEqual([calls[1]!.init.method, calls[1]!.init.body, calls[2]!.init.method, calls[2]!.init.body], ['PUT', '{"name":"A"}', 'PATCH', '{"name":"B"}']);
  const state: AuthState = { status: 'anonymous', csrf: 't', oidc: { provider: 'google', purpose: 'link', outcome: 'rejected', code: 'Authentication.ExternalRejected' } };
  assert.strictEqual(state.oidc?.outcome, 'rejected');
});

test('operation keeps its request id across a network failure, a cut-off answer and a 5xx; a 4xx or success ends it', async () => {
  const error = (status: number, code: string) => Response.json({ code }, { status });
  const { calls, fetch } = recorder([
    Response.json(anonymous('t')),
    new Error('offline'),
    new Response('{"state":', { status: 200 }),
    error(503, 'Bff.BackendUnavailable'),
    error(409, 'Bff.OutcomeUnknown'),
    error(400, 'Authentication.InvalidCredentials'),
    Response.json({ state: anonymous('t'), value: {} }),
  ]);
  const client = createClient({ fetch });
  await client.state();
  calls.length = 0;
  const run = () => client.operation('/login/password', { login: 'a', password: 'p' });
  assert.strictEqual((await rejected(run())).code, 'Bff.NetworkFailure');
  assert.strictEqual((await rejected(run())).code, 'Bff.ResponseInterrupted');
  const unavailable = await rejected(run());
  assert.deepEqual([unavailable.code, unavailable.outcomeUnknown], ['Bff.BackendUnavailable', true]);
  const unknown = await rejected(run());
  assert.deepEqual([unknown.code, unknown.outcomeUnknown], ['Bff.OutcomeUnknown', true]);
  assert.isFalse((await rejected(run())).outcomeUnknown);
  await run();
  const ids = calls.map((call) => new Headers(call.init.headers).get('x-app-request-id'));
  assert.strictEqual(new Set(ids.slice(0, 4)).size, 1, 'kept across the network failure, the cut-off answer and the 5xx, up to OutcomeUnknown');
  assert.notStrictEqual(ids[4], ids[3], 'OutcomeUnknown ended it');
  assert.notStrictEqual(ids[5], ids[4], 'the refusal ended it');
});

test('a call whose outcome was lost keeps its request id across a refusal, until an answer settles it', async () => {
  const error = (status: number, code: string) => () => Response.json({ code }, { status });
  const offline = () => new Error('offline');
  const cut = () => new Response('{"state":', { status: 200 });
  const done = () => Response.json({ state: null, value: {} });
  const limited = error(429, 'Orders.Busy');
  const idsOf = async (answers: (() => Response | Error)[], send: 'operation' | 'post') => {
    const { calls, fetch } = recorder([Response.json(anonymous('t')), ...answers.map((answer) => answer())]);
    const client = createClient({ fetch });
    await client.state();
    calls.length = 0;
    for (const _ of answers) await (send === 'operation' ? client.operation('/orders/add', { item: 1 }) : client.post('/api/orders/add', 't', { item: 1 })).catch(() => undefined);
    const ids = calls.map((call) => new Headers(call.init.headers).get('x-app-request-id'));
    return ids.map((id) => ids.indexOf(id));
  };
  for (const send of ['operation', 'post'] as const) {
    for (const [label, lost] of [['a network failure', offline], ['a cut-off answer', cut], ['a 5xx', error(503, 'Bff.BackendUnavailable')], ['a lost store race', error(409, 'Bff.ContextConflict')]] as const) {
      assert.deepEqual(await idsOf([lost, limited, limited, done, done], send), [0, 0, 0, 0, 4], `${send}: ${label}, then refusals: one id until the success`);
    }
    for (const code of ['Bff.OutcomeUnknown', 'Bff.OneTimeResponseAlreadyDelivered']) {
      assert.deepEqual(await idsOf([offline, error(409, code), done], send), [0, 0, 2], `${send}: ${code} is the last word on the lost call`);
    }
    assert.deepEqual(await idsOf([limited, limited, done], send), [0, 1, 2], `${send}: a refusal of a call that was not lost ends its id`);
  }
});

test('a stale token is read again and the same call sent once more', async () => {
  const { calls, fetch } = recorder([
    Response.json(anonymous('old')),
    Response.json({ code: 'Bff.CsrfRejected' }, { status: 403 }),
    Response.json(anonymous('new')),
    Response.json({ state: anonymous('new'), value: 1 }),
    Response.json({ code: 'Bff.CsrfRejected' }, { status: 403 }),
    Response.json(anonymous('newer')),
    Response.json({ code: 'Bff.CsrfRejected' }, { status: 403 }),
  ]);
  const client = createClient({ fetch, headers: { csrf: 'X-Shop-CSRF', requestId: 'X-Shop-Request' } });
  assert.deepEqual((await client.operation('/cancel')).value, 1);
  const headers = calls.map((call) => new Headers(call.init.headers));
  assert.deepEqual([headers[1]!.get('x-shop-csrf'), headers[3]!.get('x-shop-csrf')], ['old', 'new']);
  assert.strictEqual(headers[1]!.get('x-shop-request'), headers[3]!.get('x-shop-request'), 'the same call');
  assert.strictEqual((await rejected(client.operation('/cancel'))).code, 'Bff.CsrfRejected', 'only once');
});

test('state refuses an answer without a token', async () => {
  const { fetch } = recorder([Response.json({ status: 'anonymous' })]);
  assert.strictEqual((await rejected(createClient({ fetch }).state())).code, 'Bff.InvalidResponse');
});

test('state takes a refused state (502) as unavailable with its token, so sign-out still runs; any other 502 throws', async () => {
  const refused = { status: 'unavailable', error: { code: 'Bff.InvalidBackendResponse', status: 502 }, csrf: 'kept', code: 'Bff.InvalidBackendResponse', source: 'bff', traceId: 'a'.repeat(32), identity: { userId: 'x' } };
  const { calls, fetch } = recorder([
    Response.json(refused, { status: 502 }),
    new Response(null, { status: 204 }),
    Response.json({ code: 'Bff.InvalidBackendResponse', status: 502 }, { status: 502 }),
    new Response('<html>', { status: 502 }),
  ]);
  const client = createClient({ fetch });
  const state = await client.state();
  assert.deepEqual(state, { status: 'unavailable', error: { code: 'Bff.InvalidBackendResponse', status: 502 }, csrf: 'kept' }, 'only the checked members');
  await client.operation('/sign-out');
  assert.strictEqual(new Headers(calls[1]!.init.headers).get('x-app-csrf'), 'kept');
  const envelope = await rejected(client.state());
  assert.deepEqual([envelope.code, envelope.status], ['Bff.InvalidBackendResponse', 502]);
  assert.deepEqual([(await rejected(client.state())).code], ['Bff.RequestRejected']);
});

test('a read with renew: false that finds nobody keeps the person, so a write goes on after they signed in again elsewhere', async () => {
  const identity = (userId: string) => ({ status: 'authenticated', identity: { userId } });
  for (const [userId, code] of [['ada', undefined], ['grace', 'Bff.StaleResponse']] as const) {
    const { fetch } = recorder([
      Response.json({ csrf: 'none', status: 'anonymous' }),
      Response.json({ code: 'Bff.CsrfRejected', source: 'bff' }, { status: 403 }),
      Response.json({ csrf: 'new', ...identity(userId) }),
      Response.json({ state: { csrf: 'new', ...identity(userId) }, value: 'sent' }),
    ]);
    const client = createClient({ fetch, state: { csrf: 'old', ...identity('ada') } as never });
    await client.state({ renew: false });
    assert.strictEqual(client.owner(), 'ada');
    if (code) assert.strictEqual((await rejected(client.operation('/message', { text: 'kept' }))).code, code);
    else assert.strictEqual((await client.operation('/message', { text: 'kept' })).value, 'sent');
  }
});

test('a read with renew: false that finds another person keeps the person and the token of the client: a write of the first is stale and never sent', async () => {
  const state = (userId: string, csrf: string) => Response.json({ csrf, status: 'authenticated', identity: { userId } });
  const { calls, fetch } = recorder([state('grace', 'of-grace')]);
  const client = createClient({ fetch, state: { csrf: 'of-ada', status: 'authenticated', identity: { userId: 'ada' } } as never });
  const read = await client.state({ renew: false });
  assert.strictEqual(read.status === 'authenticated' ? read.identity.userId : undefined, 'grace', 'the caller learns it');
  assert.strictEqual(client.owner(), 'ada');
  assert.strictEqual((await rejected(client.operation('/message', { text: 'of ada' }))).code, 'Bff.StaleResponse');
  assert.strictEqual(calls.length, 1, 'only the read');
});

const personState = (userId: string | null, csrf: string) => (userId === null ? { csrf, status: 'anonymous' } : { csrf, status: 'authenticated', identity: { userId } }) as never as AuthState;
const refusedToken = () => Response.json({ code: 'Bff.CsrfRejected', source: 'bff' }, { status: 403 });
const posts = (calls: { init: RequestInit }[]) => calls.filter((call) => call.init.method === 'POST').map((call) => new Headers(call.init.headers).get('x-app-csrf'));

test('a read with renew: false never gives a client without a token the one of another person', async () => {
  const lapsed = { csrf: 'of-grace', status: 'unavailable', error: { code: 'Bff.SessionNotRenewed', status: 401 } };
  for (const answer of [Response.json(lapsed), Response.json({ ...lapsed, error: { code: 'Bff.InvalidBackendResponse', status: 502 } }, { status: 502 }), Response.json(personState('grace', 'of-grace'))]) {
    const { calls, fetch } = recorder([refusedToken(), new Error('offline'), answer, Response.json(personState('grace', 'of-grace'))]);
    const client = createClient({ fetch, state: personState('ada', 'of-ada') });
    assert.strictEqual((await rejected(client.operation('/message', { text: 'of ada' }))).code, 'Bff.NetworkFailure');
    await client.state({ renew: false });
    assert.strictEqual((await rejected(client.operation('/message', { text: 'of ada' }))).code, 'Bff.StaleResponse');
    assert.deepEqual(posts(calls), ['of-ada']);
  }
});

test('an ordinary state that cannot say who is signed in never gives its token to the page of a person', async () => {
  const unavailable = { csrf: 'of-grace', status: 'unavailable', error: { code: 'Bff.BackendUnavailable', status: 503 } };
  const { calls, fetch } = recorder([refusedToken(), Response.json(unavailable), Response.json(personState('ada', 'new')), Response.json({ state: null, value: 'sent' })]);
  const client = createClient({ fetch, state: personState('ada', 'of-ada') });
  assert.strictEqual((await rejected(client.operation('/message', { text: 'of ada' }))).code, 'Bff.StaleResponse');
  assert.deepEqual(posts(calls), ['of-ada']);
  // Nobody else was seen: the next write asks again and goes out for the same person.
  assert.strictEqual((await client.operation('/message', { text: 'of ada' })).value, 'sent');
  assert.deepEqual(posts(calls), ['of-ada', 'new']);
});

// A page of Ada whose client found Grace: by the read after a refused token, by one of its own, or by one of the notice.
async function blockedPage(how: 'write' | 'state' | 'notice', later: Response[]) {
  const grace = () => Response.json(personState('grace', 'of-grace'));
  const { calls, fetch } = recorder([...(how === 'write' ? [refusedToken()] : []), grace(), ...later]);
  const client = createClient({ fetch, state: personState('ada', 'of-ada') });
  if (how === 'write') assert.strictEqual((await rejected(client.operation('/message', { text: 'of ada' }))).code, 'Bff.StaleResponse');
  else await client.state(how === 'notice' ? { renew: false } : undefined);
  return { calls, client, sent: calls.length };
}

async function isBlocked(client: ReturnType<typeof createClient>, calls: unknown[]) {
  const before = calls.length;
  const writes = [() => client.operation('/message', { text: 'of ada' }), () => client.operation('/other', {}, { method: 'PUT' }), () => client.prepareRealtime(), () => client.post('/api/orders', 'of-grace', {})];
  for (const write of writes) {
    const failure = await rejected(write());
    assert.deepEqual([failure.code, operationOutcome(failure)], ['Bff.StaleResponse', 'stale']);
  }
  assert.isFalse(client.keepalive('/leave'));
  assert.strictEqual(calls.length, before, 'nothing is sent, not even a read');
}

test('once another person signed in, every write of the page is refused with nothing sent, whatever the client reads', async () => {
  for (const how of ['write', 'state', 'notice'] as const) {
    const grace = () => Response.json(personState('grace', 'of-grace'));
    const { calls, client } = await blockedPage(how, [grace(), grace(), Response.json(personState(null, 'none')), Response.json(['read'])]);
    await isBlocked(client, calls);
    await isBlocked(client, calls);
    await client.state();
    await client.state({ renew: false });
    await isBlocked(client, calls);
    await client.state();
    await isBlocked(client, calls);
    assert.deepEqual(await client.get('/api/orders'), ['read'], 'reads go on');
  }
});

test('the page writes again with the state it loaded again, or with a new client', async () => {
  const done = () => Response.json({ state: null, value: 'sent' });
  const { calls, client } = await blockedPage('write', [done(), done()]);
  client.setState({ csrf: 'of-grace', status: 'unavailable', error: { code: 'Bff.BackendUnavailable', status: 503 } });
  client.setState(null);
  await isBlocked(client, calls);
  const known = recorder([done()]);
  const unblocked = createClient({ fetch: known.fetch, state: personState('ada', 'of-ada') });
  unblocked.setState({ csrf: 'of-somebody', status: 'unavailable', error: { code: 'Bff.BackendUnavailable', status: 503 } });
  await unblocked.operation('/message');
  assert.deepEqual(posts(known.calls), ['of-ada'], 'a state without a person gives no token to the page of one');
  client.setState(personState('grace', 'reloaded'));
  assert.strictEqual(client.owner(), 'grace');
  assert.strictEqual((await client.operation('/message', { text: 'of grace' })).value, 'sent');
  const { fetch } = recorder([done()]);
  assert.strictEqual((await createClient({ fetch, state: personState('grace', 'of-grace') }).operation('/message')).value, 'sent');
  assert.deepEqual(posts(calls), ['of-ada', 'reloaded']);
});

test('the page writes again when its person is signed in again, whoever finds it', async () => {
  for (const options of [undefined, { renew: false }] as const) {
    const { calls, client } = await blockedPage('write', [Response.json(personState('ada', 'again')), Response.json({ state: null, value: 'sent' })]);
    await client.state(options);
    assert.strictEqual(client.owner(), 'ada');
    assert.strictEqual((await client.operation('/message', { text: 'of ada' })).value, 'sent');
    assert.deepEqual(posts(calls), ['of-ada', 'again']);
  }
});

test('a page that nobody else signed in under is never blocked', async () => {
  const sent = () => Response.json({ state: null, value: 'sent' });
  const answered = (userId: string | null, csrf: string) => Response.json({ state: personState(userId, csrf) });
  const steps: Record<string, [AuthState | undefined, Response[], (client: ReturnType<typeof createClient>) => Promise<unknown>]> = {
    'a sign-in on an anonymous page': [personState(null, 'none'), [answered('ada', 'a')], (client) => client.operation('/login')],
    'a sign-in elsewhere, seen by an anonymous page': [personState(null, 'none'), [Response.json(personState('ada', 'a'))], (client) => client.state()],
    'a client that knew nobody': [undefined, [Response.json(personState('ada', 'a'))], (client) => client.state()],
    'a sign-in of this page as another person': [personState('ada', 'a'), [answered('grace', 'g')], (client) => client.operation('/login')],
    'a sign-out of this page, then another person': [personState('ada', 'a'), [answered(null, 'none'), Response.json(personState('grace', 'g'))], async (client) => (await client.operation('/logout'), client.state())],
    'a new session of the same person': [personState('ada', 'a'), [refusedToken(), Response.json(personState('ada', 'b')), sent()], (client) => client.operation('/message')],
    'a step-up, a renewal and a change of tenant': [personState('ada', 'a'), [answered('ada', 'b'), Response.json(personState('ada', 'b')), Response.json(personState('ada', 'c'))], async (client) => (await client.operation('/step-up'), await client.state(), client.state({ tenantId: 't' }))],
  };
  for (const [name, [state, responses, run]] of Object.entries(steps)) {
    const { calls, fetch } = recorder([...responses, sent()]);
    const client = createClient({ fetch, ...(state ? { state } : {}) });
    await run(client);
    assert.strictEqual((await client.operation('/after')).value, 'sent', name);
    assert.isTrue(calls.at(-1)!.url.endsWith('/after'), name);
  }
});

test('a sign-in of this page as another person does not block it when a read sees that person first', async () => {
  for (const options of [undefined, { renew: false }] as const) {
    let answer!: (response: Response) => void;
    const login = new Promise<Response>((resolve) => (answer = resolve));
    const fetch = (async (url: string) => (url.endsWith('/login') ? login : url.includes('/state') ? Response.json(personState('grace', 'g')) : Response.json({ state: null, value: 'sent' }))) as unknown as typeof globalThis.fetch;
    const client = createClient({ fetch, state: personState('ada', 'a') });
    const signingIn = client.operation('/login').catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await client.state(options);
    answer(Response.json({ state: personState('grace', 'g') }));
    await signingIn;
    assert.strictEqual((await client.operation('/after')).value, 'sent');
  }
});

test('a sign-in only begun, given up or answered by a lapse keeps the person of the page, whoever signs in next', async () => {
  const begun = { csrf: 'of-ada', status: 'second-factor-required', methods: ['totp'], expiresAt: 1 };
  const given = { csrf: 'of-ada', status: 'anonymous' };
  const lapsed = { csrf: 'new', status: 'anonymous', sessionError: 'expired-or-revoked' };
  for (const answers of [[begun], [begun, given], [given], [lapsed]]) {
    for (const options of [undefined, { renew: false }] as const) {
      const { calls, fetch } = recorder([...answers.map((state) => Response.json({ state })), Response.json(personState('grace', 'of-grace'))]);
      const client = createClient({ fetch, state: personState('ada', 'of-ada') });
      for (const _ of answers) await client.operation('/login/password');
      await client.state(options);
      await isBlocked(client, calls);
    }
  }
});

test('an answer that was asked for before the page changed hands neither blocks it nor lifts a block', async () => {
  for (const options of [undefined, { renew: false }] as const) {
    for (const how of ['sign-in', 'setState', 'block'] as const) {
      const reads: ((response: Response) => void)[] = [];
      const calls: string[] = [];
      const fetch = (async (url: string) => {
        calls.push(url);
        if (url.includes('/state')) return new Promise<Response>((resolve) => reads.push(resolve));
        return Response.json(url.endsWith('/login') ? { state: personState('grace', 'of-grace') } : { state: null, value: 'sent' });
      }) as unknown as typeof globalThis.fetch;
      const client = createClient({ fetch, state: personState('ada', 'of-ada') });
      const early = client.state(options);
      if (how === 'sign-in') await client.operation('/login');
      else if (how === 'setState') client.setState(personState('grace', 'of-grace'));
      else {
        const later = client.state(options);
        reads[1]!(Response.json(personState('grace', 'of-grace')));
        await later;
      }
      reads[0]!(Response.json(personState('ada', 'of-ada')));
      const answer = await early;
      assert.strictEqual(answer.status === 'authenticated' ? answer.identity.userId : undefined, 'ada', 'the caller gets its answer');
      if (how === 'block') await isBlocked(client, calls);
      else assert.strictEqual((await client.operation('/after')).value, 'sent', how);
    }
  }
});

test('a write under way when another person was seen lifts no block', async () => {
  let answer!: (response: Response) => void;
  const calls: string[] = [];
  const fetch = (async (url: string) => (calls.push(url), url.includes('/state') ? Response.json(personState('grace', 'of-grace')) : new Promise<Response>((resolve) => (answer = resolve)))) as unknown as typeof globalThis.fetch;
  const client = createClient({ fetch, state: personState('ada', 'of-ada') });
  const writing = client.operation('/message');
  while (calls.length === 0) await new Promise((resolve) => setTimeout(resolve));
  await client.state({ renew: false });
  answer(Response.json({ state: personState('ada', 'of-ada'), value: 'sent' }));
  assert.strictEqual((await writing).value, 'sent');
  await isBlocked(client, calls);
});

test('a sign-in of the page whose state is unavailable leaves no token, and the read that names the person does not block', async () => {
  const unknown = (csrf: string) => ({ csrf, status: 'unavailable', error: { code: 'Bff.BackendUnavailable', status: 503 } });
  const run = async (found: string) => {
    const { calls, fetch } = recorder([Response.json({ state: unknown('signed-in') }), Response.json(unknown('signed-in')), Response.json(personState('grace', found)), Response.json({ state: null, value: 'sent' })]);
    const client = createClient({ fetch, state: personState('ada', 'of-ada') });
    await client.operation('/login');
    assert.strictEqual((await rejected(client.operation('/message'))).code, 'Bff.StaleResponse', 'nothing says who signed in');
    await client.state();
    return { calls, client };
  };
  const own = await run('signed-in');
  assert.strictEqual((await own.client.operation('/message')).value, 'sent');
  assert.deepEqual(posts(own.calls), ['of-ada', 'signed-in']);
  const other = await run('of-somebody-else');
  await isBlocked(other.client, other.calls);
  // A write whose own token comes back changed nothing: it is still the one of the person.
  const { calls, fetch } = recorder([Response.json({ state: unknown('of-ada') }), Response.json({ state: null, value: 'sent' })]);
  const client = createClient({ fetch, state: personState('ada', 'of-ada') });
  await client.operation('/message');
  await client.operation('/logout');
  assert.deepEqual(posts(calls), ['of-ada', 'of-ada']);
});

test('state with renew: false says so to the BFF, with a tenant too', async () => {
  const { calls, fetch } = recorder([Response.json({ csrf: 'a', status: 'unavailable', error: { code: 'Bff.SessionNotRenewed', status: 401 }, serverTime: '2026-12-26T10:00:00.000Z' }), Response.json({ csrf: 'a', status: 'anonymous' })]);
  const client = createClient({ fetch });
  const state = await client.state({ renew: false });
  assert.strictEqual(state.status === 'unavailable' ? state.serverTime : undefined, '2026-12-26T10:00:00.000Z');
  await client.state({ renew: false, tenantId: 'a b' });
  assert.deepEqual(calls.map((call) => call.url), ['/api/state?renew=false', '/api/state?tenantId=a%20b&renew=false']);
});

test('state reads a tenant\'s entry with its id encoded, keeps the token and refuses a value that is not a tenant id', async () => {
  const { calls, fetch } = recorder([
    Response.json({ csrf: 'a', status: 'authenticated', identity: { userId: 'u', access: { zone: null, reason: 'rule' } } }),
    Response.json({ csrf: 'b', status: 'anonymous' }),
  ]);
  const client = createClient({ fetch });
  const state = await client.state({ tenantId: 'north & south/é' });
  assert.strictEqual(calls[0]!.url, '/api/state?tenantId=north%20%26%20south%2F%C3%A9');
  assert.strictEqual(state.status === 'authenticated' ? state.identity.access?.reason : undefined, 'rule');
  await client.state({});
  assert.strictEqual(calls[1]!.url, '/api/state', 'no tenant, no query');
  for (const tenantId of ['', '   ', 'x'.repeat(129), 'a\nb', 'a\u0085b', '\uD800', 7 as unknown as string]) {
    try {
      await client.state({ tenantId });
      assert.fail(`accepted ${JSON.stringify(tenantId)}`);
    } catch (error) {
      assert.instanceOf(error, TypeError);
    }
  }
  assert.strictEqual(calls.length, 2, 'nothing sent for a refused id');
  await client.state({ tenantId: 'x'.repeat(128) }).catch(() => undefined);
  assert.strictEqual(calls.length, 3, 'the longest id is sent');
});

const person = (userId: string, csrf = 't') => ({ status: 'authenticated', identity: { userId }, csrf });

test('a cancelled operation rejects with AbortError and keeps its request id, so the same call settles its receipt', async () => {
  const controller = new AbortController();
  const calls: RequestInit[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    if (calls.length === 1) return Response.json(anonymous('t'));
    if (calls.length === 2) {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    }
    return Response.json({ state: anonymous('t'), value: { replayed: true } });
  }) as unknown as typeof globalThis.fetch;
  const client = createClient({ fetch });
  let failure: unknown;
  try {
    await client.operation('/notes/add', { text: 'a' }, { signal: controller.signal });
  } catch (error) {
    failure = error;
  }
  assert.strictEqual(operationOutcome(failure), 'aborted');
  assert.strictEqual(calls[1]!.signal, controller.signal);
  const answer = await client.operation('/notes/add', { text: 'a' });
  assert.deepEqual(answer.value, { replayed: true });
  assert.strictEqual(new Headers(calls[2]!.headers).get('x-app-request-id'), new Headers(calls[1]!.headers).get('x-app-request-id'), 'the logical receipt survives the cancel');
  const already = new AbortController();
  already.abort();
  let early: unknown;
  try {
    await client.operation('/notes/add', { text: 'b' }, { signal: already.signal });
  } catch (error) {
    early = error;
  }
  assert.strictEqual(operationOutcome(early), 'aborted');
  assert.strictEqual(calls.length, 3, 'nothing is sent for a call cancelled before it starts');
});

test('an answer that arrives after the signed-in person changed is discarded as stale', async () => {
  let release!: (response: Response) => void;
  let sent!: () => void;
  const writing = new Promise<void>((resolve) => (sent = resolve));
  const states = [Response.json(person('a')), Response.json(person('b'))];
  const fetch = (async (url: string) => {
    if (url === '/api/state') return states.shift()!;
    sent();
    return new Promise<Response>((resolve) => (release = resolve));
  }) as unknown as typeof globalThis.fetch;
  const client = createClient({ fetch });
  await client.state();
  assert.strictEqual(client.owner(), 'a');
  const write = client.operation('/notes/add', { text: 'a' });
  await writing;
  await client.state();
  assert.strictEqual(client.owner(), 'b');
  release(Response.json({ state: person('a'), value: { id: 'note-1' } }));
  const failure = await rejected(write);
  assert.deepEqual([failure.code, operationOutcome(failure)], ['Bff.StaleResponse', 'stale']);
  assert.strictEqual(client.owner(), 'b', 'the stale answer did not move the owner back');
});

test('typed outcomes tell an unknown outcome, a rate limit with its absolute deadline, a refused password write and other conflicts apart', async () => {
  const at = Date.now() + 3_600_000;
  const limited = await requestError(Response.json({ code: 'Authentication.AttemptsExceeded', retryAt: at }, { status: 429, headers: { 'retry-after': '300' } }));
  assert.deepEqual([operationOutcome(limited), limited.retryAt, limited.retryAfterSeconds], ['rate-limited', at, 300]);
  const fallback = await requestError(Response.json({ code: 'Backend.RateLimited', retryAt: Date.now() + 10 * 86_400_000 }, { status: 429, headers: { 'retry-after': '7' } }));
  assert.ok(fallback.retryAt! <= Date.now() + 7_000 && fallback.retryAt! > Date.now(), 'a deadline beyond a day falls back to Retry-After');
  const cases: [Response, string][] = [
    [Response.json({ code: 'Bff.OutcomeUnknown' }, { status: 409 }), 'unknown'],
    [Response.json({ code: 'Bff.BackendUnavailable' }, { status: 503 }), 'unknown'],
    [Response.json({ code: 'Authentication.PasswordWriteRefused' }, { status: 409 }), 'password-write-refused'],
    [Response.json({ code: 'Authentication.Conflict' }, { status: 409 }), 'conflict'],
    [Response.json({ code: 'Authentication.InvalidCredentials' }, { status: 400 }), 'refused'],
  ];
  for (const [response, outcome] of cases) assert.strictEqual(operationOutcome(await requestError(response)), outcome, outcome);
  assert.strictEqual(operationOutcome(new Error('x')), 'unknown');
});

test('a bulk refusal keeps the canonical person it names and nothing else', async () => {
  const person = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';
  const named = await requestError(Response.json({ code: 'Roles.VersionConflict', userId: person, traceId: 'a'.repeat(32) }, { status: 409 }));
  assert.deepEqual([named.userId, named.traceId], [person, 'a'.repeat(32)]);
  for (const userId of [person.toUpperCase(), 'jane', 7]) assert.isUndefined((await requestError(Response.json({ code: 'Roles.VersionConflict', userId }, { status: 409 }))).userId);
});

test('a client made with the state of its page needs no state read, and never writes for a person who came later', async () => {
  const calls: string[] = [];
  const tokens: (string | null)[] = [];
  const answers = [Response.json({ state: null }), Response.json({ code: 'Bff.CsrfRejected' }, { status: 403 }), Response.json(person('b', 'new'))];
  const fetch = (async (url: string, init: RequestInit) => (calls.push(url), tokens.push(new Headers(init.headers).get('X-App-CSRF')), answers.shift()!)) as unknown as typeof globalThis.fetch;
  const client = createClient({ fetch, state: person('a', 'of-the-page') as unknown as AuthState });
  assert.strictEqual(client.owner(), 'a');
  await client.operation('/notes/add', { text: 'a' });
  // Another tab of the browser signed somebody else in.
  const failure = await rejected(client.operation('/notes/add', { text: 'b' }));
  assert.strictEqual(failure.code, 'Bff.StaleResponse');
  assert.deepEqual(calls, ['/api/notes/add', '/api/notes/add', '/api/state'], 'the refused write is not sent again');
  assert.deepEqual(tokens.slice(0, 2), ['of-the-page', 'of-the-page']);
  assert.strictEqual(client.owner(), 'b');
});

test('a value that is no state with a token is ignored: the client reads the state itself', async () => {
  for (const state of [undefined, null, {}, { code: 'Bff.ContextUnavailable' }, { status: 'anonymous', csrf: '' }]) {
    const calls: string[] = [];
    const answers = [Response.json(person('a')), Response.json({ state: null })];
    const fetch = (async (url: string) => (calls.push(url), answers.shift()!)) as unknown as typeof globalThis.fetch;
    const client = createClient({ fetch, state: state as unknown as AuthState });
    assert.isNull(client.owner());
    await client.operation('/notes/add');
    assert.deepEqual(calls, ['/api/state', '/api/notes/add']);
    assert.strictEqual(client.owner(), 'a');
  }
});

test('a call whose CSRF recovery finds another person is never sent under them', async () => {
  const calls: string[] = [];
  const answers = [Response.json(person('a', 'old')), Response.json({ code: 'Bff.CsrfRejected' }, { status: 403 }), Response.json(person('b', 'new'))];
  const fetch = (async (url: string) => (calls.push(url), answers.shift()!)) as unknown as typeof globalThis.fetch;
  const client = createClient({ fetch });
  await client.state();
  const failure = await rejected(client.operation('/notes/add', { text: 'a' }));
  assert.deepEqual([failure.code, operationOutcome(failure)], ['Bff.StaleResponse', 'stale']);
  assert.deepEqual(calls, ['/api/state', '/api/notes/add', '/api/state'], 'no second write');
  assert.strictEqual(client.owner(), 'b');
});

test('prepareRealtime posts with the kept token, reads it again once after a CSRF refusal and checks the answer', async () => {
  const csrfRefused = () => new Response('{"code":"Bff.CsrfRejected","status":403}', { status: 403, headers: { 'content-type': 'application/json' } });
  const { calls, fetch } = recorder([
    Response.json({ csrf: 'c1', status: 'anonymous' }),
    csrfRefused(),
    Response.json({ csrf: 'c2', status: 'anonymous' }),
    Response.json({ expiresAt: 1_800_000_000_000 }),
    Response.json({ expiresAt: null }),
    Response.json({ expiresAt: 'soon' }),
    new Response('{"code":"Bff.SessionExpired","status":401}', { status: 401, headers: { 'content-type': 'application/json' } }),
  ]);
  const client = createClient({ fetch });
  assert.deepEqual(await client.prepareRealtime(), { expiresAt: 1_800_000_000_000 });
  assert.deepEqual(calls.map((call) => call.url), ['/api/state', '/api/realtime/prepare', '/api/state', '/api/realtime/prepare']);
  assert.strictEqual(new Headers(calls[3]!.init.headers).get('x-app-csrf'), 'c2');
  assert.strictEqual(calls[3]!.init.body, '{}');
  assert.deepEqual(await client.prepareRealtime({ verify: true }, '/bff/realtime'), { expiresAt: null });
  assert.deepEqual([calls[4]!.url, calls[4]!.init.body], ['/bff/realtime', '{"verify":true}']);
  assert.strictEqual((await rejected(client.prepareRealtime())).code, 'Bff.InvalidResponse');
  assert.deepEqual([(await rejected(client.prepareRealtime())).status], [401]);
});

const challengeBody = (members: Record<string, unknown> = {}) => ({
  code: 'Bff.ActionConfirmationRequired',
  source: 'bff',
  status: 403,
  challenge: {
    originalRequestId: 'r'.repeat(24),
    action: 'project.delete',
    reason: 'required',
    resource: { kind: 'project', displayName: 'Billing API' },
    count: 1,
    phrase: { text: 'Billing API', caseSensitive: false },
    assurance: { level: 'multiFactor', maximumAgeSeconds: 300 },
    methods: ['totp', 'passkey'],
    attemptsLeft: 5,
    expiresAt: '2026-12-04T10:05:00.000Z',
    ...members,
  },
});

test('a confirmable operation asks for the guard, and the request id lives through its challenge', async () => {
  const { calls, fetch } = recorder([
    Response.json({ status: 'anonymous', csrf: 'tok' }),
    Response.json(challengeBody(), { status: 403 }),
    Response.json({ state: null, value: { done: true } }),
    Response.json({ state: null }),
  ]);
  const client = createClient({ fetch });
  const challenged = await rejected(client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE', confirmable: true }));
  assert.deepEqual([challenged.code, challenged.status, challenged.outcomeUnknown], ['Bff.ActionConfirmationRequired', 403, false]);
  assert.deepEqual<unknown>(challenged.challenge, challengeBody().challenge);
  // The same call after the verification is the resume: the same id, and it need not ask again.
  assert.deepEqual((await client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE', confirmable: true })).value, { done: true });
  const headers = calls.slice(1).map((call) => new Headers(call.init.headers));
  assert.strictEqual(headers[0]!.get('x-app-action-expected'), '1');
  assert.strictEqual(headers[0]!.get('x-app-request-id'), headers[1]!.get('x-app-request-id'), 'the id of the challenged write');
  // A call that does not ask sends no guard, and a finished write starts a new id.
  await client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE' });
  const last = new Headers(calls.at(-1)!.init.headers);
  assert.isNull(last.get('x-app-action-expected'));
  assert.notStrictEqual(last.get('x-app-request-id'), headers[1]!.get('x-app-request-id'));
});

test('a resume that finished a challenged write ends its request id, so the same write sent again is a new one', async () => {
  const refusal = (status: number, code: string) => () => Response.json({ code }, { status });
  const done = () => Response.json({ state: null, value: { done: true } });
  const resume = '/projects/delete/resume';
  for (const [label, path, answer, ended] of [
    ['a success', resume, done, true],
    ['a one-time answer delivered before', resume, refusal(409, 'Bff.OneTimeResponseAlreadyDelivered'), true],
    ['a write the host already completed', resume, refusal(409, 'Bff.ActionAlreadyCompleted'), true],
    ['a new challenge', resume, () => Response.json(challengeBody(), { status: 403 }), false],
    ['an access refusal', resume, refusal(403, 'Authentication.AccessDenied'), false],
    ['a limit', resume, refusal(429, 'Orders.Busy'), false],
    ['a 5xx', resume, refusal(503, 'Bff.BackendUnavailable'), false],
    ['an unknown outcome', resume, refusal(409, 'Bff.OutcomeUnknown'), false],
    ['no held write', resume, refusal(409, 'Bff.ChallengeExpired'), false],
    ['a network failure', resume, () => new Error('offline'), false],
    ['a cut-off answer', resume, () => new Response('{"state":', { status: 200 }), false],
    ['the verification', '/action-confirmations/verify', done, false],
  ] as const) {
    const challenge = () => Response.json(challengeBody(), { status: 403 });
    const { calls, fetch } = recorder([Response.json(anonymous('t')), challenge(), challenge(), answer(), done(), done()]);
    const client = createClient({ fetch });
    const write = (id: string) => client.operation('/projects/delete', { id }, { method: 'DELETE', confirmable: true });
    const idOf = (call: number) => new Headers(calls[call]!.init.headers).get('x-app-request-id');
    await rejected(write('p1'));
    await rejected(write('p2'));
    await client.operation(path, { originalRequestId: idOf(1) }).catch(() => undefined);
    await write('p1');
    await write('p2');
    assert.strictEqual(idOf(4) !== idOf(1), ended, label);
    assert.strictEqual(idOf(5), idOf(2), `${label}: another held write keeps its id`);
  }
});

test('a repeat still in flight when the resume finishes its write keeps the id when its outcome is unknown, and never touches the id of a later write', async () => {
  const refusal = (status: number, code: string) => () => Response.json({ code }, { status });
  const done = () => Response.json({ state: null, value: { done: true } });
  const write = '/projects/delete';
  const setup = async () => {
    const sends: { id: string | null; answer: (value: Response | Error) => void }[] = [];
    const fetch = ((url: string, init: RequestInit) =>
      url === '/api/state'
        ? Promise.resolve(Response.json(anonymous('t')))
        : new Promise<Response>((resolve, reject) => sends.push({ id: new Headers(init.headers).get('x-app-request-id'), answer: (value) => (value instanceof Error ? reject(value) : resolve(value)) }))) as typeof globalThis.fetch;
    const client = createClient({ fetch });
    // The settled outcome, so that a refusal nobody awaits yet is not an unhandled one.
    const send = async (path: string, body: unknown = { id: 'p1' }) => {
      const at = sends.length;
      const outcome = client.operation(path, body).then(() => undefined, (error: unknown) => error);
      while (sends.length === at) await new Promise((resolve) => setTimeout(resolve));
      return { ...sends[at]!, outcome };
    };
    const first = await send(write);
    first.answer(Response.json(challengeBody(), { status: 403 }));
    await first.outcome;
    const repeat = await send(write);
    assert.strictEqual(repeat.id, first.id);
    const resume = await send(`${write}/resume`, { originalRequestId: first.id });
    resume.answer(done());
    await resume.outcome;
    return { send, repeat };
  };
  for (const [label, answer, kept] of [
    ['a network failure', () => new Error('offline'), true],
    ['a 5xx', refusal(503, 'Bff.BackendUnavailable'), true],
    ['a lost store race', refusal(409, 'Bff.ContextConflict'), true],
    ['a cut-off answer', () => new Response('{"state":', { status: 200 }), true],
    ['a success', done, false],
    ['a refusal', refusal(409, 'Projects.Changed'), false],
  ] as const) {
    const { send, repeat } = await setup();
    repeat.answer(answer());
    await repeat.outcome;
    assert.strictEqual((await send(write)).id === repeat.id, kept, label);

    const later = await setup();
    const second = await later.send(write);
    assert.notStrictEqual(second.id, later.repeat.id, label);
    later.repeat.answer(answer());
    await later.repeat.outcome;
    // The later write is still in flight: a call that joins it finds its id.
    assert.strictEqual((await later.send(write)).id, second.id, `${label}: the later write keeps its own id`);
  }
});

test('a challenge may name every step-up method the Kit speaks, the approval in the app included', async () => {
  const methods = ['deviceKeyApproval', 'totp', 'passkey', 'primary'];
  for (const [named, read] of [[methods, methods], [[...methods, 'totp'], undefined], [['deviceKey'], undefined]] as const) {
    const { fetch } = recorder([Response.json({ status: 'anonymous', csrf: 'tok' }), Response.json(challengeBody({ methods: named }), { status: 403 })]);
    const challenged = await rejected(createClient({ fetch }).operation('/projects/delete', { id: 'p1' }, { method: 'DELETE', confirmable: true }));
    assert.deepEqual<unknown>(challenged.challenge?.methods, read);
  }
});

test('an ephemeral call keeps no request id: forty aborted searches leave a challenged write its id', async () => {
  for (const ephemeral of [true, false]) {
    let searching: AbortController | undefined;
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url === '/api/state') return Response.json({ status: 'anonymous', csrf: 'tok' });
      if (url === '/api/search') {
        searching!.abort();
        throw new DOMException('aborted', 'AbortError');
      }
      return calls.filter((call) => call.url === '/api/projects/delete').length === 1 ? Response.json(challengeBody(), { status: 403 }) : Response.json({ state: null, value: { done: true } });
    }) as unknown as typeof globalThis.fetch;
    const client = createClient({ fetch });
    await rejected(client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE', confirmable: true }));
    for (let index = 0; index < 40; index++) {
      searching = new AbortController();
      const outcome = await client.operation('/search', { query: `order ${index}` }, { signal: searching.signal, ephemeral }).then(() => 'answered', operationOutcome);
      assert.strictEqual(outcome, 'aborted');
    }
    await client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE', confirmable: true });
    const ids = (url: string) => calls.filter((call) => call.url === url).map((call) => new Headers(call.init.headers).get('x-app-request-id'));
    const [challenged, resumed] = ids('/api/projects/delete');
    assert.strictEqual(challenged === resumed, ephemeral, ephemeral ? 'the resume carries the held id' : 'without it the searches push the held id out');
    assert.strictEqual(new Set(ids('/api/search')).size, 40, 'every search sends an id of its own');
  }
});

test('the request id of a challenged write lives until the challenge expires, past the usual five minutes', async () => {
  // Date.now is swapped by hand: the workers shim has no vi.
  const realNow = Date.now;
  let now = Date.parse('2026-12-04T10:00:00.000Z');
  Date.now = () => now;
  try {
    for (const [expiresAt, same] of [['2026-12-04T10:20:00.000Z', true], ['2026-12-04T10:03:00.000Z', false]] as const) {
      const { calls, fetch } = recorder([
        Response.json({ status: 'anonymous', csrf: 'tok' }),
        Response.json(challengeBody({ expiresAt }), { status: 403 }),
        Response.json({ state: null, value: { done: true } }),
      ]);
      const client = createClient({ fetch });
      await rejected(client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE', confirmable: true }));
      now = Date.parse('2026-12-04T10:06:00.000Z');
      await client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE', confirmable: true });
      const [first, second] = calls.slice(1).map((call) => new Headers(call.init.headers).get('x-app-request-id'));
      assert.strictEqual(first === second, same, expiresAt);
      now = Date.parse('2026-12-04T10:00:00.000Z');
    }
  } finally {
    Date.now = realNow;
  }
});

test('the guard header name is an option, and any other refusal still ends the request id', async () => {
  const { calls, fetch } = recorder([
    Response.json({ status: 'anonymous', csrf: 'tok' }),
    Response.json({ code: 'Bff.ActionConfirmationUnavailable', source: 'bff' }, { status: 409 }),
    Response.json({}),
  ]);
  const client = createClient({ fetch, headers: { actionExpected: 'X-Shop-Confirmable' } });
  const refused = await rejected(client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE', confirmable: true }));
  assert.deepEqual([refused.code, refused.status, refused.challenge], ['Bff.ActionConfirmationUnavailable', 409, undefined]);
  await client.operation('/projects/delete', { id: 'p1' }, { method: 'DELETE' });
  const [first, second] = calls.slice(1).map((call) => new Headers(call.init.headers));
  assert.strictEqual(first!.get('x-shop-confirmable'), '1');
  assert.notStrictEqual(first!.get('x-app-request-id'), second!.get('x-app-request-id'));
});

test('a challenge member that is not the BFF\'s shape reads as no challenge', async () => {
  const bad: Record<string, unknown>[] = [
    { reason: 'other' },
    { originalRequestId: '' },
    { resource: 'project' },
    { methods: ['sms'] },
    { phrase: { text: 'x' } },
    { assurance: { level: 'multiFactor' } },
    { count: -1 },
    { attemptsLeft: 'five' },
    { expiresAt: 5 },
  ];
  for (const members of bad) {
    const error = await requestError(Response.json(challengeBody(members), { status: 403 }));
    assert.strictEqual(error.code, 'Bff.ActionConfirmationRequired', JSON.stringify(members));
    assert.isUndefined(error.challenge, JSON.stringify(members));
  }
  const elsewhere = await requestError(Response.json({ ...challengeBody(), code: 'Orders.Locked' }, { status: 403 }));
  assert.isUndefined(elsewhere.challenge, 'only the challenge code carries one');
  const without = await requestError(Response.json({ code: 'Bff.ActionConfirmationRequired' }, { status: 403 }));
  assert.isUndefined(without.challenge);
  const open = await requestError(Response.json(challengeBody({ phrase: null, assurance: null, methods: [] }), { status: 403 }));
  assert.deepEqual([open.challenge?.phrase, open.challenge?.assurance, open.challenge?.methods], [null, null, []]);
});

test('keepalive sends the kept token at once with keepalive, drops the answer and sends nothing before a token is held', async () => {
  const { calls, fetch } = recorder([Response.json({ csrf: 'c1', status: 'anonymous' }), Response.json({ ok: true })]);
  const client = createClient({ fetch, apiBase: '/bff' });
  assert.isFalse(client.keepalive('/presence/order/1/leave', { clientId: 'x' }), 'no token yet');
  assert.strictEqual(calls.length, 0);
  await client.state();
  assert.isTrue(client.keepalive('/presence/order/1/leave', { clientId: 'x' }));
  assert.strictEqual(calls.length, 2, 'the request left in the same tick');
  const sent = calls[1]!;
  assert.strictEqual(sent.url, '/bff/presence/order/1/leave');
  assert.deepEqual([sent.init.method, sent.init.keepalive, sent.init.credentials, sent.init.body], ['POST', true, 'same-origin', '{"clientId":"x"}']);
  const headers = new Headers(sent.init.headers);
  assert.strictEqual(headers.get('x-app-csrf'), 'c1');
  assert.match(headers.get('x-app-request-id')!, /^[0-9a-f]{32}$/);
});

test('keepalive survives a send that fails at once or later', async () => {
  const failing = createClient({
    fetch: (async (url: string) => {
      if (url.endsWith('/state')) return Response.json({ csrf: 'c1', status: 'anonymous' });
      throw new Error('offline');
    }) as unknown as typeof globalThis.fetch,
  });
  await failing.state();
  assert.isTrue(failing.keepalive('/x'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const throwing = createClient({
    fetch: ((url: string) => {
      if (url.endsWith('/state')) return Promise.resolve(Response.json({ csrf: 'c1', status: 'anonymous' }));
      throw new TypeError('bad init');
    }) as unknown as typeof globalThis.fetch,
  });
  await throwing.state();
  assert.isFalse(throwing.keepalive('/x'));
});

test('keepalive refuses a path that is not a plain path under the API base', async () => {
  const { calls, fetch } = recorder([Response.json({ csrf: 'c1', status: 'anonymous' })]);
  const client = createClient({ fetch });
  await client.state();
  for (const path of ['//evil.example/x', '/\\evil.example', 'https://evil.example/x', 'x', '', undefined as unknown as string]) assert.isFalse(client.keepalive(path), String(path));
  assert.strictEqual(calls.length, 1, 'nothing was sent');
});

test('requestError keeps the fields of a validation error within their bounds', async () => {
  const read = (fields: unknown) => requestError(Response.json({ code: 'Validation.General', fields }, { status: 400 }));
  const named = await read([{ field: 'lines[0].postalCode', code: 'NotEmptyValidator', description: 'canary' }, { field: 'name', code: 'Customer.TooLong', max: 80 }]);
  assert.deepEqual(named.fields, [{ field: 'lines[0].postalCode', code: 'NotEmptyValidator' }, { field: 'name', code: 'Customer.TooLong', max: 80 }]);
  const bad = [{ field: 'a b', code: 'X' }, { field: 'a'.repeat(101), code: 'X' }, { field: 'name', code: 'Bff.X' }, { field: 'name', code: 'c'.repeat(65) }, { field: 'name', code: 'X', max: '1' }, null, 'name'];
  assert.isUndefined((await read(bad)).fields);
  assert.lengthOf((await read([...bad, ...Array.from({ length: 25 }, (_, index) => ({ field: `f${index}`, code: 'X' }))])).fields!, 20);
  for (const fields of [undefined, 'name', {}, []]) assert.isUndefined((await read(fields)).fields);
});
