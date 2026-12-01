import type { Component } from 'svelte';
import type { EmailCodeConfirmation, EmailCodeFormPage, EmailCodeFormResult, EmailConfirmationCodeContext, EmailConfirmationCodeOutcome, EmailConfirmationCodeProps } from './props.js';

export type { EmailCodeConfirmation, EmailCodeFormPage, EmailCodeFormResult, EmailConfirmationCodeContext, EmailConfirmationCodeOutcome, EmailConfirmationCodeProps };
declare const EmailConfirmationCode: Component<EmailConfirmationCodeProps, {}, ''>;
type EmailConfirmationCode = ReturnType<typeof EmailConfirmationCode>;
export default EmailConfirmationCode;
