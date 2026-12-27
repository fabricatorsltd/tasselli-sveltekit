// The BFF as the browser sees it, answered by page.route: the wire shapes of `/ceremonies`.
import type { Page, Route } from '@playwright/test';

export const identity = (overrides: Record<string, unknown> = {}) => ({
  userId: '0f8fad5b-d9cb-469f-a165-70867728950e',
  authority: 'app',
  session: { id: 's1', assurance: 'primary', authenticatedAt: '2026-01-01T00:00:00Z', absoluteExpiresAt: '2026-02-01T00:00:00Z', restriction: null, elevation: null },
  degradedRecovery: false,
  factors: { password: true, totp: false, passkeys: 0, recoveryCodes: false },
  mfa: { required: false, setupRequired: false, enforceFrom: null, allowedFactors: ['totp', 'passkey'] },
  password: { changeRequired: false, policy: { minimumLength: 12, maximumLength: 128, minimumCharacterClasses: 0 } },
  loginMethods: ['password', 'passkey'],
  stepUp: { assurance: 'primary', methods: ['primary'] },
  reauthentication: { password: true, providers: [] },
  product: null,
  ...overrides,
});

export const authenticated = (overrides: Record<string, unknown> = {}, binding = 'binding-1') => ({ status: 'authenticated', identity: identity(overrides), csrf: 'csrf-1', binding });
export const anonymous = (extra: Record<string, unknown> = {}) => ({ status: 'anonymous', csrf: 'csrf-1', ...extra });

export interface Seen {
  method: string;
  path: string;
  body: unknown;
}

type Answer = { status?: number; body?: unknown } | ((body: any, seen: Seen[], query: URLSearchParams) => { status?: number; body?: unknown });

/** Answers `/api/...` calls: a map from `"METHOD /path"` to an answer. Anything else fails the test. Records what was sent. */
export async function bff(page: Page, answers: Record<string, Answer>): Promise<Seen[]> {
  const seen: Seen[] = [];
  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const path = pathname.replace(/^\/api/, '');
    const key = `${request.method()} ${path}`;
    const text = request.postData();
    const body = text ? JSON.parse(text) : undefined;
    seen.push({ method: request.method(), path, body });
    const answer = answers[key];
    if (!answer) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'Test.Unexpected', detail: key }) });
    const { status = 200, body: payload } = typeof answer === 'function' ? answer(body, seen, searchParams) : answer;
    if (status === 204) return route.fulfill({ status });
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload ?? {}) });
  });
  return seen;
}

export const refusal = (code: string, status = 409) => ({ status, body: { code, source: 'bff' } });
