import type { Component } from 'svelte';
import type { SeoProps } from './head.js';

/** Renders the head tags of a public page; see `headTags`. */
declare const Seo: Component<SeoProps>;
type Seo = ReturnType<typeof Seo>;
export default Seo;
