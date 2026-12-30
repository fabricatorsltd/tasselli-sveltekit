import { effectiveAccessibility, type AccessibilityOverrides } from './accessibility-model.ts';
import {
  accessibilityAttributes,
  accessibilityColors,
  accessibilityColorsStyleId,
  accessibilityLayoutStyle,
  fontFor,
  type AccessibilityTheme,
} from './accessibility-render.ts';

export interface MediaQueryLike {
  matches: boolean;
  addEventListener(type: 'change', listener: () => void): void;
  removeEventListener(type: 'change', listener: () => void): void;
}

/** The slice of `window` the applier reads. */
export interface AccessibilityWindow {
  matchMedia(query: string): MediaQueryLike;
}

/** The slice of `<html>` the applier writes; an `HTMLElement` fits. */
export interface AccessibilityRoot {
  dataset: Record<string, string | undefined>;
  style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty' | 'getPropertyValue'>;
  ownerDocument?: {
    fonts?: { check(font: string): boolean; load(font: string): Promise<unknown> };
    getElementById?(id: string): { remove(): void } | null;
  } | null;
}

/**
 * Keeps `<html>` in step with the preferences: data attributes for the product's CSS, `--text-scale` and
 * `--font-sans`, and the colors the theme resolves. Media queries (color scheme, contrast, motion, forced colors)
 * are followed live.
 *
 * A font that is not loaded yet keeps the current family until its file arrives (a failed load switches anyway), so
 * text swaps once instead of passing through the fallback. A family the server already rendered stays.
 */
export class AccessibilityApplier {
  readonly #dark: MediaQueryLike;
  readonly #contrast: MediaQueryLike;
  readonly #motion: MediaQueryLike;
  readonly #forcedColors: MediaQueryLike;
  readonly #root: AccessibilityRoot;
  #overrides: AccessibilityOverrides = {};
  #theme: AccessibilityTheme | undefined;
  #active = false;
  #colorNames: string[] = [];
  #fontQueued = false;
  readonly #change = () => this.#render();

  constructor(root: AccessibilityRoot, window: AccessibilityWindow, theme?: AccessibilityTheme) {
    this.#root = root;
    this.#theme = theme;
    this.#dark = window.matchMedia('(prefers-color-scheme: dark)');
    this.#contrast = window.matchMedia('(prefers-contrast: more)');
    this.#motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.#forcedColors = window.matchMedia('(forced-colors: active)');
  }

  /** Starts following the media queries and applies the preferences. Invalid overrides throw before anything changes. */
  start(overrides: AccessibilityOverrides, theme?: AccessibilityTheme): void {
    effectiveAccessibility(overrides);
    if (!this.#active) {
      this.#active = true;
      for (const query of this.#queries()) query.addEventListener('change', this.#change);
    }
    this.update(overrides, theme);
  }

  /** Applies new preferences, and a new theme when one is given (for example after the product's branding changed). */
  update(overrides: AccessibilityOverrides, theme?: AccessibilityTheme): void {
    effectiveAccessibility(overrides);
    this.#overrides = overrides;
    if (theme) this.#theme = theme;
    this.#render();
  }

  dispose(): void {
    if (!this.#active) return;
    this.#active = false;
    for (const query of this.#queries()) query.removeEventListener('change', this.#change);
  }

  #queries(): MediaQueryLike[] {
    return [this.#dark, this.#contrast, this.#motion, this.#forcedColors];
  }

  #applyFont(): void {
    if (!this.#active) return;
    const value = effectiveAccessibility(this.#overrides);
    this.#root.dataset.fontFamily = value.fontFamily;
    this.#root.style.setProperty('--font-sans', accessibilityLayoutStyle(value, this.#theme)['--font-sans']!);
  }

  // Decided once the synchronous updates of this task are done: hydration applies the device and account values in a
  // row, and only the last one counts.
  #scheduleFont(): void {
    const fonts = this.#root.ownerDocument?.fonts;
    if (!fonts) {
      this.#applyFont();
      return;
    }
    if (this.#fontQueued) return;
    this.#fontQueued = true;
    queueMicrotask(() => {
      this.#fontQueued = false;
      const value = effectiveAccessibility(this.#overrides);
      const face = fontFor(value.fontFamily, this.#theme)?.face;
      const query = face && `1em "${face}"`;
      const shown = this.#root.style.getPropertyValue('--font-sans') === accessibilityLayoutStyle(value, this.#theme)['--font-sans'];
      let loaded = true;
      try {
        loaded = !query || shown || fonts.check(query);
      } catch {
        loaded = true;
      }
      if (loaded) {
        this.#applyFont();
        return;
      }
      const family = value.fontFamily;
      const needed = query as string;
      const apply = () => {
        if (effectiveAccessibility(this.#overrides).fontFamily === family) this.#applyFont();
      };
      Promise.resolve()
        .then(() => fonts.load(needed))
        .then(apply, apply);
    });
  }

  #render(): void {
    if (!this.#active) return;
    const value = effectiveAccessibility(this.#overrides);
    const attributes = accessibilityAttributes(value, {
      dark: this.#dark.matches,
      highContrast: this.#contrast.matches,
      reducedMotion: this.#motion.matches,
      forcedColors: this.#forcedColors.matches,
    });
    // The font family is applied with its variable, once the face is ready.
    const { fontFamily: _fontFamily, ...rest } = attributes;
    Object.assign(this.#root.dataset, rest);
    this.#root.style.setProperty('--text-scale', accessibilityLayoutStyle(value, this.#theme)['--text-scale']!);
    this.#scheduleFont();
    for (const name of this.#colorNames) this.#root.style.removeProperty(name);
    this.#colorNames = [];
    // The server stylesheet only bridges the first paint: from here the client owns the colors, so a later theme
    // without them never keeps the first one's palette.
    this.#root.ownerDocument?.getElementById?.(accessibilityColorsStyleId)?.remove();
    if (this.#forcedColors.matches) return;
    const colors = accessibilityColors(this.#theme, {
      scheme: attributes.colorScheme === 'dark' ? 'dark' : 'light',
      contrast: attributes.contrast === 'high' ? 'high' : 'standard',
      saturation: value.saturation,
    });
    this.#colorNames = Object.keys(colors);
    for (const [name, color] of Object.entries(colors)) this.#root.style.setProperty(name, color);
  }
}
