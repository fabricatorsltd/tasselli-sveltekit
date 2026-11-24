import { createClient } from '@fabricatorsltd/tasselli-sveltekit-presentation/client';
import type { RequestHandler } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { ceremonyTable, createCeremonies } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer } from './context.ts';
import { createElevation } from './elevation.ts';
import { createSession } from './session.ts';
import {
  fakeSend,
  foundationAuthenticationState,
  foundationCookie,
  foundationGrantCookies,
  foundationLoginSignedIn,
  foundationSessionContext,
  foundationSessionResponse,
  foundationSuccessResponse,
  memoryContextStore,
  requestEvent,
} from './testing.ts';

// The presentation client against the BFF ceremonies, through an in-memory browser with its cookie jar.

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.repeat(40),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.repeat(43),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

test('a password login that met a backend 5xx succeeds on retry with the outcome Foundation replays', async () => {
  const sentIds: string[] = [];
  const grant = () => {
    const headers = new Headers();
    for (const line of foundationGrantCookies({ client: 'binding-2' })) headers.append('set-cookie', line);
    return foundationSuccessResponse(foundationLoginSignedIn(), { headers });
  };
  const fake = fakeSend(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === '/auth/session/browser/context') {
      return foundationSessionResponse(foundationSessionContext({ csrfToken: 'csrf-1' }), { cookies: [foundationCookie('__Host-foundation-client', 'binding-1')] });
    }
    if (path === '/auth/identity/login/browser/password') {
      sentIds.push(((await request.json()) as { requestId: string }).requestId);
      // The first send reached the backend but its answer failed; Foundation answers the same step id with the grant.
      return sentIds.length === 1 ? new Response(null, { status: 502 }) : grant();
    }
    if (path === '/auth/identity/state') return foundationSuccessResponse(foundationAuthenticationState());
    throw new Error(`unexpected ${path}`);
  });
  const table = ceremonyTable({ enable: ['/login/password'] });
  const layer = createContextLayer({ config, store: memoryContextStore() });
  const session = createSession({ layer, transport: { config, send: fake.send, routes: table.routes } });
  const ceremonies = createCeremonies({ config, session, elevation: createElevation({ session }), table });
  const routes: Record<string, RequestHandler> = { '/api/state': ceremonies.getState, '/api/login/password': ceremonies.operation('/login/password') };

  const jar = new Map<string, string>();
  const browserFetch = (async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const event = requestEvent({
      url: `https://app.example${input}`,
      method,
      headers: { ...(init.headers as Record<string, string>), ...(method === 'GET' ? {} : { origin: 'https://app.example' }) },
      body: init.body as string | undefined,
      cookies: Object.fromEntries(jar),
    });
    const response = await routes[input]!(event);
    for (const write of event.cookieWrites) {
      if (write.value === undefined) jar.delete(write.name);
      else jar.set(write.name, write.value);
    }
    return response;
  }) as unknown as typeof fetch;

  const client = createClient({ fetch: browserFetch });
  const body = { login: 'ada@example.com', password: 'correct horse' };
  const failed = await client.operation('/login/password', body).catch((error: unknown) => error as { code: string; status: number });
  assert.deepEqual([(failed as { code: string }).code, (failed as { status: number }).status], ['Backend.RequestFailed', 502]);
  const answer = await client.operation<{ status: string }>('/login/password', body);
  assert.strictEqual(answer.value?.status, 'signedIn');
  assert.strictEqual(answer.state?.status, 'authenticated');
  assert.strictEqual(sentIds.length, 2);
  assert.strictEqual(sentIds[1], sentIds[0], 'the backend saw the same step id, so it replayed instead of signing in twice');
});
