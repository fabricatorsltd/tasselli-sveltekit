import type { Component } from 'svelte';
import type { EmailCodeFormat, EmailCodeInputProps } from './props.js';

export type { EmailCodeFormat, EmailCodeInputProps };
declare const EmailCodeInput: Component<EmailCodeInputProps, {}, 'value'>;
type EmailCodeInput = ReturnType<typeof EmailCodeInput>;
export default EmailCodeInput;
