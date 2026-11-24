import { afterEach, assert, test } from 'vitest';
import * as time from './time.ts';

// Runs under several process zones (npm run test:tz) and in workerd (npm run test:workers): nothing here may depend
// on the process zone.
const rome = { locale: 'it', timeZone: 'Europe/Rome' };
const angeles = { locale: 'en', timeZone: 'America/Los_Angeles' };
// Some ICU versions put a narrow no-break space before the day period; compare with plain spaces.
const plain = (text: string) => text.replace(/[\u202f\u00a0]/g, ' ');

afterEach(() => time.usePresentation(() => undefined));

test('wire instants need Z or an offset; the same instant parses the same from any offset', () => {
  const instant = Date.UTC(2026, 6, 1, 12, 0, 0);
  for (const value of [
    '2026-07-01T12:00:00Z',
    '2026-07-01T14:00:00+02:00',
    '2026-07-01T05:00:00-07:00',
    '2026-07-01T14:00:00.0000000+02:00',
    '2026-07-01T12:00Z',
  ]) {
    assert.strictEqual(time.parseInstant(value), instant, value);
  }
  assert.strictEqual(time.parseInstant('2026-07-01T14:00:00.1234567+02:00'), instant + 123, '.NET 7-digit fractions');
  for (const value of [
    '2026-07-01T14:00:00',
    '2026-07-01T14:00:00+0200',
    '2026-07-01',
    '1782907200000',
    1782907200000,
    '2026-07-01 14:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-02-30T00:00:00Z',
    '2025-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-07-01T24:00:00Z',
    '2026-07-01T23:60:00Z',
    '2026-07-01T23:00:60Z',
    '2026-07-01T12:00:00+24:00',
    '2026-07-01T12:00:00+02:60',
    '2026-00-10T00:00:00Z',
    '2026-07-00T00:00:00Z',
    null,
    undefined,
    {},
  ]) {
    assert.strictEqual(time.parseInstant(value), undefined, String(value));
  }
  assert.isTrue(time.isInstant('2026-01-01T00:00:00+01:00'));
  assert.isFalse(time.isInstant('2026-01-01T00:00:00'));
});

test('impossible calendar fields never roll over', () => {
  assert.strictEqual(time.parseInstant('2024-02-29T12:00:00Z'), Date.UTC(2024, 1, 29, 12), 'a real leap day');
  assert.strictEqual(time.parseInstant('2000-02-29T00:00:00Z'), Date.UTC(2000, 1, 29));
  assert.strictEqual(time.parseInstant('1900-02-29T00:00:00Z'), undefined);
  assert.strictEqual(time.parseInstant('2026-12-31T23:59:59+14:00'), Date.UTC(2026, 11, 31, 9, 59, 59));
  for (const day of ['2026-02-30', '2026-04-31', '2026-13-01', '2026-00-01', '2026-3-1']) {
    assert.strictEqual(time.formatDay(day), '', day);
  }
  assert.notStrictEqual(time.formatDay('2024-02-29'), '');
  for (const clock of ['24:00', '23:60', '12:00:60']) {
    assert.strictEqual(time.formatWallClock('2026-07-01', clock, 'Europe/Rome'), '', clock);
  }
});

test('instants sort by time, not as strings, across the DST fall-back hour', () => {
  // 02:30 CEST (+02:00) is before 02:15 CET (+01:00) on 25 October 2026 in Rome.
  const values = ['2026-10-25T02:15:00+01:00', '2026-10-25T02:30:00+02:00'];
  assert.deepEqual([...values].sort(time.compareInstants), ['2026-10-25T02:30:00+02:00', '2026-10-25T02:15:00+01:00']);
  assert.deepEqual([...values].sort(), values, 'a string sort gets it wrong');
});

