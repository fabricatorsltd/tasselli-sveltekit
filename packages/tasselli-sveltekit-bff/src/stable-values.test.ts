import { assert, test } from 'vitest';
import { ceremonyTable, createCeremonies, oidcBegin } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer } from './context.ts';
import { developmentContextStore } from './context-development.ts';
import { createElevation, tasselliStepUpHeader } from './elevation.ts';
import { csrfTokenFor, unseal, unsealFlow, unsealRemembered } from './internal/crypto.ts';
import { realtimeSinkKey, realtimeSinkVersion } from './internal/realtime-sink.ts';
import { recordName } from './internal/record-name.ts';
import { rememberedCookieName } from './internal/remembered.ts';
import { google, providerRegistry } from './providers.ts';
import { createSession, sealedContext, tasselliBridgeCookies, tasselliSessionPaths } from './session.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliCookie, tasselliSessionContext, tasselliSessionResponse } from './testing.ts';
import { tasselliHeaders } from './transport.ts';

// What a deploy must not change: browsers and stores hold these, and a rollback reads them again.

const stateKey = 'q'.padEnd(43, '01234');
const browser = 'i'.repeat(43);
const csrf = 'HQfA7ldjN_HMoYfzR54rn_ccR05KrcG9zcthVeHRt1U';
// Expires in 2100.
const record = { schema: 1, expiresAt: 4102444800000, cookies: {}, product: null, preferredLocale: 'it' };
const sealedRecord = '5h3HmEC-Iv5CKE8qY3yU5UJc0b2NBVGPmQxS236K5-YVcQDOHTdL5CvkNg-wkIJ4WiYqTCCxdXWu6Ts2czl22Va_lOM8x2cQvBtUG_Mju8eF5vXEcgDQnOJgeYbuYQQ717EaWXQ0wo9OTMS2a8CcIwTDlLdn';
// Sealed under the state key itself, as 0.10 and before did.
const legacyRecord = 'BwcHBwcHBwcHBwcH9h56aq66ffXcREEhRQGSbtQ4B1KZeu6DIKn7qW-lvipFeBUwPjo6p6aw5RcwOqz_g6uT3WwRzaibWsPsx2BPLfv-nihQGWsIuBzwSSjif6BLMnsmpT9uqCcAOQ_kgwYVbC_KlHPP7eQ5';
const sealedFlowValue = '7TJdyS6uWO_HLTxMMbtdkhYuVs2xUp0OCm7J14M1dJrp6_0vOvr2ng';
const sealedRememberedValue = '9uibpdudKVLjnOD5XWLImMYspLiUpLRcM64J9iytgT1-EbBDBqNQWuiVjQ2hxA';

const bytes = (value: string) => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0));

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', providers: ['google'], stateDirectory: '/var/lib/app', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

test('the labels derive the same keys: the CSRF token and what was sealed before still open', async () => {
  assert.strictEqual(await csrfTokenFor(stateKey, browser), csrf);
  assert.deepEqual(await unseal(stateKey, browser, bytes(sealedRecord)), record);
  assert.deepEqual(await unseal(stateKey, browser, bytes(legacyRecord)), record);
  assert.deepEqual(await unsealFlow(stateKey, sealedFlowValue), { n: 'flow' });
  assert.deepEqual(await unsealRemembered(stateKey, sealedRememberedValue), { n: 'remembered' });
});

test('a stored record opens under the context cookie and the record name of before', async () => {
  const name = 'RGSn1Ml4d5ljnqki_dKKf0KqxfgqoMyttS_wYrLAbDI';
  assert.strictEqual(await recordName(browser), name);
  const store = memoryContextStore();
  await store.write(name, bytes(sealedRecord), null);
  const layer = createContextLayer({ config, store });
  const event = requestEvent({ cookies: { '__Host-app-context': browser } });
  const seen = await layer.withContext(event, async (context) => ({ locale: context.preferredLocale, csrf: await layer.csrfToken(event, context) }));
  assert.deepEqual(seen, { locale: 'it', csrf });
  assert.strictEqual(rememberedCookieName({ contextCookie: '__Host-app-context' }), '__Host-app-context-rf');
});

