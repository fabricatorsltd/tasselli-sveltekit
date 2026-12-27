import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

// A plain Vite and Svelte page that mounts the UI package from its built dist, the artifact a product installs.
export default defineConfig({
  plugins: [svelte()],
  build: { target: 'es2022', rollupOptions: { input: { main: 'index.html', ceremonies: 'ceremonies.html', palette: 'palette.html', approval: 'approval.html', sessionEnd: 'session-end.html', workflows: 'workflows.html' } } },
});
