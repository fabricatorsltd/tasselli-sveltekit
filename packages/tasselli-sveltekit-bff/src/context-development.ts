// The context store of a development server: the export condition `development`, which Vite sets for `vite dev`, leads
// here. Every other condition gets context-development-refused.ts. The subpath of the core has no condition: Vite loads the
// core with the conditions of Node, where `development` is not one, and would get the store that is refused.
export { developmentContextStore } from '@tasselli/bff/context/development/store';
