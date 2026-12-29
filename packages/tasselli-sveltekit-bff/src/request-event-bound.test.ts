import type { RequestEvent } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { emailConfirmationForm } from './ceremonies.ts';
import type { BffConfig } from './config.ts';
import type { BffEvent } from './core/event.ts';
import { forwardUpload, withUpload } from './files.ts';
import type { Bff } from './index.ts';
import type { Notifications } from './notifications.ts';
import type { Presence } from './presence.ts';
import type { Search } from './search.ts';
import { quietly } from './trace.ts';
import type { Send } from './transport.ts';
import type { Webhooks } from './webhooks.ts';
import type { Workflows } from './workflows.ts';

// The SvelteKit entries take RequestEvent only, so a product callback never gets less than it asks for. Each refused
// call has its accepted twin, so that no line is refused for another reason. `npm run check` compiles it; nothing runs.

declare const bff: Bff<null>;
declare const config: BffConfig;
declare const send: Send;
declare const notifications: Notifications;
declare const presence: Presence;
declare const search: Search;
declare const webhooks: Webhooks;
declare const workflows: Workflows;

export async function calls(event: RequestEvent, bare: BffEvent) {
  // SvelteKit's event is all of the core's.
  const core: BffEvent = event;
  void core;

  bff.getState(event);
  // @ts-expect-error a bare event is not enough
  bff.getState(bare);
  bff.operation('login')(event);
  // @ts-expect-error
  bff.operation('login')(bare);
  bff.navigate(event);
  // @ts-expect-error
  bff.navigate(bare);
  bff.cancel(event);
  // @ts-expect-error
  bff.cancel(bare);
  bff.oidcCallback()(event);
  // @ts-expect-error
  bff.oidcCallback()(bare);
  bff.oidcOwnCallback()(event);
  // @ts-expect-error
  bff.oidcOwnCallback()(bare);
  bff.ceremonies.getState(event);
  // @ts-expect-error
  bff.ceremonies.getState(bare);
  emailConfirmationForm(bff).load(event);
  // @ts-expect-error
  emailConfirmationForm(bff).load(bare);

  config(event);
  // @ts-expect-error
  config(bare);
  send(event);
  // @ts-expect-error
  send(bare);

  await bff.layer.withContext(event, async (context) => {
    await bff.layer.checkpoint(event, context);
    // @ts-expect-error
    await bff.layer.checkpoint(bare, context);
    await bff.session.authenticatedUpstream(event, context, '/a');
    // @ts-expect-error
    await bff.session.authenticatedUpstream(bare, context, '/a');
    bff.session.strategy.inspect(event, context);
    // @ts-expect-error
    bff.session.strategy.inspect(bare, context);
    await bff.elevation.stepUpWrite(event, context, '/a', {});
    // @ts-expect-error
    await bff.elevation.stepUpWrite(bare, context, '/a', {});
  });
  // @ts-expect-error
  await bff.layer.withContext(bare, async () => null);
  await bff.transport.upstream(event, '/a');
  // @ts-expect-error
  await bff.transport.upstream(bare, '/a');
  await withUpload(bff, event, '/a', async () => null);
  // @ts-expect-error
  await withUpload(bff, bare, '/a', async () => null);
  await forwardUpload(bff.transport, event, '/a', async () => null);
  // @ts-expect-error
  await forwardUpload(bff.transport, bare, '/a', async () => null);
  await quietly(event, async () => null);
  // @ts-expect-error
  await quietly(bare, async () => null);

  notifications.list(event);
  // @ts-expect-error
  notifications.list(bare);
  presence.read(event);
  // @ts-expect-error
  presence.read(bare);
  search.search(event);
  // @ts-expect-error
  search.search(bare);
  webhooks.list(event);
  // @ts-expect-error
  webhooks.list(bare);
  workflows.list(event);
  // @ts-expect-error
  workflows.list(bare);
}

test('the SvelteKit entries refuse an event that is not a RequestEvent', () => assert.isFunction(calls));
