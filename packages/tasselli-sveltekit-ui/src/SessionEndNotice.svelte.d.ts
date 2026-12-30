import type { Component } from 'svelte';
import type { SessionEndNoticeProps } from './props.js';

export type { SessionEndNoticeProps };
export type { SessionEndClient, SessionEndReason } from '@tasselli/ui-core/session-end';
declare const SessionEndNotice: Component<SessionEndNoticeProps>;
type SessionEndNotice = ReturnType<typeof SessionEndNotice>;
export default SessionEndNotice;
