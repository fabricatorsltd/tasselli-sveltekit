import type { Send } from '@fabricatorsltd/tasselli-sveltekit-bff/transport';

// An in-process backend behind the send port, as a service binding would be. It answers Foundation envelopes and
// echoes what the BFF sent, so the smoke test can check the request the transport built.
export const fakeBackend: Send = () => ({
  origin: 'https://api.example',
  fetch: async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    if (url.pathname === '/orders/404') {
      return Response.json(
        { isSuccess: false, value: null, error: { code: 'Orders.NotFound', description: '', type: 3 }, traceId },
        { status: 404, headers: { 'X-Fabricators-TraceId': traceId } },
      );
    }
    const value = {
      bffSecret: request.headers.get('x-bff-secret') === BFF_SECRET,
      timeZone: request.headers.get('x-timezone'),
      locale: request.headers.get('x-locale'),
      traceparent: request.headers.get('traceparent'),
      cookie: request.headers.get('cookie'),
      authorization: request.headers.get('authorization'),
    };
    return Response.json({ isSuccess: true, value, error: null }, { headers: { 'set-cookie': 'internal=1', 'x-internal': 'hidden' } });
  },
});

const BFF_SECRET = 'fixture-secret-'.padEnd(40, 'x');