test('the session takes the cookies of the default prefix and the CSRF header of before', async () => {
  const layer = createContextLayer({ config, store: memoryContextStore() });
  const strategy = sealedContext();
  const session = createSession({ layer, transport: { config, routes: [] }, session: strategy });
  const headers = new Headers();
  const names = ['access', 'refresh', 'client', 'context', 'continuation', 'reauthentication'].map((name) => `__Host-tasselli-${name}`);
  for (const name of [...names, '__Host-tasselli.oidc.a', '__Host-tasselli.external.a', '__Host-tasselli-rf', '__Host-other']) headers.append('set-cookie', tasselliCookie(name, 'v', { maxAge: 60 }));
  const event = requestEvent({ method: 'POST', headers: { origin: 'https://app.example', 'x-app-csrf': csrf }, cookies: { '__Host-app-context': browser } });
  await layer.withContext(event, async (context) => {
    strategy.acceptResponse(event, context, headers, tasselliSessionPaths.login);
    assert.includeMembers(Object.keys(context.cookies), names.filter((name) => !name.endsWith('continuation')));
    assert.notInclude(Object.keys(context.cookies), '__Host-tasselli-rf');
    assert.notInclude(Object.keys(context.cookies), '__Host-other');
    session.admitWrite(event, context);
  });
  assert.strictEqual(tasselliBridgeCookies.length > 0, true);
});

test('a provider flow leaves the same cookie, asked for with the same headers', async () => {
  const layer = createContextLayer({ config, store: memoryContextStore() });
  const fake = fakeSend((request) =>
    new URL(request.url).pathname === '/auth/session/browser/context'
      ? tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [tasselliCookie('__Host-tasselli-client', 'binding-1', { maxAge: 60 })] })
      : Response.json({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y' }),
  );
  const session = createSession({ layer, transport: { config, routes: [...ceremonyTable().routes, { method: 'POST', path: /^\/auth\/oidc\/google\/begin$/ }], send: fake.send } });
  const table = ceremonyTable({ entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }) } });
  const ceremonies = createCeremonies({ config, session, elevation: createElevation({ session }), table, providers: providerRegistry([google()]), oidc: { returnPath: '/login/oidc' } });
  const event = requestEvent({
    url: 'https://app.example/api/oidc/google/begin',
    method: 'POST',
    headers: { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf, 'x-app-request-id': 'request-000000000001' },
    body: '{}',
    cookies: { '__Host-app-context': browser },
  });
  assert.strictEqual((await ceremonies.operation('/oidc/google/begin')(event)).status, 200);
  assert.include(event.cookieWrites.map((write) => write.name), '__Host-app-context-oidc');
});

test('the header names between the BFF and the backend are the ones of before', () => {
  assert.deepEqual(
    { ...tasselliHeaders },
    {
      bffSecret: 'X-Bff-Secret',
      clientIp: 'X-Bff-Client-IP',
      traceSecret: 'X-Tasselli-Trace-Secret',
      traceparent: 'traceparent',
      locale: 'x-locale',
      timeZone: 'x-timezone',
      actionExpected: 'X-Tasselli-Action-Expected',
      actionTicket: 'X-Tasselli-Action-Ticket',
      rememberedFactor: 'X-Tasselli-Remembered-Factor',
    },
  );
  assert.strictEqual(tasselliStepUpHeader, 'X-Tasselli-Step-Up');
});

test('the realtime sink and the development records are found under the same global keys', () => {
  assert.strictEqual(realtimeSinkVersion, 1);
  assert.strictEqual(realtimeSinkKey, Symbol.for('tasselli.realtime.upgrade'));
  developmentContextStore();
  assert.instanceOf((globalThis as Record<symbol, unknown>)[Symbol.for('tasselli.contextStore.development')], Map);
});