test('formatting uses the presentation zone and locale, whatever the process zone', () => {
  assert.strictEqual(time.formatTime('2026-07-01T12:00:00Z', rome), '14:00');
  assert.strictEqual(time.formatTime('2026-01-15T12:00:00Z', rome), '13:00', 'DST per instant');
  assert.strictEqual(plain(time.formatTime('2026-07-01T14:00:00+02:00', angeles)), '05:00 AM');
  assert.strictEqual(
    time.formatInstant('2026-07-01T12:00:00Z', { dateStyle: 'short' }, { locale: 'it', timeZone: 'Pacific/Kiritimati' }),
    '02/07/26',
    'the day follows the zone',
  );
  assert.strictEqual(time.formatTime(Date.UTC(2026, 6, 1, 12), rome), '14:00', 'epoch ms');
  assert.strictEqual(time.formatTime(new Date(Date.UTC(2026, 6, 1, 12)), rome), '14:00', 'Date');
  for (const value of ['nope', '2026-07-01T14:00:00', undefined, null, Number.NaN, '']) {
    assert.strictEqual(time.formatInstant(value, undefined, rome), '', String(value));
  }
});

test('an unknown zone falls back to UTC with the label and warns once; calendar days never shift', () => {
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (message: unknown) => warnings.push(message);
  try {
    const mars = { locale: 'it', timeZone: 'Mars/Olympus' };
    assert.strictEqual(time.formatTime('2026-07-01T12:00:00Z', mars), '12:00 UTC');
    time.formatTime('2026-07-01T12:00:00Z', mars);
    assert.strictEqual(warnings.length, 1, 'reported once');
  } finally {
    console.warn = warn;
  }
  assert.strictEqual(time.formatDay('2026-03-01', { dateStyle: 'short' }, angeles), '3/1/26');
  assert.strictEqual(
    time.formatDay('2026-03-01', { dateStyle: 'short' }, { locale: 'it', timeZone: 'Pacific/Kiritimati' }),
    '01/03/26',
  );
  assert.strictEqual(time.formatWallClock('2026-07-01', '09:30:00', 'Europe/Rome', rome), '1 lug 2026 09:30 (Europe/Rome)');
  assert.strictEqual(time.formatUtc('2026-07-01T14:00:00+02:00'), '2026-07-01 12:00:00');
  assert.strictEqual(time.formatUtc('nope'), '');
});

test('zone ids: IANA ids known to the runtime only; the browser zone is never UTC or Etc/*', () => {
  for (const zone of ['Europe/Rome', 'Asia/Calcutta', 'Europe/Kiev', 'UTC', 'America/Argentina/Buenos_Aires']) {
    assert.isTrue(time.isTimeZoneId(zone), zone);
  }
  for (const zone of ['Mars/Olympus', 'W. Europe Standard Time', 'Europe/Rome;x', '', 7, 'a'.repeat(65), '../etc', '+01', '+0100', '-05', 'europe/rome', 'EUROPE/ROME', 'utc']) {
    assert.isFalse(time.isTimeZoneId(zone), String(zone));
  }
  const browser = time.browserTimeZone();
  assert.isTrue(browser === undefined || (time.isTimeZoneId(browser) && browser !== 'UTC' && !browser.startsWith('Etc/')));
});

test('the presentation source is read per call, so concurrent requests keep their own zone', () => {
  let active = rome;
  time.usePresentation(() => active);
  assert.strictEqual(time.formatTime('2026-07-01T12:00:00Z'), '14:00');
  active = angeles;
  assert.strictEqual(plain(time.formatTime('2026-07-01T12:00:00Z')), '05:00 AM');
  time.usePresentation(() => {
    throw new Error('outside a request');
  });
  assert.strictEqual(time.formatInstant('2026-07-01T12:00:00Z', { timeStyle: 'short', hour12: false }), '12:00', 'Foundation default: UTC');
  time.usePresentation(() => undefined, { fallback: rome });
  assert.strictEqual(time.formatTime('2026-07-01T12:00:00Z'), '14:00', 'a host fallback');
  assert.deepEqual({ ...time.defaultPresentation }, { locale: 'en-US', timeZone: 'UTC' });
});
