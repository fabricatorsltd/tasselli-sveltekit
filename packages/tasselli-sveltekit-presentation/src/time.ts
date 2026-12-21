// The one place that parses wire instants, formats dates and times and reads the browser zone. Every function takes the
// request presentation (locale and zone) explicitly or reads it from the source registered with usePresentation, so the
// server render and the browser show the same text whatever the process zone is.

export interface Presentation {
  locale: string;
  timeZone: string;
}

/** Used when no presentation source is registered or the source fails: the Tasselli defaults. */
export const defaultPresentation: Readonly<Presentation> = Object.freeze({ locale: 'en-US', timeZone: 'UTC' });

type PresentationSource = () => Presentation | undefined;

let source: PresentationSource = () => undefined;
let fallback: Presentation = defaultPresentation;

/**
 * Registers where the current presentation comes from: on the server a reader of the request being rendered (for
 * example `getRequestEvent().locals.presentation`), in the browser the page data. It is a function, never a shared
 * value, so concurrent server requests never see each other's zone.
 */
export function usePresentation(read: PresentationSource, options: { fallback?: Presentation } = {}): void {
  source = read;
  fallback = options.fallback ?? defaultPresentation;
}

function current(): Presentation {
  try {
    return source() ?? fallback;
  } catch {
    return fallback;
  }
}

const maxFormatters = 32;
const formatters = new Map<string, Intl.DateTimeFormat>();

// A formatter costs far more to build than to use, and holds no value it formatted. Bounded, the least recently used
// dropped first: the zone comes from a browser cookie, so the keys have no other limit.
function dateTimeFormat(locale: string, style: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify([locale, style]);
  const format = formatters.get(key) ?? new Intl.DateTimeFormat(locale, style);
  formatters.delete(key);
  formatters.set(key, format);
  if (formatters.size > maxFormatters) formatters.delete(formatters.keys().next().value!);
  return format;
}

// IANA spelling: segments start with an upper-case letter, so offsets (+01) and case variants (utc) are refused.
const zonePattern = /^(?=.{1,64}$)[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)*$/;

/**
 * An IANA zone id known to this runtime, in its canonical spelling. Legacy aliases the runtime still accepts
 * (Europe/Kiev) are valid; case variants of a zone (EUROPE/ROME) are not, so one zone never has two spellings.
 */
export function isTimeZoneId(value: unknown): value is string {
  if (typeof value !== 'string' || !zonePattern.test(value)) return false;
  let resolved: string;
  try {
    resolved = dateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return false;
  }
  return resolved === value || resolved.toLowerCase() !== value.toLowerCase();
}

/** The zone the browser reports, unless it is UTC or Etc/*: privacy-hardened browsers report UTC, which says nothing. */
export function browserTimeZone(): string | undefined {
  const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isTimeZoneId(zone) && zone !== 'UTC' && !zone.startsWith('Etc/') ? zone : undefined;
}

// ISO 8601 with Z or a +hh:mm/-hh:mm offset. Offset-less values are refused because Date.parse would read them in the
// process zone; +hhmm and numeric values are refused too.
const instantPattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;
const dayPattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const clockPattern = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

// Date.parse rolls impossible fields over (2026-02-30, 24:00), so each field is checked against the calendar first.
function isRealDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const lengths = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= lengths[month - 1]!;
}

/** Epoch milliseconds of a wire instant, or undefined when the value is not a valid offset-qualified instant. */
export function parseInstant(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = instantPattern.exec(value);
  if (!parts) return undefined;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = parts
    .slice(1)
    .map((part) => Number(part ?? 0)) as [number, number, number, number, number, number, number, number];
  if (!isRealDay(year, month, day) || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

export function isInstant(value: unknown): value is string {
  return parseInstant(value) !== undefined;
}

/** Compares instants by time, never as strings: offsets differ across DST. Invalid values sort as the epoch. */
export function compareInstants(left: string, right: string): number {
  return (parseInstant(left) ?? 0) - (parseInstant(right) ?? 0);
}

const warnedZones = new Set<string>();

function formatterFor(locale: string, timeZone: string, style: Intl.DateTimeFormatOptions) {
  try {
    return { format: dateTimeFormat(locale, { ...style, timeZone }), fallback: false };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    if (!warnedZones.has(timeZone)) {
      warnedZones.add(timeZone);
      console.warn(`[tasselli-sveltekit-presentation] ${timeZone} is unknown to this runtime; showing UTC.`);
    }
    return { format: dateTimeFormat(locale, { ...style, timeZone: 'UTC' }), fallback: true };
  }
}

function epoch(value: string | number | Date | null | undefined): number | undefined {
  const time = typeof value === 'string' ? parseInstant(value) : value instanceof Date ? value.getTime() : value;
  return typeof time === 'number' && Number.isFinite(time) ? time : undefined;
}

export const dateTimeStyle: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
export const timeStyle: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };

export type InstantInput = string | number | Date | null | undefined;

/** An instant (wire string, epoch ms or Date) in the presentation zone and locale. Invalid input gives ''. */
export function formatInstant(
  value: InstantInput,
  style: Intl.DateTimeFormatOptions = dateTimeStyle,
  presentation: Presentation = current(),
): string {
  const time = epoch(value);
  if (time === undefined) return '';
  const { format, fallback: utc } = formatterFor(presentation.locale, presentation.timeZone, style);
  const text = format.format(time);
  return utc ? `${text} UTC` : text;
}

export function formatTime(value: InstantInput, presentation?: Presentation): string {
  return formatInstant(value, timeStyle, presentation);
}

/** A calendar day (YYYY-MM-DD, a DateOnly), formatted in UTC so the day never shifts. Invalid input gives ''. */
export function formatDay(
  day: string,
  style: Intl.DateTimeFormatOptions = { dateStyle: 'medium' },
  presentation: Presentation = current(),
): string {
  const parts = dayPattern.exec(day);
  if (!parts || !isRealDay(Number(parts[1]), Number(parts[2]), Number(parts[3]))) return '';
  const time = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(time)) return '';
  return dateTimeFormat(presentation.locale, { ...style, timeZone: 'UTC' }).format(time);
}

/** A wall-clock value anchored to a zone (a day and HH:mm[:ss] of that zone), shown as is with the zone label. */
export function formatWallClock(day: string, time: string, zone: string, presentation: Presentation = current()): string {
  if (!clockPattern.test(time)) return '';
  const date = formatDay(day, { dateStyle: 'medium' }, presentation);
  return date ? `${date} ${time.slice(0, 5)} (${zone})` : '';
}

/** The UTC wall time of an instant as YYYY-MM-DD HH:mm:ss, for references people copy into a report. */
export function formatUtc(value: string | number | Date): string {
  const time = epoch(value);
  return time === undefined ? '' : new Date(time).toISOString().slice(0, 19).replace('T', ' ');
}
