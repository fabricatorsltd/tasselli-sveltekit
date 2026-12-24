// Node-only, as ConfirmDialog.types.node.test.ts is. Checked by svelte-check (npm run check), not at run time.
import { describe, expect, it } from 'vitest';
import type { ComponentProps } from 'svelte';
import type { Webhooks } from '@tasselli/sveltekit-bff/webhooks';
import type WebhookSubscriptions from './WebhookSubscriptions.svelte';
import type { WebhookAction } from './webhooks.js';

type Props = ComponentProps<typeof WebhookSubscriptions>;
// Every handler of `createWebhooks` but the reads the screen always makes and the details of a delivery in the log.
type Served = Exclude<keyof Webhooks, 'types' | 'list' | 'get' | 'delivery'>;

describe('WebhookSubscriptions types', () => {
  it('names each hidden action as the handler that serves it, and leaves none out', () => {
    const served: Served[] = [] as WebhookAction[];
    const actions: WebhookAction[] = [] as Served[];
    expect([served, actions]).toHaveLength(2);
  });

  it('accept the known names and reject any other', () => {
    const known: Props = { hiddenActions: ['rotate', 'deliveries'] };
    const none: Props = {};
    // @ts-expect-error no such action
    const unknown: Props = { hiddenActions: ['archive'] };
    expect([known, none, unknown]).toHaveLength(3);
  });
});
