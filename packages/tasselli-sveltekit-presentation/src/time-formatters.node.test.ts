import { afterEach, assert, beforeEach, test, vi } from 'vitest';
import { presentationFor } from './presentation.ts';
import * as time from './time.ts';

// How many Intl.DateTimeFormat objects a request or a list builds. Node only: it replaces the global.

const real = Intl.DateTimeFormat;
let built: string[] = [];
beforeEach(() => {
  built = [];
  Intl.DateTimeFormat = new Proxy(real, {
    construct(target, args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      built.push(`${String(args[0])} ${args[1]?.timeZone}`);
      return new target(...args);
    },
  });
});
afterEach(() => {
  Intl.DateTimeFormat = real;
  vi.restoreAllMocks();
});

const instant = Date.UTC(2026, 6, 1, 12);
const zones = Intl.supportedValuesOf('timeZone').filter((zone) => zone.includes('/'));

test('with an allowlist a zone the browser sent builds no formatter, listed or not', () => {
  const settings = { locales: ['en'], baseLocale: 'en', timeZones: ['UTC', 'Europe/Berlin'] };
  presentationFor(settings, []);
  built = [];
  const zoneOf = (timeZone: string) => presentationFor(settings, [{ source: 'browser', timeZone }]).timeZone;
  assert.deepEqual(['Europe/Berlin', 'Europe/Paris', 'Mars/Olympus', 'europe/berlin', ''].map(zoneOf), ['Europe/Berlin', 'UTC', 'UTC', 'UTC', 'UTC']);
  assert.deepEqual(built, []);
});

test('a list of dates builds one formatter per locale, zone and style, and each keeps its own output', () => {
  const styles: Intl.DateTimeFormatOptions[] = [time.dateTimeStyle, time.timeStyle, { dateStyle: 'full' }];
  const cases = ['it', 'en'].flatMap((locale) => ['Europe/Rome', 'Asia/Tokyo'].flatMap((timeZone) => styles.map((style) => ({ locale, timeZone, style }))));
  for (let row = 0; row < 5; row++) {
    for (const { locale, timeZone, style } of cases) {
      const at = instant + row * 3_600_000;
      assert.strictEqual(time.formatInstant(at, style, { locale, timeZone }), new real(locale, { ...style, timeZone }).format(at));
    }
  }
  assert.strictEqual(built.length, cases.length);
});

test('a visitor who sends every zone in turn keeps no more than the bound, and a zone in use stays', () => {
  assert.isAbove(zones.length, 100);
  const used = { locale: 'fr', timeZone: 'Europe/Rome' };
  time.formatInstant(instant, time.dateTimeStyle, used);
  for (const zone of zones) {
    assert.isTrue(time.isTimeZoneId(zone), zone);
    time.formatInstant(instant, time.dateTimeStyle, used);
  }
  assert.strictEqual(built.filter((key) => key === 'fr Europe/Rome').length, 1);
  built = [];
  for (const zone of zones) time.isTimeZoneId(zone);
  assert.isAtLeast(built.length, zones.length - 32, 'the earlier zones were dropped');
});

test('a zone unknown to the runtime is refused every time, and formats as UTC with its suffix', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (let round = 0; round < 3; round++) {
    assert.isFalse(time.isTimeZoneId('Mars/Phobos'));
    assert.match(time.formatInstant(instant, time.timeStyle, { locale: 'en', timeZone: 'Mars/Phobos' }), / UTC$/);
  }
  assert.strictEqual(warn.mock.calls.length, 1);
  assert.notMatch(time.formatInstant(instant, time.timeStyle, { locale: 'en', timeZone: 'UTC' }), /UTC/);
});
