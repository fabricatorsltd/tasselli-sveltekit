import type { Component } from 'svelte';
import type { WebhookSubscriptionsProps } from './props.js';
import type { WebhookAction } from './webhooks.js';

export type { WebhookAction, WebhookSubscriptionsProps };
declare const WebhookSubscriptions: Component<WebhookSubscriptionsProps>;
type WebhookSubscriptions = ReturnType<typeof WebhookSubscriptions>;
export default WebhookSubscriptions;
