import type { Component } from 'svelte';
import type { EmailConfirmationContext, EmailConfirmationOutcome, EmailConfirmationProps } from './props.js';

export type { EmailConfirmationContext, EmailConfirmationOutcome, EmailConfirmationProps };
declare const EmailConfirmation: Component<EmailConfirmationProps, {}, 'token'>;
type EmailConfirmation = ReturnType<typeof EmailConfirmation>;
export default EmailConfirmation;
