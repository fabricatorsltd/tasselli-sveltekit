import { assert, test } from 'vitest';
import { fileResponse } from './files.ts';
import { AppError, type UpstreamResult } from './transport.ts';

function result(contentType: string | null, contentDisposition: string | null = null, contentLength: number | null = 3, status = 200): UpstreamResult {
  const headers = new Headers({ 'content-type': 'text/html', 'x-other': 'no', 'content-disposition': 'inline' });
  return { status, data: null, headers, upstreamHeaders: headers, location: null, etag: null, file: { body: new Response('abc').body!, contentType, contentDisposition, contentLength } };
}
const disposition = (value: string | null) => fileResponse(result('application/pdf', value)).headers.get('content-disposition');

const policy = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const fixed = {
  'accept-ranges': 'none',
  'cache-control': 'private, no-store',
  'content-security-policy': policy,
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

test('a file has the headers of the Kit and none of the backend', async () => {
  const response = fileResponse(result('application/pdf', 'inline; filename="report.pdf"'));
  assert.strictEqual(response.status, 200);
  assert.deepEqual(Object.fromEntries(response.headers), { ...fixed, 'content-disposition': 'attachment; filename="report.pdf"', 'content-length': '3', 'content-type': 'application/pdf' });
  assert.strictEqual(await response.text(), 'abc');
  assert.isFalse(fileResponse(result('application/pdf', null, null)).headers.has('content-length'));
});

test('the type comes from the list, and only images and plain text can be shown', () => {
  const octets = 'application/octet-stream';
  const rows: [string | null, string, boolean][] = [
    ['image/png', 'image/png', true],
    ['image/jpeg', 'image/jpeg', true],
    ['image/gif', 'image/gif', true],
    ['image/webp', 'image/webp', true],
    ['image/avif', 'image/avif', true],
    ['IMAGE/PNG; a=b; c="d;, e"', 'image/png', true],
    ['text/plain', 'text/plain; charset=utf-8', true],
    ['text/plain;charset=iso-8859-1', 'text/plain; charset=utf-8', true],
    ['application/pdf', 'application/pdf', false],
    [null, octets, false],
    ['', octets, false],
    ['image/svg+xml', octets, false],
    ['text/html', octets, false],
    ['application/xhtml+xml', octets, false],
    ['text/javascript', octets, false],
    ['application/json', octets, false],
    ['application/pdf, text/html', octets, false],
    ['image/png, text/html', octets, false],
    ['image/png; a=b, text/html', octets, false],
    ['image/png text/html', octets, false],
    ['image/png; a="b', octets, false],
    ['image/pngx', octets, false],
  ];
  for (const [given, type, shown] of rows) {
    const inline = fileResponse(result(given), { inline: true }).headers;
    assert.deepEqual([inline.get('content-type'), inline.get('content-disposition')], [type, shown ? 'inline' : 'attachment'], String(given));
    const saved = fileResponse(result(given)).headers;
    assert.deepEqual([saved.get('content-type'), saved.get('content-disposition')], [type, 'attachment'], String(given));
  }
});

test('the file name is written anew', () => {
  const rows: [string | null, string][] = [
    [null, 'attachment'],
    ['attachment', 'attachment'],
    ['attachment; filename=plain.pdf; size=3', 'attachment; filename="plain.pdf"'],
    ['attachment; FileName="two words; one.pdf"', 'attachment; filename="two words; one.pdf"'],
    // The extended name counts, wherever it stands, unless it cannot be read.
    [`attachment; filename="caf_.pdf"; filename*=UTF-8''caf%C3%A9.pdf`, `attachment; filename="caf_.pdf"; filename*=UTF-8''caf%C3%A9.pdf`],
    [`attachment; filename*=utf-8'fr'x.pdf; filename="other.pdf"`, 'attachment; filename="x.pdf"'],
    [`attachment; filename="plain.pdf"; filename*=UTF-8''%E9.pdf`, 'attachment; filename="plain.pdf"'],
    [`attachment; filename="plain.pdf"; filename*=ISO-8859-1''%E9.pdf`, 'attachment; filename="plain.pdf"'],
    // One inside a quoted name is part of that name.
    [`attachment; filename="a; filename*=UTF-8''b.html"`, `attachment; filename="a; filename*=UTF-8''b.html"`],
    // Plain UTF-8, as a header carries its bytes.
    ['attachment; filename="caf\u00c3\u00a9.pdf"', `attachment; filename="caf_.pdf"; filename*=UTF-8''caf%C3%A9.pdf`],
    ['attachment; filename="caf\u00e9.pdf"', `attachment; filename="caf_.pdf"; filename*=UTF-8''caf%C3%A9.pdf`],
    // Control and direction characters go: this one would show as "invoice" + "exe.pdf".
    [`attachment; filename*=UTF-8''invoice%E2%80%AEfdp.exe`, 'attachment; filename="invoicefdp.exe"'],
    [`attachment; filename*=UTF-8''a%0D%0AX-Evil%3A%201%00%7F%C2%85%E2%81%A6%E2%80%A8b.pdf`, 'attachment; filename="aX-Evil: 1b.pdf"'],
    // Quotes, path separators and percent signs.
    ['attachment; filename="a\\"b.pdf"', `attachment; filename="a_b.pdf"; filename*=UTF-8''a%22b.pdf`],
    [`attachment; filename*=UTF-8''..%2F..%5Cetc%2Fpasswd`, 'attachment; filename=".._.._etc_passwd"'],
    [`attachment; filename*=UTF-8''50%25%20(it's)*.pdf`, `attachment; filename="50_ (it's)*.pdf"; filename*=UTF-8''50%25%20%28it%27s%29%2A.pdf`],
    [`attachment; filename*=UTF-8''%E2%80%AE%00; filename="kept.pdf"`, 'attachment; filename="kept.pdf"'],
    ['attachment; filename="\u0001"', 'attachment'],
    [`attachment; filename*=UTF-8''%F0%9F%93%84.pdf`, `attachment; filename="_.pdf"; filename*=UTF-8''%F0%9F%93%84.pdf`],
  ];
  for (const [given, written] of rows) assert.strictEqual(disposition(given), written, String(given));
  assert.strictEqual(disposition('attachment; filename="a\ud800b.pdf"'), 'attachment; filename="ab.pdf"', 'half a character');
});

test('a 204 stays empty, and a result without a file is a mistake of the route', () => {
  const none = fileResponse({ ...result(null, null, null, 204), file: undefined });
  assert.deepEqual([none.status, none.body], [204, null]);
  try {
    fileResponse({ ...result(null), file: undefined });
    assert.fail('expected a throw');
  } catch (error) {
    assert.instanceOf(error, AppError);
    assert.deepEqual([(error as AppError).code, (error as AppError).status], ['Bff.InvalidConfiguration', 503]);
  }
});

test('a long file name is cut to 200 characters and keeps its extension', () => {
  const nameOf = (name: string) => {
    const header = disposition(`attachment; filename*=UTF-8''${encodeURIComponent(name)}`)!;
    assert.isBelow(header.length, 3_000, name.slice(0, 5));
    const encoded = /filename\*=UTF-8''(.*)$/.exec(header)?.[1];
    return encoded === undefined ? /filename="(.*)"$/.exec(header)![1]! : decodeURIComponent(encoded);
  };
  assert.strictEqual(nameOf(`${'a'.repeat(196)}.pdf`), `${'a'.repeat(196)}.pdf`);
  assert.strictEqual(nameOf(`${'a'.repeat(197)}.pdf`), `${'a'.repeat(196)}.pdf`);
  assert.strictEqual(nameOf(`${'\u8cc7'.repeat(1_000)}.xlsx`), `${'\u8cc7'.repeat(195)}.xlsx`);
  assert.strictEqual(nameOf(`${'\u{1f600}'.repeat(300)}.png`), `${'\u{1f600}'.repeat(196)}.png`, 'no half of a character');
  assert.strictEqual(nameOf(`report.${'x'.repeat(300)}`), `report.${'x'.repeat(193)}`, 'that is no extension');
  assert.strictEqual(nameOf('b'.repeat(300)), 'b'.repeat(200));
});
