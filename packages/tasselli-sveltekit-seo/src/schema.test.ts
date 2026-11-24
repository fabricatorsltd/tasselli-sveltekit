import { assert, test } from 'vitest';
import { article, breadcrumbList, faqPage, jsonLd, organization, product, serializeJsonLd, softwareApplication, website } from './schema.ts';

test('builders return schema.org nodes and drop what is not given', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(organization({ name: 'Acme', url: 'https://acme.example', sameAs: ['https://social.example/acme'] }))), {
    '@type': 'Organization',
    name: 'Acme',
    url: 'https://acme.example/',
    sameAs: ['https://social.example/acme'],
  });
  assert.strictEqual(website({ name: 'Acme', url: 'https://acme.example', inLanguage: ['en', 'de'] }).inLanguage?.toString(), 'en,de');
  const crumbs = JSON.parse(JSON.stringify(breadcrumbList([{ name: 'Home', url: 'https://acme.example/en' }, { name: 'Pricing' }])));
  assert.deepEqual(crumbs.itemListElement.map((item: { position: number }) => item.position), [1, 2]);
  assert.strictEqual(crumbs.itemListElement[1].item, undefined);
  const posted = article({ headline: 'H', url: 'https://acme.example/en/blog/x', datePublished: new Date('2026-11-01T10:00:00Z'), author: { name: 'Ada' }, publisher: organization({ name: 'Acme', url: 'https://acme.example' }) });
  assert.strictEqual(posted.datePublished, '2026-11-01T10:00:00.000Z');
  assert.strictEqual((posted.publisher as { '@context'?: string })['@context'], undefined, 'nested nodes carry no context');
  assert.deepEqual(JSON.parse(JSON.stringify(faqPage([{ question: 'Q?', answer: 'A.' }]))).mainEntity[0].acceptedAnswer, { '@type': 'Answer', text: 'A.' });
  assert.strictEqual(JSON.parse(JSON.stringify(product({ name: 'P', offers: { price: 19.9, priceCurrency: 'EUR', availability: 'InStock' } }))).offers.availability, 'https://schema.org/InStock');
  assert.strictEqual(softwareApplication({ name: 'App', applicationCategory: 'BusinessApplication' })['@type'], 'SoftwareApplication');
});

test('builders refuse input that is not what its type says', () => {
  const bad: (() => unknown)[] = [
    () => organization({ name: '', url: 'https://a.example' }),
    () => organization({ name: 'A', url: 'javascript:alert(1)' }),
    () => organization({ name: 'A', url: '/relative' }),
    () => article({ headline: 'H', url: 'https://a.example', datePublished: 'yesterday', author: { name: 'A' } }),
    () => article({ headline: 'H', url: 'https://a.example', datePublished: new Date(NaN), author: { name: 'A' } }),
    () => article({ headline: 'H', url: 'https://a.example', datePublished: '2026-11-01', author: [] }),
    () => product({ name: 'P', offers: { price: '-1', priceCurrency: 'EUR' } }),
    () => product({ name: 'P', offers: { price: 1, priceCurrency: 'eur' } }),
    () => breadcrumbList([]),
    () => faqPage([]),
  ];
  for (const make of bad) assert.throws(make, TypeError);
});

test('jsonLd cannot close the script element, whatever a value holds', () => {
  const hostile = ['</script><script>alert(1)</script>', '<!--', '&amp;', `${String.fromCharCode(0x2028)}x${String.fromCharCode(0x2029)}`, '"quote"', '\\'];
  for (const value of hostile) {
    const html = jsonLd(faqPage([{ question: value, answer: value }]));
    assert.strictEqual(html.startsWith('<script type="application/ld+json">'), true);
    assert.strictEqual(html.endsWith('</script>'), true);
    const body = html.slice('<script type="application/ld+json">'.length, -'</script>'.length);
    assert.notMatch(body, new RegExp('[<>&' + String.fromCharCode(0x2028, 0x2029) + ']'), 'no raw markup characters in the body');
    const parsed = JSON.parse(body);
    assert.strictEqual(parsed.mainEntity[0].name, value, 'the data survives the escaping');
  }
  assert.include(serializeJsonLd(faqPage([{ question: '<b>', answer: 'a' }])), '\\u003cb\\u003e');
});

test('several nodes become one graph; a node needs a type', () => {
  const graph = JSON.parse(serializeJsonLd([organization({ name: 'A', url: 'https://a.example' }), website({ name: 'A', url: 'https://a.example' })]));
  assert.strictEqual(graph['@context'], 'https://schema.org');
  assert.deepEqual(graph['@graph'].map((node: { '@type': string }) => node['@type']), ['Organization', 'WebSite']);
  assert.strictEqual(graph['@graph'][0]['@context'], undefined);
  assert.throws(() => serializeJsonLd([]), TypeError);
  assert.throws(() => serializeJsonLd({} as never), TypeError);
});
