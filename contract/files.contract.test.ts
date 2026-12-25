// Files through the Kit's BFF (RFC 0028) against the contract host's own routes (contract/tasselli-host/Files.cs): a form and
// raw bytes up, a file down, a session that lapsed or ended meanwhile, a step-up and a signed body. They need nothing of
// Tasselli but its session and its step-up, so every supported version runs them.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { afterEach, assert, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { fileResponse, forwardUpload, withUpload } from '@tasselli/sveltekit-bff/files';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';
import { errorResponse } from '@tasselli/sveltekit-bff/transport';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = setting('CONTRACT_BACKEND');
const publicOrigin = setting('CONTRACT_PUBLIC_ORIGIN');
const bffSecret = setting('CONTRACT_BFF_SECRET');
const login = setting('CONTRACT_LOGIN');
const password = setting('CONTRACT_PASSWORD');
const contextCookie = '__Host-app-context';
const stateKey = randomBytes(32).toString('base64url');
const files = '/contract/files';
const sensitive = '/contract/files/sensitive';
const signed = '/contract/files/signed';
const signatureHeader = 'x-contract-signature';
const binary = 'application/octet-stream';

const config = defineBffConfig(
  () => ({
    publicOrigin,
    backendOrigin: 'https://api.contract.test',
    bffSecret,
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/contract',
    stateKey,
    singleNode: 'true',
  }),
  { sealedContext: true },
);

const nextId = () => `files-${randomBytes(12).toString('hex')}`;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
let exchanged: string[] = [];

afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

