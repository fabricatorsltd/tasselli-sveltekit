// The product's one-click unsubscribe Worker, deployed on a route for /notifications/unsubscribe/* of the app's domain.
// It reads the same FIXTURE_ variables as the app, from its own env, and reaches the backend through BACKEND.
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';
import { createUnsubscribeWorker } from '@tasselli/sveltekit-bff/unsubscribe-worker';

export default createUnsubscribeWorker({ config: bffConfigFromBindings({ envPrefix: 'FIXTURE_', bindings: (event) => event.platform?.env }) });
