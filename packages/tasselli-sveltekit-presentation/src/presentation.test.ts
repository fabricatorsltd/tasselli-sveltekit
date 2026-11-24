import { assert, test } from 'vitest';
import {
  InvalidPresentationSettings,
  assertPresentationSettings,
  presentationFor,
  presentationSettingsIssues,
  type PresentationSettings,
} from './presentation.ts';

const settings: PresentationSettings = { locales: ['en', 'de'], baseLocale: 'en' };

test('the first allowed value wins, separately for locale and zone, in the order the host lists its sources', () => {
  assert.deepEqual(
    presentationFor(settings, [
      { source: 'account', locale: 'de', timeZone: null },
      { source: 'browser', locale: 'en', timeZone: 'America/Los_Angeles' },
    ]),
    { locale: 'de', timeZone: 'America/Los_Angeles', origin: { locale: 'account', timeZone: 'browser' } },
  );
  assert.deepEqual(
    presentationFor(settings, [
      { source: 'browser', locale: 'en', timeZone: 'Europe/Berlin' },
      { source: 'account', locale: 'de', timeZone: 'Asia/Tokyo' },
    ]),
    { locale: 'en', timeZone: 'Europe/Berlin', origin: { locale: 'browser', timeZone: 'browser' } },
    'a different order changes the winner',
  );
});

test('absent, malformed and disallowed values fall back to the configured defaults', () => {
  for (const zone of [undefined, null, '', 'Foo/Bar', 'Europe/Rome;x', '../etc', 'x'.repeat(65)]) {
    assert.deepEqual(
      presentationFor(settings, [{ source: 'browser', locale: 'fr', timeZone: zone }]),
      { locale: 'en', timeZone: 'UTC', origin: { locale: 'fallback', timeZone: 'fallback' } },
      String(zone),
    );
  }
  assert.strictEqual(presentationFor(settings, []).timeZone, 'UTC', 'the Kit default zone');
  const berlin = { locales: ['en', 'de'], baseLocale: 'de', defaultTimeZone: 'Europe/Berlin' };
  assert.deepEqual(
    presentationFor(berlin, [{ source: 'browser' }]),
    { locale: 'de', timeZone: 'Europe/Berlin', origin: { locale: 'fallback', timeZone: 'fallback' } },
  );
});

test('locales match exactly; without a zone allowlist every valid zone is allowed, with one only listed zones', () => {
  assert.strictEqual(presentationFor(settings, [{ source: 'x', locale: 'EN' }]).locale, 'en', 'no case folding');
  assert.strictEqual(presentationFor(settings, [{ source: 'x', timeZone: 'Asia/Kolkata' }]).timeZone, 'Asia/Kolkata');
  assert.strictEqual(presentationFor(settings, [{ source: 'x', timeZone: 'europe/rome' }]).timeZone, 'UTC', 'one spelling per zone');
  const limited = { ...settings, timeZones: ['UTC', 'Europe/Berlin'] };
  assert.strictEqual(presentationFor(limited, [{ source: 'x', timeZone: 'Asia/Kolkata' }]).timeZone, 'UTC');
  assert.strictEqual(presentationFor(limited, [{ source: 'x', timeZone: 'Europe/Berlin' }]).timeZone, 'Europe/Berlin');
});

test('invalid settings fail closed with issues that never echo values', () => {
  const cases: [PresentationSettings, RegExp][] = [
    [{ locales: [], baseLocale: 'en' }, /at least one locale/],
    [{ locales: ['en'], baseLocale: 'de' }, /baseLocale/],
    [{ locales: ['en', 'en'], baseLocale: 'en' }, /duplicates/],
    [{ locales: ['en', 'not a locale'], baseLocale: 'en' }, /malformed/],
    [{ locales: Array.from({ length: 101 }, (_, i) => `l${String(i).padStart(3, '0')}`), baseLocale: 'l000' }, /more than 100/],
    [{ locales: ['en'], baseLocale: 'en', defaultTimeZone: 'Mars/Olympus' }, /defaultTimeZone/],
    [{ locales: ['en'], baseLocale: 'en', timeZones: [] }, /timeZones/],
    [{ locales: ['en'], baseLocale: 'en', timeZones: ['UTC', 'Mars/Olympus'] }, /unknown/],
    [{ locales: ['en'], baseLocale: 'en', timeZones: ['Europe/Berlin'] }, /defaultTimeZone must be one of timeZones/],
  ];
  for (const [invalid, issue] of cases) {
    const issues = presentationSettingsIssues(invalid);
    assert.isTrue(issues.some((text) => issue.test(text)), `${issue}: ${issues.join(', ')}`);
    assert.isFalse(issues.join(' ').includes('Mars'), 'values are not echoed');
    assert.throws(() => presentationFor(invalid, []), InvalidPresentationSettings);
  }
  assert.deepEqual(presentationSettingsIssues(settings), []);
});

test('the verdict is cached per settings object', () => {
  const invalid = { locales: ['en'], baseLocale: 'de' };
  assert.throws(() => assertPresentationSettings(invalid), InvalidPresentationSettings);
  invalid.baseLocale = 'en';
  assert.throws(() => assertPresentationSettings(invalid), InvalidPresentationSettings, undefined, 'mutating a validated object does not revalidate');
  assert.doesNotThrow(() => assertPresentationSettings({ ...invalid }));
});
