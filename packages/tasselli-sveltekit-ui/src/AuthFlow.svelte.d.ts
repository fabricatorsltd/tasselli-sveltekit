import type { Component } from 'svelte';
import type { AuthFlowContext, AuthFlowMode, AuthFlowProps, AuthFlowProviderContext, PasswordSuffixControl } from './props.js';

export type { AuthFlowContext, AuthFlowMode, AuthFlowProps, AuthFlowProviderContext, PasswordSuffixControl };
declare const AuthFlow: Component<AuthFlowProps, {}, 'mode' | 'token'>;
type AuthFlow = ReturnType<typeof AuthFlow>;
export default AuthFlow;
