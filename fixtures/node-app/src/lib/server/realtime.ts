import { createRealtime } from '@tasselli/sveltekit-bff/realtime';
import { bff } from './bff';

// The fixture's one hub. The BFF has its own send port (the in-process backend), so the Node relay reaches the hub
// with the TLS options server.js passes to startNodeServer.
export const realtime = createRealtime(bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }], customSend: true });
