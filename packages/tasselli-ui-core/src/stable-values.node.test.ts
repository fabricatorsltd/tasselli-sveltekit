// Node-only (Vitest features the Workers shim lacks). Names a deployed page and its next version share: a rename loses
// what the browser holds, or splits two tabs or two packages of one page. Written out here on purpose, never imported.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticated, fakeClient } from '../test/fixtures.js';
import { createNotificationFeed } from './notifications.js';
import { createSessionEndWatch } from './session-end.js';
import { beginProviderVerification } from './stepup.js';

afterEach(() => vi.unstubAllGlobals());

describe('the names the ui package shares with the browser', () => {
  it('keeps the return of a provider verification under its key in the session storage', async () => {
    const written: string[] = [];
    vi.stubGlobal('sessionStorage', { setItem: (key: string) => written.push(key) });
    vi.stubGlobal('location', { origin: 'https://app.example' });
    const client = fakeClient({ '/reauthentication/external/google/begin': { state: null, value: { navigate: '/api/oidc/navigate' } } as never });
    await beginProviderVerification(client, 'google', { session: 's1' });
    expect(written).toEqual(['kit.reauthentication']);
  });

  it('reads the end of the session under one Web Lock and tells the tabs on one channel, per API base', async () => {
    const names: string[] = [];
    const watch = (apiBase?: string) =>
      createSessionEndWatch(
        { state: async () => authenticated() },
        {
          warnAtMs: [60_000],
          onEnd: () => {},
          apiBase,
          page: { visible: () => true, onVisible: () => () => {}, onFocus: () => () => {}, onReturn: () => () => {} },
          locks: { request: (name, _options, callback) => (names.push(`lock ${name}`), callback()) },
          channel: (name) => (names.push(`channel ${name}`), { onmessage: null, postMessage: () => {}, close: () => {} }),
        },
        () => {},
      );
    const stops = [watch().start(), watch('/bff').start()];
    await vi.waitFor(() => expect(names).toHaveLength(4));
    for (const stop of stops) stop();
    expect([...names].sort()).toEqual(['channel kit-session-end:/api', 'channel kit-session-end:/bff', 'lock kit-session-end:/api', 'lock kit-session-end:/bff']);
  });

  it('finds the person of the presentation client under its symbol', () => {
    const watch = vi.fn(() => () => {});
    const watchState = vi.fn(() => () => {});
    const person = { [Symbol.for('fabricatorsltd.tasselli-sveltekit-presentation.person')]: { changes: () => 0, watch, lastState: () => undefined, watchState } };
    createNotificationFeed({ get: async () => ({}) as never, operation: async () => undefined, ...person }).start()();
    expect(watch).toHaveBeenCalledTimes(1);
    createSessionEndWatch({ state: async () => authenticated(), ...person }, { warnAtMs: [60_000], onEnd: () => {}, locks: undefined, channel: undefined }, () => {}).start()();
    expect(watchState).toHaveBeenCalledTimes(1);
  });
});
