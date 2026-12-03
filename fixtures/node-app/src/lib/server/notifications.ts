import { readFileSync } from 'node:fs';
import { createNotifications } from '@tasselli/sveltekit-bff/notifications';
import { nodeHubConnector } from '@tasselli/sveltekit-bff/node-server';
import { bff } from './bff';

declare const process: { env: Record<string, string | undefined> };

// The notification stream on Node: the upstream hub socket comes from /node-server, over TLS with the CA the smoke
// test makes (the BFF has its own send port, which the stream cannot use). The scope is the fixture's default, or one
// of two the browser may name; the stand-in hub refuses the second.
const scopes = new Set(['fixture:inbox', 'fixture:closed']);
const ca = process.env.FIXTURE_REALTIME_CA;

export const notifications = createNotifications(bff, {
  scope: (event) => {
    const asked = event.url.searchParams.get('scope');
    return asked === null ? 'fixture:inbox' : scopes.has(asked) ? asked : null;
  },
  stream: { enabled: true, connect: nodeHubConnector(ca ? { tls: { ca: readFileSync(ca) } } : {}) },
});
