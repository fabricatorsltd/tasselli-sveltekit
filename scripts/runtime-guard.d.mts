import type { Plugin } from 'vite';

export function kitRuntimeGuard(): Plugin;
export function nodeOnlyFiles(): Set<string>;
export function isNodeBuiltin(id: string): boolean;
