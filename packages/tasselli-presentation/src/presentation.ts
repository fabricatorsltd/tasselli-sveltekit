import { isTimeZoneId, type Presentation } from './time.ts';

export interface PresentationSettings {
  /** Locales the host serves, in its own spelling (for example the Paraglide locales). Required, no default. */
  locales: readonly string[];
  /** The locale used when no source offers an allowed one. Must be one of `locales`. */
  baseLocale: string;
  /** An optional zone allowlist; without it every IANA zone known to the runtime is allowed. */
  timeZones?: readonly string[] | undefined;
  /** The zone used when no source offers an allowed one. Defaults to `UTC`. */
  defaultTimeZone?: string | undefined;
}

/**
 * One place a preference can come from, for example the person's saved preference, the UI locale and the browser
 * zone cookie. `presentationFor` reads sources in order and takes, separately for locale and zone, the first allowed
 * value. Absent, malformed or disallowed values are skipped.
 */
export interface PresentationSource<Name extends string = string> {
  source: Name;
  locale?: string | null | undefined;
  timeZone?: string | null | undefined;
}

export interface ResolvedPresentation<Name extends string = string> extends Presentation {
  /** The source each value came from, or `fallback` for the configured defaults. */
  origin: { locale: Name | 'fallback'; timeZone: Name | 'fallback' };
}

const presentationLimits = Object.freeze({ locales: 100, timeZones: 500 });

const localePattern = /^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]{1,8}){0,4}$/;

/** Thrown for settings that cannot produce a valid presentation. The host answers 503 instead of guessing. */
export class InvalidPresentationSettings extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid presentation settings: ${issues.join('; ')}`);
    this.name = 'InvalidPresentationSettings';
    this.issues = issues;
  }
}

/** Every problem with the settings, as messages that name fields but never echo values. Empty when valid. */
export function presentationSettingsIssues(settings: PresentationSettings): string[] {
  const issues: string[] = [];
  const { locales, baseLocale, timeZones } = settings;
  const defaultTimeZone = settings.defaultTimeZone ?? 'UTC';
  if (!Array.isArray(locales) || locales.length === 0) issues.push('locales must list at least one locale');
  else if (locales.length > presentationLimits.locales) issues.push(`locales lists more than ${presentationLimits.locales} entries`);
  else if (locales.some((locale) => typeof locale !== 'string' || !localePattern.test(locale))) issues.push('locales contains a malformed locale');
  else if (new Set(locales).size !== locales.length) issues.push('locales contains duplicates');
  else if (!locales.includes(baseLocale)) issues.push('baseLocale must be one of locales');
  if (!isTimeZoneId(defaultTimeZone)) issues.push('defaultTimeZone is not a time zone known to this runtime');
  if (timeZones !== undefined) {
    if (!Array.isArray(timeZones) || timeZones.length === 0) issues.push('timeZones must be absent or list at least one zone');
    else if (timeZones.length > presentationLimits.timeZones) issues.push(`timeZones lists more than ${presentationLimits.timeZones} entries`);
    else if (timeZones.some((zone) => !isTimeZoneId(zone))) issues.push('timeZones contains a zone unknown to this runtime');
    else if (isTimeZoneId(defaultTimeZone) && !timeZones.includes(defaultTimeZone)) issues.push('defaultTimeZone must be one of timeZones');
  }
  return issues;
}

const verdicts = new WeakMap<PresentationSettings, readonly string[]>();

/** Validates the settings once per settings object; throws InvalidPresentationSettings when they are invalid. */
export function assertPresentationSettings(settings: PresentationSettings): void {
  let issues = verdicts.get(settings);
  if (!issues) {
    issues = Object.freeze(presentationSettingsIssues(settings));
    verdicts.set(settings, issues);
  }
  if (issues.length) throw new InvalidPresentationSettings(issues);
}

/**
 * The locale and zone for one request, resolved against the allowlists. Values sent by the browser are only
 * candidates: the result is always an allowed locale and zone, so it can be forwarded as `x-locale` and `x-timezone`.
 * Settings objects are validated once and cached; reuse the same object across requests.
 */
export function presentationFor<Name extends string>(
  settings: PresentationSettings,
  sources: readonly PresentationSource<Name>[],
): ResolvedPresentation<Name> {
  assertPresentationSettings(settings);
  // The settings check found every listed zone known, so the list alone answers for a value the browser sent.
  const allowedZone = (zone: string) => (settings.timeZones ? settings.timeZones.includes(zone) : isTimeZoneId(zone));
  let locale: { value: string; origin: Name | 'fallback' } = { value: settings.baseLocale, origin: 'fallback' };
  let timeZone: { value: string; origin: Name | 'fallback' } = {
    value: settings.defaultTimeZone ?? 'UTC',
    origin: 'fallback',
  };
  let localeFound = false;
  let zoneFound = false;
  for (const candidate of sources) {
    if (!localeFound && typeof candidate.locale === 'string' && settings.locales.includes(candidate.locale)) {
      locale = { value: candidate.locale, origin: candidate.source };
      localeFound = true;
    }
    if (!zoneFound && typeof candidate.timeZone === 'string' && allowedZone(candidate.timeZone)) {
      timeZone = { value: candidate.timeZone, origin: candidate.source };
      zoneFound = true;
    }
    if (localeFound && zoneFound) break;
  }
  return { locale: locale.value, timeZone: timeZone.value, origin: { locale: locale.origin, timeZone: timeZone.origin } };
}