// RFC 6238 with Tasselli's parameters (SHA-1, 6 digits, 30 seconds).
function totp(secret: string, at: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const step = Buffer.alloc(8);
  step.writeBigInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', key).update(step).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function hostNow(advanceSeconds = 0): Promise<number> {
  const response = await fetch(`${backend}/contract/test/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds }) });
  assert.equal(response.status, 200);
  return Date.parse(((await response.json()) as { now: string }).now);
}

// How often an upload route of the host ran for this key, as the host counted it.
async function runs(key: string): Promise<number> {
  const response = await fetch(`${backend}/contract/test/files/runs/${key}`);
  assert.equal(response.status, 200);
  return ((await response.json()) as { runs: number }).runs;
}

type Body = Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
interface RequestInput {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Body;
}
interface Sent {
  path: string;
  status: number;
  key: string | null;
  sha256: string;
}

// One browser: the BFF with its own store, the context cookie and the routes a product writes for its files.
function browser() {
  const exchanges: string[] = [];
  exchanged = exchanges;
  // Every file the BFF sent the host, the refused ones too.
  const sent: Sent[] = [];
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({
      origin: backend,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(input instanceof Request ? input.url : input);
        const headers = new Headers(init?.headers);
        const response = await fetch(input, init);
        const code = response.status < 400 ? '' : ` ${/"code":"([^"]+)"/.exec(await response.clone().text())?.[1] ?? ''}`;
        exchanges.push(`${init?.method ?? 'GET'} ${pathname} ${response.status}${headers.has('x-tasselli-step-up') ? ' (proof)' : ''}${code}`);
        if (init?.body instanceof Blob) {
          sent.push({ path: pathname, status: response.status, key: headers.get('idempotency-key'), sha256: sha256(new Uint8Array(await init.body.arrayBuffer())) });
        }
        return response;
      },
    }),
    routes: [
      { method: 'POST', path: /^\/contract\/files(?:\/sensitive)?$/, idempotent: true, upload: { types: ['multipart/form-data', binary], maxBytes: 4_194_304 } },
      { method: 'GET', path: /^\/contract\/files\/[0-9a-f-]{36}$/, download: true },
      { method: 'POST', path: /^\/contract\/files\/signed$/, upload: { types: ['application/json'], maxBytes: 65_536 } },
    ],
    extraHeaders: (event, { path }) => (path === signed ? { [signatureHeader]: event.request.headers.get(signatureHeader) ?? '' } : undefined),
    ceremonies: ceremonyTable(),
  });
  let id: string | undefined;
  let csrf: string | undefined;

  async function send(handler: (event: any) => Response | Promise<Response>, { url = `${publicOrigin}/api/state`, method = 'GET', headers = {}, body }: RequestInput = {}) {
    const event = requestEvent({ url, method, headers, cookies: id ? { [contextCookie]: id } : {} });
    if (body !== undefined) Object.assign(event, { request: new Request(url, { method, headers, body, duplex: 'half' } as RequestInit) });
    const response = await handler(event);
    const context = event.cookieWrites.filter((write) => write.name === contextCookie).at(-1);
    if (context?.value) id = context.value;
    return response;
  }
  async function state() {
    const body = await (await send(bff.getState)).json();
    csrf = body.csrf;
    return body;
  }
  const own = () => ({ origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'x-app-csrf': csrf! });
  async function op(path: string, input: unknown = {}) {
    if (!csrf) await state();
    const response = await send(bff.operation(path), {
      method: 'POST',
      url: `${publicOrigin}/api${path}`,
      headers: { ...own(), 'content-type': 'application/json', 'x-app-request-id': nextId() },
      body: JSON.stringify(input),
    });
    const body = await response.json();
    if (body?.state?.csrf) csrf = body.state.csrf;
    return { status: response.status, body };
  }
  async function signIn(name = login) {
    const answer = await op('/login/password', { login: name, password });
    assert.equal(answer.body.state?.status, 'authenticated', JSON.stringify(answer.body));
  }

  // The page sends a file with fetch: bytes given whole declare their length, a stream does not.
  async function upload(body: Body, contentType: string, key: string, { path = files, action = 'plain' as 'plain' | 'stepUp' } = {}) {
    const response = await send(
      async (event) => {
        try {
          const result =
            action === 'stepUp'
              ? await withUpload(bff, event, path, (context, file) => bff.elevation.stepUpWrite<any>(event, context, path, undefined, { ...file }), { stepUp: true })
              : await withUpload(bff, event, path, (context, file) => bff.session.authenticatedUpstream<any>(event, context, path, { method: 'POST', ...file }));
          return Response.json(result.data.value);
        } catch (error) {
          return errorResponse(error, event);
        }
      },
      {
        method: 'POST',
        url: `${publicOrigin}/api/files`,
        headers: { ...own(), 'content-type': contentType, 'idempotency-key': key, ...(body instanceof Uint8Array ? { 'content-length': String(body.length) } : {}) },
        body,
      },
    );
    return { status: response.status, body: await response.json() };
  }
  const download = (file: string) =>
    send(
      async (event) => {
        try {
          return await bff.layer.withContext(event, async (context) => fileResponse(await bff.session.call(event, context, `${files}/${file}`)));
        } catch (error) {
          return errorResponse(error, event);
        }
      },
      { url: `${publicOrigin}/api/files/${file}` },
    );
  // Somebody else's server sends it: no cookie, no Origin, no CSRF token.
  async function webhook(body: Uint8Array<ArrayBuffer>, signature: string) {
    const url = `${publicOrigin}/api/webhooks/contract`;
    const headers = { 'content-type': 'application/json', 'content-length': String(body.length), [signatureHeader]: signature };
    const event = Object.assign(requestEvent({ url, method: 'POST' }), { request: new Request(url, { method: 'POST', headers, body }) });
    try {
      const result = await forwardUpload(bff.transport, event, signed, (file) => bff.transport.upstream<any>(event, signed, { method: 'POST', ...file }));
      return { status: result.status, body: result.data.value };
    } catch (error) {
      const response = errorResponse(error, event);
      return { status: response.status, body: await response.json() };
    }
  }

  return { state, op, signIn, upload, download, webhook, exchanges, sent };
}

// A form as a browser writes it, with its boundary.
async function formOf(bytes: Uint8Array<ArrayBuffer>, name: string, title: string) {
  const form = new FormData();
  form.set('title', title);
  form.set('file', new File([bytes], name, { type: binary }));
  const written = new Response(form);
  return { type: written.headers.get('content-type')!, bytes: new Uint8Array(await written.arrayBuffer()) };
}

