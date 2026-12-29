// Node-only, as ConfirmDialog.types.node.test.ts is. Checked by svelte-check (npm run check), not at run time: the types
// of `/context` and `/confirm` as a product writes them today, with no type argument and with Svelte's own types.
import { describe, expect, it } from 'vitest';
import type { Component, Snippet } from 'svelte';
import type { ActionOutcome, ConfirmDialogBase, ConfirmDialogProps, ConfirmTriggerProps, RunOptions, TypedConfirmation } from './confirm.js';
import type { ErrorMessage, IconComponent, IconResolver, StepUpHandler, StepUpRequest, UiConfig, UiContext, UiIconName } from './context.js';
import type { UiProviderProps } from './props.js';

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <T extends true>(value: T) => value;

describe('the types of /context', () => {
  it('carry the icon as a Svelte component', () => {
    const glyph = (() => ({})) as unknown as Component<{ class?: string }>;
    const icon: IconResolver = (name: UiIconName) => (name === 'close' ? glyph : undefined);
    const config: UiConfig = { icon, messages: { 'kit.dialog.close': 'Close' }, apiBase: '/bff' };
    const drawn: Component<{ class?: string }> | undefined = config.icon?.('close');
    // @ts-expect-error an icon is a component, not markup
    const markup: UiConfig = { icon: () => '<svg></svg>' };
    expect([drawn, markup, same<Same<IconComponent, Component<{ class?: string }>>>(true), same<Same<UiContext['icon'], IconResolver | undefined>>(true)]).toHaveLength(4);
  });

  it('take no type argument', () => {
    // @ts-expect-error not generic
    type Config = UiConfig<IconComponent>;
    // @ts-expect-error not generic
    type Context = UiContext<IconComponent>;
    // @ts-expect-error not generic
    type Resolver = IconResolver<IconComponent>;
    expect([] as (Config | Context | Resolver)[]).toEqual([]);
  });

  it('can be extended, narrowed and handed to the provider', () => {
    interface ProductConfig extends UiConfig {
      brand: string;
    }
    interface ProductContext extends UiContext {
      brand: string;
    }
    const config: ProductConfig = { brand: 'Acme', errorMessage: ((error) => (error ? 'Sorry' : undefined)) satisfies ErrorMessage };
    const props: Omit<UiProviderProps, 'children'> = config;
    const words = (ui: Pick<UiContext, 't' | 'known'>) => ui.known({}) ?? ui.t('kit.dialog.close');
    const through = (ui: ProductContext) => words(ui);
    expect([props, through]).toHaveLength(2);
  });

  it('type a step-up handler', () => {
    const handler: StepUpHandler = async ({ error, methods, resume }: StepUpRequest) => error !== undefined && methods?.includes('totp') === true && resume?.kind === 'action';
    // @ts-expect-error an answer is a boolean or nothing
    const wrong: StepUpHandler = () => 'yes';
    expect([handler, wrong]).toHaveLength(2);
  });
});

describe('the types of /confirm', () => {
  it('take snippets for the trigger and the children', () => {
    const trigger = (() => {}) as unknown as Snippet<[ConfirmTriggerProps]>;
    const children = (() => {}) as unknown as Snippet;
    const typed: TypedConfirmation = { phrase: 'Acme', caseSensitive: true };
    const props: ConfirmDialogProps = { title: 'Delete?', action: async () => {}, trigger, children, typed };
    const base: ConfirmDialogBase = props;
    // @ts-expect-error a trigger takes the props it spreads
    const wrong: ConfirmDialogProps = { title: 'Delete?', action: async () => {}, trigger: (() => {}) as unknown as Snippet<[number]> };
    expect([base, wrong, same<Same<ConfirmDialogProps['children'], Snippet | undefined>>(true)]).toHaveLength(3);
  });

  it('tell the outcomes of an action apart', () => {
    const said = (outcome: ActionOutcome): unknown => (outcome.status === 'done' ? outcome.value : outcome.stepUp ? 'verify' : outcome.error);
    const options: RunOptions = { stepUp: undefined, isStepUp: () => false };
    expect([said({ status: 'failed', error: 'x', stepUp: false }), options.stepUp]).toEqual(['x', undefined]);
  });
});
