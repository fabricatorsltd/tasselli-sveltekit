import type { Component } from 'svelte';
import type { LinkPasswordContext, LinkPasswordOutcome, LinkPasswordProps } from './props.js';

export type { LinkPasswordContext, LinkPasswordOutcome, LinkPasswordProps };
declare const LinkPassword: Component<LinkPasswordProps, {}, 'token'>;
type LinkPassword = ReturnType<typeof LinkPassword>;
export default LinkPassword;