const random = (size: number) => new Uint8Array(randomBytes(size));
// Letters with accents, a script without ASCII and a percent sign.
const fileName = 'Perch\u00e9 \u65e5\u672c 100%.bin';

test('a form with a binary file and raw bytes of one type arrive at the real host as they were sent', async () => {
  const b = browser();
  await b.signIn();
  const bytes = random(300_000);
  const form = await formOf(bytes, fileName, 'Citt\u00e0');
  const stored = await b.upload(form.bytes, form.type, nextId());
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  const { id, ...part } = stored.body;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(part, { title: 'Citt\u00e0', name: fileName, type: binary, length: bytes.length, sha256: sha256(bytes) });

  const raw = await b.upload(bytes, binary, nextId());
  assert.deepEqual([raw.status, raw.body.type, raw.body.length, raw.body.sha256], [200, binary, bytes.length, sha256(bytes)], JSON.stringify(raw.body));
});

test('a file of the real host arrives with its bytes, its length and a name beyond ASCII; its refusal stays an error', async () => {
  const b = browser();
  await b.signIn();
  const bytes = random(300_000);
  const form = await formOf(bytes, fileName, 'x');
  const { id } = (await b.upload(form.bytes, form.type, nextId())).body;

  const response = await b.download(id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), String(bytes.length));
  assert.equal(response.headers.get('content-type'), binary);
  const disposition = response.headers.get('content-disposition')!;
  assert.match(disposition, /^attachment; /);
  assert.equal(decodeURIComponent(/filename\*=UTF-8''([^;]+)$/.exec(disposition)?.[1] ?? ''), fileName);
  assert.equal(sha256(new Uint8Array(await response.arrayBuffer())), sha256(bytes));

  const missing = await b.download('00000000-0000-4000-8000-000000000000');
  const { code, source, status } = await missing.json();
  assert.deepEqual([missing.status, code, source, status], [404, 'Contract.FileNotFound', 'backend', 404]);
  assert.isNull(missing.headers.get('content-disposition'));
});

test('an upload the real host refuses for a lapsed access token is sent again after the refresh, with the same bytes and key', async () => {
  const b = browser();
  await b.signIn();
  // More than the 1 MiB the host buffers of a body it has not read, since it refuses before the route.
  const bytes = random(3_000_000);
  const key = nextId();
  await hostNow(90);
  const from = b.exchanges.length;
  const stored = await b.upload(bytes, binary, key);
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.equal(stored.body.sha256, sha256(bytes));
  assert.deepEqual(b.exchanges.slice(from), [`POST ${files} 401 Authentication.InvalidSession`, 'POST /auth/session/browser/refresh 200', `POST ${files} 200`]);
  assert.deepEqual(b.sent, [
    { path: files, status: 401, key, sha256: sha256(bytes) },
    { path: files, status: 200, key, sha256: sha256(bytes) },
  ]);
  assert.equal(await runs(key), 1, 'the route ran once, after the refusal');
});

test('a sign-out in another tab while the file is read: 409, and the real host gets no call for it', async () => {
  const b = browser();
  await b.signIn();
  const bytes = random(200_000);
  // Nothing is read ahead, so the second pull says that the BFF took the first half and waits for the rest.
  const slow = (between: () => Promise<void>) => {
    let pulls = 0;
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (++pulls === 1) return controller.enqueue(bytes.slice(0, 100_000));
          await between();
          controller.enqueue(bytes.slice(100_000));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
  };

  const staying = nextId();
  const stored = await b.upload(slow(async () => {}), binary, staying);
  assert.deepEqual([stored.status, stored.body.sha256], [200, sha256(bytes)], JSON.stringify(stored.body));
  assert.equal(await runs(staying), 1);

  const leaving = nextId();
  let signOut: { status: number; body: any } | undefined;
  const from = b.exchanges.length;
  const refused = await b.upload(slow(async () => void (signOut = await b.op('/session/sign-out'))), binary, leaving);
  assert.deepEqual([signOut?.status, signOut?.body.state?.status], [200, 'anonymous'], JSON.stringify(signOut?.body));
  assert.deepEqual([refused.status, refused.body.code, refused.body.source], [409, 'Bff.BindingChanged', 'bff']);
  assert.notInclude(b.exchanges.slice(from).join('\n'), files);
  assert.equal(await runs(leaving), 0);
  assert.equal((await b.state()).status, 'anonymous');
});

