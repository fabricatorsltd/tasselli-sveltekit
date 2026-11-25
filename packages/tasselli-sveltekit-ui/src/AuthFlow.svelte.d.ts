import type { Component } from 'svelte';
import type { AuthFlowContext, AuthFlowMode, AuthFlowProps, AuthFlowProviderContext } from './props.js';

export type { AuthFlowContext, AuthFlowMode, AuthFlowProps, AuthFlowProviderContext };
declare const AuthFlow: Component<AuthFlowProps, {}, 'mode' | 'token'>;
type AuthFlow = ReturnType<typeof AuthFlow>;
export default AuthFlow;
