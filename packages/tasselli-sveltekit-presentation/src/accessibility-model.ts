import { isInstant } from './time.ts';

export const accessibilitySchemaVersion = 1 as const;

export type TextScale = 100 | 125 | 150 | 175 | 200;
export type LineSpacing = 'default' | 'wide' | 'wider';
export type BinarySpacing = 'default' | 'wide';
export type FontWeightPreference = 'default' | 'bold';
export type TextAlignPreference = 'default' | 'start';
/** `default` is whatever font the product's theme names for it; the other two are reading aids. */
export type FontFamilyPreference = 'default' | 'high-legibility' | 'dyslexia-oriented';
export type CursorSize = 'default' | 'large';
export type ColorSchemePreference = 'system' | 'light' | 'dark';
export type ContrastPreference = 'system' | 'standard' | 'high';
export type SaturationPreference = 'default' | 'low' | 'high' | 'monochrome';
export type MotionPreference = 'system' | 'reduced' | 'none';
export type ReadingGuide = 'none' | 'line' | 'mask';

export type AccessibilityOverrides = Partial<{
  textScale: TextScale;
  lineSpacing: LineSpacing;
  letterSpacing: BinarySpacing;
  wordSpacing: BinarySpacing;
  fontWeight: FontWeightPreference;
  textAlign: TextAlignPreference;
  fontFamily: FontFamilyPreference;
  underlineLinks: boolean;
  emphasizeFocus: boolean;
  highlightHeadings: boolean;
  highlightControls: boolean;
  cursorSize: CursorSize;
  colorScheme: ColorSchemePreference;
  contrast: ContrastPreference;
  saturation: SaturationPreference;
  motion: MotionPreference;
  readingGuide: ReadingGuide;
  hideDecorativeImages: boolean;
  singleKeyShortcuts: boolean;
}>;

export type EffectiveAccessibility = Required<AccessibilityOverrides>;

/** The record an account store keeps: the overrides with a revision for optimistic concurrency. */
export interface AccessibilityRecord {
  schemaVersion: 1;
  overrides: AccessibilityOverrides;
  revision: number;
  updatedAt: string | null;
}

/** The record a device keeps. It has no revision: nothing else writes it. */
export interface DeviceAccessibilityRecord {
  schemaVersion: 1;
  overrides: AccessibilityOverrides;
  updatedAt: string;
}

/** Thrown for a value that is not a valid preference, record or preset. The message never echoes the value. */
export class AccessibilityPreferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessibilityPreferenceError';
  }
}

export const accessibilityDefaults: Readonly<EffectiveAccessibility> = Object.freeze({
  textScale: 100,
  lineSpacing: 'default',
  letterSpacing: 'default',
  wordSpacing: 'default',
  fontWeight: 'default',
  textAlign: 'default',
  fontFamily: 'default',
  underlineLinks: false,
  emphasizeFocus: false,
  highlightHeadings: false,
  highlightControls: false,
  cursorSize: 'default',
  colorScheme: 'system',
  contrast: 'system',
  saturation: 'default',
  motion: 'system',
  readingGuide: 'none',
  hideDecorativeImages: false,
  singleKeyShortcuts: true,
});

function oneOf<const T extends readonly unknown[]>(values: T) {
  return (value: unknown): value is T[number] => values.includes(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

const validators = {
  textScale: oneOf([100, 125, 150, 175, 200] as const),
  lineSpacing: oneOf(['default', 'wide', 'wider'] as const),
  letterSpacing: oneOf(['default', 'wide'] as const),
  wordSpacing: oneOf(['default', 'wide'] as const),
  fontWeight: oneOf(['default', 'bold'] as const),
  textAlign: oneOf(['default', 'start'] as const),
  fontFamily: oneOf(['default', 'high-legibility', 'dyslexia-oriented'] as const),
  underlineLinks: isBoolean,
  emphasizeFocus: isBoolean,
  highlightHeadings: isBoolean,
  highlightControls: isBoolean,
  cursorSize: oneOf(['default', 'large'] as const),
  colorScheme: oneOf(['system', 'light', 'dark'] as const),
  contrast: oneOf(['system', 'standard', 'high'] as const),
  saturation: oneOf(['default', 'low', 'high', 'monochrome'] as const),
  motion: oneOf(['system', 'reduced', 'none'] as const),
  readingGuide: oneOf(['none', 'line', 'mask'] as const),
  hideDecorativeImages: isBoolean,
  singleKeyShortcuts: isBoolean,
} satisfies { [K in keyof EffectiveAccessibility]: (value: unknown) => value is EffectiveAccessibility[K] };

export type AccessibilityPreferenceKey = keyof typeof validators;
export const accessibilityPreferenceKeys: readonly AccessibilityPreferenceKey[] = Object.freeze(
  Object.keys(validators) as AccessibilityPreferenceKey[],
);

function plainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new AccessibilityPreferenceError('Expected an object.');
  }
  return value as Record<string, unknown>;
}

function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = plainObject(value);
  const present = Object.keys(object);
  if (present.length !== keys.length || present.some((key) => !keys.includes(key))) {
    throw new AccessibilityPreferenceError('Unexpected object fields.');
  }
  return object;
}

function assign<K extends AccessibilityPreferenceKey>(target: AccessibilityOverrides, key: K, value: EffectiveAccessibility[K]) {
  (target as Record<AccessibilityPreferenceKey, EffectiveAccessibility[AccessibilityPreferenceKey]>)[key] = value;
}

