import type { Component } from 'svelte';
import type { NoticeProps } from './props.js';

export type { NoticeProps };
export type { NoticeKind } from './props.js';
declare const Notice: Component<NoticeProps>;
type Notice = ReturnType<typeof Notice>;
export default Notice;
