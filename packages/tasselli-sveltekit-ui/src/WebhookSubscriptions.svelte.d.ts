import type { Component } from 'svelte';
import type { WebhookSubscriptionsProps } from './props.js';

export type { WebhookSubscriptionsProps };
declare const WebhookSubscriptions: Component<WebhookSubscriptionsProps>;
type WebhookSubscriptions = ReturnType<typeof WebhookSubscriptions>;
export default WebhookSubscriptions;