/** Validates a set of overrides. Unknown keys and invalid values throw; the result is a fresh object. */
export function accessibilityOverrides(value: unknown): AccessibilityOverrides {
  const object = plainObject(value);
  const keys = Object.keys(object);
  if (keys.some((key) => !Object.hasOwn(validators, key))) throw new AccessibilityPreferenceError('Unknown accessibility preference.');
  const result: AccessibilityOverrides = {};
  for (const key of keys as AccessibilityPreferenceKey[]) {
    const candidate = object[key];
    if (!(validators[key] as (value: unknown) => boolean)(candidate)) {
      throw new AccessibilityPreferenceError('Invalid accessibility preference.');
    }
    assign(result, key, candidate as never);
  }
  return result;
}

function isRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function accessibilityRecord(value: unknown): AccessibilityRecord {
  const object = exactObject(value, ['schemaVersion', 'overrides', 'revision', 'updatedAt']);
  const { schemaVersion, revision, updatedAt } = object;
  if (schemaVersion !== accessibilitySchemaVersion || !isRevision(revision) || !(updatedAt === null || isInstant(updatedAt))) {
    throw new AccessibilityPreferenceError('Invalid accessibility record.');
  }
  return { schemaVersion: accessibilitySchemaVersion, overrides: accessibilityOverrides(object.overrides), revision, updatedAt };
}

export function deviceAccessibilityRecord(value: unknown): DeviceAccessibilityRecord {
  const object = exactObject(value, ['schemaVersion', 'overrides', 'updatedAt']);
  const { schemaVersion, updatedAt } = object;
  if (schemaVersion !== accessibilitySchemaVersion || !isInstant(updatedAt)) {
    throw new AccessibilityPreferenceError('Invalid device accessibility record.');
  }
  return { schemaVersion: accessibilitySchemaVersion, overrides: accessibilityOverrides(object.overrides), updatedAt };
}

/** The defaults with the overrides on top. */
export function effectiveAccessibility(overrides: AccessibilityOverrides): EffectiveAccessibility {
  return { ...accessibilityDefaults, ...accessibilityOverrides(overrides) };
}

/** The overrides as JSON in the order of `accessibilityPreferenceKeys`, so equal overrides give equal strings. */
export function canonicalAccessibility(value: AccessibilityOverrides): string {
  const normalized = accessibilityOverrides(value);
  return JSON.stringify(
    Object.fromEntries(accessibilityPreferenceKeys.filter((key) => Object.hasOwn(normalized, key)).map((key) => [key, normalized[key]])),
  );
}

export function sameAccessibility(left: AccessibilityOverrides, right: AccessibilityOverrides): boolean {
  return canonicalAccessibility(left) === canonicalAccessibility(right);
}

/** One preference changed; `undefined` removes the override so the default applies again. */
export function updateAccessibility<K extends AccessibilityPreferenceKey>(
  current: AccessibilityOverrides,
  key: K,
  value: EffectiveAccessibility[K] | undefined,
): AccessibilityOverrides {
  const next = { ...accessibilityOverrides(current) };
  if (value === undefined) delete next[key];
  else {
    if (!Object.hasOwn(validators, key) || !(validators[key] as (value: unknown) => boolean)(value)) {
      throw new AccessibilityPreferenceError('Invalid accessibility preference.');
    }
    assign(next, key, value);
  }
  return next;
}

/** Named bundles of overrides. Their labels are product copy, resolved where the presets are shown. */
export const accessibilityPresets = Object.freeze({
  'larger-text': { overrides: { textScale: 150, lineSpacing: 'wide' } },
  'reduced-motion': { overrides: { motion: 'reduced' } },
  focus: { overrides: { readingGuide: 'line', hideDecorativeImages: true, saturation: 'low', motion: 'reduced' } },
  'easier-reading': {
    overrides: { fontFamily: 'high-legibility', letterSpacing: 'wide', wordSpacing: 'wide', textAlign: 'start', underlineLinks: true },
  },
} satisfies Record<string, { overrides: AccessibilityOverrides }>);

export type AccessibilityPresetId = keyof typeof accessibilityPresets;

function presetOverrides(id: AccessibilityPresetId): AccessibilityOverrides {
  if (!Object.hasOwn(accessibilityPresets, id)) throw new AccessibilityPreferenceError('Unknown accessibility preset.');
  return accessibilityPresets[id].overrides;
}

/** The presets whose every value is in effect. */
export function activeAccessibilityPresets(overrides: AccessibilityOverrides): AccessibilityPresetId[] {
  const effective = effectiveAccessibility(overrides);
  return (Object.keys(accessibilityPresets) as AccessibilityPresetId[]).filter((id) =>
    Object.entries(accessibilityPresets[id].overrides).every(([key, value]) => effective[key as AccessibilityPreferenceKey] === value),
  );
}

export function applyAccessibilityPreset(current: AccessibilityOverrides, id: AccessibilityPresetId): AccessibilityOverrides {
  return accessibilityOverrides({ ...current, ...presetOverrides(id) });
}

/** Removes the preset's values unless another active preset needs the same value. */
export function removeAccessibilityPreset(current: AccessibilityOverrides, id: AccessibilityPresetId): AccessibilityOverrides {
  const own = presetOverrides(id);
  const next = { ...accessibilityOverrides(current) };
  const otherActive = activeAccessibilityPresets(current).filter((value) => value !== id);
  for (const [rawKey, value] of Object.entries(own)) {
    const key = rawKey as AccessibilityPreferenceKey;
    const shared = otherActive.some((other) => (accessibilityPresets[other].overrides as AccessibilityOverrides)[key] === value);
    if (!shared && next[key] === value) delete next[key];
  }
  return next;
}
