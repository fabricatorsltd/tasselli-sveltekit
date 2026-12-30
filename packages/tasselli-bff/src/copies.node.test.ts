import { afterAll, describe, expect, it, vi } from 'vitest';
import { ceremonyTable, createCeremonies, emailConfirmationForm } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer } from './context.ts';
import { createElevation } from './elevation.ts';
import type { BffEvent } from './event.ts';
import { withUpload } from './files.ts';
import { createRequestSteps } from './hooks.ts';
import { createBff } from './index.ts';
import { createNotifications } from './notifications.ts';
import { createSession } from './session.ts';
import { memoryContextStore } from './testing.ts';
import { AppError, errorResponse } from './transport.ts';

// The modules once more, as a second copy of the package in the same process has them.
vi.resetModules();
const other = {
  ...(await import('./index.ts')),
  ...(await import('./context.ts')),
  ...(await import('./session.ts')),
  ...(await import('./transport.ts')),
  ...(await import('./config.ts')),
};
afterAll(() => vi.resetModules());

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 'bff-secret-0123456789-abcdefghijk', locales: ['en'], baseLocale: 'en', stateKey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8' }),
  { sealedContext: true, contextStore: 'shared' },
);
const transport = { config, routes: [] };
const event = { request: new Request('https://app.example/'), url: new URL('https://app.example/'), params: {}, route: { id: '/' }, cookies: { get: () => undefined, getAll: () => [], set: () => {}, delete: () => {}, serialize: () => '' }, locals: {}, isSubRequest: false, getClientAddress: () => '203.0.113.10', setHeaders: () => {} } as BffEvent;
const refused = /made by another copy of @tasselli\/bff/;

describe('two copies of the package', () => {
  it('are two: the classes differ', () => {
    expect(other.AppError).not.toBe(AppError);
    expect(new other.AppError('A.B')).not.toBeInstanceOf(AppError);
  });

  it('refuse the layer and the session of each other when something is made from them', async () => {
    const theirs = other.createBff({ config, store: memoryContextStore() });
    expect(() => createSession({ layer: theirs.layer, transport })).toThrow(refused);
    expect(() => createSession({ layer: { ...theirs.layer }, transport })).toThrow(refused);
    expect(() => createElevation({ session: theirs.session })).toThrow(refused);
    const ours = createBff({ config, store: memoryContextStore() });
    expect(() => createCeremonies({ config, session: theirs.session, elevation: ours.elevation, table: ceremonyTable() })).toThrow(refused);
    expect(() => emailConfirmationForm(theirs)).toThrow(refused);
    await expect(withUpload(theirs, event, '/files', async () => null)).rejects.toThrow(refused);
    expect(() => createNotifications(theirs, { scope: () => null })).toThrow(TypeError);
    expect(() => other.createSession({ layer: ours.layer, transport })).toThrow(refused);
  });

  it('refuse the elevation of each other beside a session of their own', async () => {
    const { elevation } = other.createBff({ config, store: memoryContextStore() });
    const { session } = createBff({ config, store: memoryContextStore() });
    expect(() => createCeremonies({ config, session, elevation, table: ceremonyTable() })).toThrow(refused);
    await expect(withUpload({ session, elevation }, event, '/files', async () => null, { stepUp: true })).rejects.toThrow(refused);
  });

  it('take their own, a wrapper around it, and a layer without a mark', () => {
    const layer = createContextLayer({ config, store: memoryContextStore() });
    const { withContext, checkpoint, rotateContext, identityEvent, csrfToken, matchesCsrf, product } = layer;
    for (const own of [layer, { ...layer }, Object.create(layer) as typeof layer, { withContext, checkpoint, rotateContext, identityEvent, csrfToken, matchesCsrf, product }]) {
      const session = createSession({ layer: own, transport });
      expect(createElevation({ session: { ...session } })).toBeTypeOf('object');
    }
  });

  it('know the errors of each other', async () => {
    const answer = errorResponse(new other.AppError('Orders.Locked', 409), event);
    expect([answer.status, ((await answer.json()) as { code: string }).code]).toEqual([409, 'Orders.Locked']);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const broken = other.defineBffConfig(() => ({}) as never);
      expect(((await createRequestSteps({ config: broken }).openRequest(event)) as Response).status).toBe(503);
      expect(errorResponse(Object.assign(new Error('x'), { name: 'AppError', code: 'Orders.Locked', status: 409 }), event).status).toBe(500);
    } finally {
      log.mockRestore();
    }
  });

  // Two releases can be the two copies: the keys are read by the other one.
  it('meet on these keys', () => {
    expect(Symbol.for('tasselli.bff.AppError') in new AppError('A.B')).toBe(true);
    expect(Symbol.for('tasselli.bff.BffConfigurationError') in new other.BffConfigurationError([])).toBe(true);
    const { layer, session } = createBff({ config, store: memoryContextStore() });
    const mark = (made: object) => (made as Record<symbol, unknown>)[Symbol.for('tasselli.bff.copy')];
    expect(mark(layer)).toBeTypeOf('symbol');
    expect(mark(session)).toBe(mark(layer));
  });
});
