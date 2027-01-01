import type { Component } from 'svelte';
import type { ChangePasswordProps, ChangePasswordResult, PasswordSuffixControl } from './props.js';

export type { ChangePasswordProps, ChangePasswordResult, PasswordSuffixControl };
declare const ChangePassword: Component<ChangePasswordProps>;
type ChangePassword = ReturnType<typeof ChangePassword>;
export default ChangePassword;
