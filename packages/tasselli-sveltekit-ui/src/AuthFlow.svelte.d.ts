import type { Component } from 'svelte';
import type { AuthFlowActivity, AuthFlowContext, AuthFlowMode, AuthFlowProps, AuthFlowProviderContext, PasswordSuffixControl } from './props.js';

export type { AuthFlowActivity, AuthFlowContext, AuthFlowMode, AuthFlowProps, AuthFlowProviderContext, PasswordSuffixControl };
declare const AuthFlow: Component<AuthFlowProps, {}, 'mode' | 'token'>;
type AuthFlow = ReturnType<typeof AuthFlow>;
export default AuthFlow;
