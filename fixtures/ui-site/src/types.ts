// What a product's editor sees from the package's .svelte.d.ts files; checked by svelte-check, never run. An unused
// `@ts-expect-error` is an error, so the directive must keep catching the mistake.
import type { ComponentProps } from 'svelte';
import type ConfirmDialog from '@fabricatorsltd/tasselli-sveltekit-ui/ConfirmDialog.svelte';

type Props = ComponentProps<typeof ConfirmDialog>;
const action = async () => {};

export const skippable: Props = { title: 'Delete?', action, shiftSkip: true };
export const typed: Props = { title: 'Delete?', action, typed: { phrase: 'acme' } };
// @ts-expect-error a typed confirmation cannot be skipped
export const both: Props = { title: 'Delete?', action, typed: { phrase: 'acme' }, shiftSkip: true };