test('a file behind a recent second factor: the real host refuses it, the BFF asks before it travels, and a held TOTP proof opens the window it goes with', async () => {
  const b = browser();
  await b.signIn('files@contract.test');
  // Without a proof held, the enrollment leaves the session at one factor.
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const secret = begun.body.value.sharedSecret as string;
  const enrolled = await b.op('/factors/totp/enrollment/complete', { code: totp(secret, await hostNow()) });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  assert.equal((await b.state()).identity.session.assurance, 'primary');
  const bytes = random(200_000);
  const key = nextId();

  // The route wants it: without the option the refusal is the host's own.
  const plain = await b.upload(bytes, binary, key, { path: sensitive });
  assert.deepEqual([plain.status, plain.body.code, plain.body.source], [401, 'Authentication.StepUpRequired', 'backend'], JSON.stringify(plain.body));

  const before = b.exchanges.length;
  let read = false;
  const unread = new ReadableStream<Uint8Array>({ pull: (controller) => ((read = true), controller.close()) }, { highWaterMark: 0 });
  const asked = await b.upload(unread, binary, key, { path: sensitive, action: 'stepUp' });
  assert.deepEqual([asked.status, asked.body.code, asked.body.source], [409, 'Bff.StepUpRequired', 'bff']);
  assert.isFalse(read, 'the file was not read');
  assert.deepEqual(b.exchanges.slice(before), [], 'nothing was sent');
  assert.equal(await runs(key), 0);

  // A later time step than the enrollment's, which Tasselli has spent, and an access token renewed after it.
  await hostNow(61);
  assert.equal((await b.state()).status, 'authenticated');
  assert.equal((await b.op('/step-up/totp')).status, 200);
  const proven = await b.op('/step-up/totp/complete', { code: totp(secret, await hostNow()) });
  assert.equal(proven.status, 200, JSON.stringify(proven.body));
  const from = b.exchanges.length;
  const stored = await b.upload(bytes, binary, key, { path: sensitive, action: 'stepUp' });
  assert.deepEqual([stored.status, stored.body.sha256], [200, sha256(bytes)], JSON.stringify(stored.body));
  // The proof goes to the exchange, and the file without one.
  assert.deepEqual(b.exchanges.slice(from), ['POST /auth/session/browser/elevate 200', `POST ${sensitive} 200`]);
  assert.equal(await runs(key), 1);
  const { identity } = await b.state();
  assert.equal(identity.session.elevation?.assurance, 'multiFactor');
});

test('a signed body reaches the real host byte for byte, without a session', async () => {
  const b = browser();
  // A byte order mark, two spaces, a number and an escape that no parser writes back the same way.
  const body = new Uint8Array(Buffer.from('\ufeff{ "amount":  1.50, "name": "Citt\\u00e0 \u00e8" }\r\n', 'utf8'));
  const signature = createHmac('sha256', 'contract-signed-body').update(body).digest('hex');
  assert.deepEqual(await b.webhook(body, signature), { status: 200, body: { length: body.length } });

  const other = createHmac('sha256', 'contract-signed-body').update(body.slice(3)).digest('hex');
  const refused = await b.webhook(body, other);
  assert.deepEqual([refused.status, refused.body.code, refused.body.source], [401, 'Contract.SignatureRejected', 'backend']);
  assert.deepEqual(b.exchanges, [`POST ${signed} 200`, `POST ${signed} 401 Contract.SignatureRejected`]);
});
