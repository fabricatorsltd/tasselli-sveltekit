import { assert, test } from 'vitest';
import { reportWebVitals, type VitalsMetric, type WebVitalsModule } from './vitals.ts';

function fakeVitals() {
  const callbacks: Record<string, (metric: VitalsMetric) => void> = {};
  const module = Object.fromEntries(['CLS', 'FCP', 'INP', 'LCP', 'TTFB'].map((name) => [`on${name}`, (callback: (metric: VitalsMetric) => void) => void (callbacks[name] = callback)])) as unknown as WebVitalsModule;
  return { module, callbacks };
}
const metric = (name: VitalsMetric['name'], value: number): VitalsMetric => ({ name, value, rating: 'good', delta: value, id: `v-${name}`, navigationType: 'navigate' });

test('each metric is posted as one small document with the path and nothing else', async () => {
  const { module, callbacks } = fakeVitals();
  const sent: [string, string][] = [];
  assert.isTrue(await reportWebVitals({ endpoint: '/vitals', load: async () => module, send: (endpoint, body) => void sent.push([endpoint, body]), path: () => '/de/preise' }));
  assert.deepEqual(Object.keys(callbacks).sort(), ['CLS', 'FCP', 'INP', 'LCP', 'TTFB']);
  callbacks.LCP!({ ...metric('LCP', 1800), attribution: { element: 'img', url: 'https://x.example/?token=secret' } } as VitalsMetric);
  assert.deepEqual(sent.map(([endpoint]) => endpoint), ['/vitals']);
  assert.deepEqual(JSON.parse(sent[0]![1]), { name: 'LCP', value: 1800, rating: 'good', delta: 1800, id: 'v-LCP', navigationType: 'navigate', path: '/de/preise' });
});

test('include keeps a private path out of the reports, decided when the metric is sent', async () => {
  const { module, callbacks } = fakeVitals();
  const sent: string[] = [];
  let current = '/en/pricing';
  await reportWebVitals({ endpoint: '/v', load: async () => module, send: (_endpoint, body) => void sent.push(JSON.parse(body).path), path: () => current, include: (path) => path.startsWith('/en/') });
  callbacks.LCP!(metric('LCP', 1000));
  current = '/account/orders/42';
  callbacks.INP!(metric('INP', 80));
  assert.deepEqual(sent, ['/en/pricing']);
});

test('only the chosen metrics are observed and a sampled-out load registers nothing', async () => {
  const chosen = fakeVitals();
  await reportWebVitals({ endpoint: '/v', metrics: ['INP', 'LCP', 'CLS'], load: async () => chosen.module, send: () => {}, path: () => '/' });
  assert.deepEqual(Object.keys(chosen.callbacks).sort(), ['CLS', 'INP', 'LCP']);
  const skipped = fakeVitals();
  assert.isFalse(await reportWebVitals({ endpoint: '/v', sampleRate: 0.1, random: () => 0.5, load: async () => skipped.module, send: () => {} }));
  assert.deepEqual(Object.keys(skipped.callbacks), []);
  assert.isTrue(await reportWebVitals({ endpoint: '/v', sampleRate: 0.1, random: () => 0.05, load: async () => skipped.module, send: () => {}, path: () => '/' }));
});

test('a failure to load or send is reported, never thrown into the page', async () => {
  const errors: unknown[] = [];
  assert.isFalse(await reportWebVitals({ endpoint: '/v', load: async () => Promise.reject(new Error('no web-vitals')), onError: (error) => errors.push(error) }));
  const { module, callbacks } = fakeVitals();
  await reportWebVitals({ endpoint: '/v', load: async () => module, send: () => { throw new Error('offline'); }, path: () => '/', onError: (error) => errors.push(error) });
  callbacks.CLS!(metric('CLS', 0.01));
  assert.deepEqual(errors.map((error) => (error as Error).message), ['no web-vitals', 'offline']);
});

test('options are validated', async () => {
  for (const options of [{ endpoint: '' }, { endpoint: '/v', sampleRate: 2 }, { endpoint: '/v', sampleRate: -1 }, { endpoint: '/v', metrics: ['FID' as never] }]) {
    await reportWebVitals(options).then(
      () => assert.fail(JSON.stringify(options)),
      (error) => assert.instanceOf(error, TypeError),
    );
  }
});
