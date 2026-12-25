import type { Send } from '@tasselli/sveltekit-bff/transport';

// An in-process backend behind the send port, as a service binding would be. It answers Tasselli envelopes and
// echoes what the BFF sent, so the smoke test can check the request the transport built. The session routes answer as
// Tasselli 0.29 does: a binding with its CSRF token, an email link, a password login and the authentication state.

const BFF_SECRET = 'fixture-secret-'.padEnd(40, 'x');
const cookie = (name: string, value: string) => `__Host-tasselli-${name}=${value}; expires=${new Date(Date.now() + 3_600_000).toUTCString()}; path=/; secure; samesite=lax; httponly`;

function envelope(value: unknown, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const line of cookies) headers.append('set-cookie', line);
  return new Response(JSON.stringify({ isSuccess: true, value, error: null }), { status, headers });
}

const challengeId = `${'h'.repeat(21)}g.${'c'.repeat(42)}w`;

function session(request: Request, path: string): Response | Promise<Response> | undefined {
  const sent = request.headers.get('cookie') ?? '';
  const csrf = request.headers.get('x-session-csrf');
  if (path === '/auth/session/browser/context') {
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.append('set-cookie', cookie('client', 'binding-1'));
    return new Response(JSON.stringify({ csrfToken: 'backend-csrf-1', requestId: 'r'.repeat(43) }), { headers });
  }
  if (path.startsWith('/auth/identity/login/') && (csrf !== 'backend-csrf-1' || !sent.includes('__Host-tasselli-client=binding-1'))) {
    return Response.json({ isSuccess: false, value: null, error: { code: 'Authentication.CsrfRejected', description: '', type: 9 } }, { status: 403 });
  }
  if (path === '/auth/identity/login/browser/email-link') return envelope({}, 202);
  if (path === '/auth/identity/login/browser/password') {
    const now = Date.now();
    const grant = { status: 'signedIn', session: { id: '8f0c1e2a-0000-4000-8000-000000000001', userId: '0f8fad5b-d9cb-469f-a165-70867728950e', authority: 'app', assurance: 1, authenticatedAt: new Date(now).toISOString(), absoluteExpiresAt: new Date(now + 86_400_000).toISOString() }, csrfToken: 'backend-csrf-2' };
    return envelope(grant, 200, [cookie('access', 'a1'), cookie('refresh', 'r1'), cookie('client', 'binding-2')]);
  }
  // Tasselli 0.30's email confirmation in Code mode, for the signed-in fixture person: the code is always 123456.
  if (path.startsWith('/auth/identity/email-confirmation/')) {
    if (!sent.includes('__Host-tasselli-access=a1') || csrf !== 'backend-csrf-2') return Response.json({ isSuccess: false, value: null, error: { code: 'Authentication.InvalidSession', description: '', type: 10 } }, { status: 401 });
    if (path.endsWith('/request')) return envelope({ mode: 'code', codeFormat: 'numeric', challengeId: challengeId, expiresAt: new Date(Date.now() + 600_000).toISOString() }, 202);
    return request.json().then((body: { challengeId?: string; code?: string }) =>
      body.challengeId === challengeId && body.code === '123456'
        ? envelope({ confirmed: true, address: 'ada@example.com' })
        : Response.json({ isSuccess: false, value: null, error: { code: 'Authentication.EmailConfirmationWrongCode', description: '', type: 2 } }, { status: 400 }),
    );
  }
  if (path === '/auth/session/browser/logout') {
    const headers = new Headers();
    for (const name of ['access', 'refresh']) headers.append('set-cookie', `__Host-tasselli-${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; secure; samesite=lax; httponly`);
    return new Response(null, { status: 204, headers });
  }
  if (path === '/auth/identity/state') {
    if (!sent.includes('__Host-tasselli-access=a1')) return Response.json({ isSuccess: false, value: null, error: { code: 'Authentication.InvalidSession', description: '', type: 10 } }, { status: 401 });
    const now = Date.now();
    return envelope({
      version: 2,
      userId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      authority: 'app',
      session: { id: '8f0c1e2a-0000-4000-8000-000000000001', assurance: 'primary', authenticatedAt: new Date(now).toISOString(), absoluteExpiresAt: new Date(now + 86_400_000).toISOString(), restriction: null, elevation: null },
      degradedRecovery: false,
      factors: { password: true, totp: false, passkeys: 0, recoveryCodes: false },
      mfa: { required: false, setupRequired: false, enforceFrom: null, allowedFactors: ['totp', 'passkey'] },
      loginMethods: ['password'],
      stepUp: { assurance: 'primary', methods: ['primary'] },
      reauthentication: { password: true, providers: [] },
      tenants: [],
      tenantsTruncated: false,
      product: null,
    });
  }
  return undefined;
}

let confirmations = 0;

// The product's Apple begin and Tasselli's form_post callback: the callback answers a local redirect only for the form
// the provider posted, so the smoke test can tell the post reached the backend intact.
function oidc(request: Request, path: string, body: string): Response | undefined {
  if (path === '/auth/oidc/apple/begin' && request.method === 'POST') {
    return new Response(null, { status: 302, headers: { location: 'https://appleid.apple.com/auth/authorize?client_id=app&response_mode=form_post&state=s1' } });
  }
  if (path === '/auth/oidc/callback/apple' && request.method === 'POST') {
    const valid = request.headers.get('content-type') === 'application/x-www-form-urlencoded' && body === 'code=c1&state=s1';
    return new Response(null, { status: 302, headers: { location: valid ? '/sign-in/oidc' : 'https://evil.example/' } });
  }
  if (path === '/product/external/google/begin' && request.method === 'POST') {
    return Response.json({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=app&state=s2' });
  }
  if (path === `/auth/external/return/${'0a'.repeat(32)}`) return new Response(null, { status: 302, headers: { location: '/sign-in/oidc' } });
  return undefined;
}

export const fakeBackend: Send = () => ({
  origin: 'https://api.example',
  fetch: async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.headers.get('x-bff-secret') !== BFF_SECRET) return new Response(null, { status: 401 });
    const answered = session(request, url.pathname) ?? oidc(request, url.pathname, await request.clone().text());
    if (answered) return answered;
    // The product's confirmation route: counts every call, so the smoke test can tell a page GET never reached it.
    if (url.pathname === '/account/email-confirmation') return envelope({ calls: ++confirmations });
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    if (url.pathname === '/orders/404') {
      return Response.json(
        { isSuccess: false, value: null, error: { code: 'Orders.NotFound', description: '', type: 3 }, traceId },
        { status: 404, headers: { 'X-Tasselli-TraceId': traceId } },
      );
    }
    const value = {
      bffSecret: request.headers.get('x-bff-secret') === BFF_SECRET,
      timeZone: request.headers.get('x-timezone'),
      locale: request.headers.get('x-locale'),
      traceparent: request.headers.get('traceparent'),
      cookie: request.headers.get('cookie'),
      authorization: request.headers.get('authorization'),
    };
    return Response.json({ isSuccess: true, value, error: null }, { headers: { 'set-cookie': 'internal=1', 'x-internal': 'hidden' } });
  },
});
