import type { Component } from 'svelte';
import type { CommandPaletteProps } from './props.js';

export type { CommandPaletteProps, PaletteCommand, PaletteItem, PaletteSource, PaletteSearchAnswer, PaletteUsageList } from './props.js';
declare const CommandPalette: Component<CommandPaletteProps>;
type CommandPalette = ReturnType<typeof CommandPalette>;
export default CommandPalette;
