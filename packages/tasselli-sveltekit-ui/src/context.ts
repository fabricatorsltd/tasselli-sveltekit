import { getContext, setContext, type Component } from 'svelte';
import { resolveUiContext, type IconResolver as CoreIconResolver, type UiConfig as CoreUiConfig, type UiContext as CoreUiContext } from '@tasselli/ui-core/context';

export { isStepUpRequired, kitErrorMessage, stepUpRequiredCode } from '@tasselli/ui-core/context';
export type { ErrorMessage, InstantFormatter, QrRenderer, StepUpHandler, StepUpRequest, UiIconName } from '@tasselli/ui-core/context';

/** A component that draws one glyph. It receives `class` and must be decorative (`aria-hidden`). */
export type IconComponent = Component<{ class?: string }>;

/** Answers the product's icon for a glyph, or `undefined` to use the built-in neutral one. */
export type IconResolver = CoreIconResolver<IconComponent>;

export interface UiConfig extends CoreUiConfig<IconComponent> {}

export interface UiContext extends CoreUiContext<IconComponent> {}

const key = Symbol.for('fabricatorsltd.tasselli-sveltekit-ui');

/**
 * Provides the product's copy, icons, error messages, step-up handler and toaster to every Kit component below the
 * calling component. Call it while a component initializes (`<UiProvider>` does). Properties of `read()` are read
 * on use, so a provider can pass getters over its props. A provider inside another one overrides only what it sets.
 */
export function setUiContext(read: () => UiConfig): UiContext {
  const context = resolveUiContext(read, getContext<UiContext | undefined>(key));
  setContext(key, context);
  return context;
}

const defaults: UiContext = resolveUiContext(() => ({}), undefined, true);

/** The context a component reads: the nearest provider's, or the neutral English defaults without one. */
export function getUiContext(): UiContext {
  return getContext<UiContext | undefined>(key) ?? defaults;
}
