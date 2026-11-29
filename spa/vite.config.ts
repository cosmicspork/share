import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  plugins: [svelte()],
  // Relative URLs throughout: the admin host serves the page at `/`, and a
  // Tracon node serves it under `/t/<token>/`.
  base: './',
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    // The client and the validators are the Worker's and the CLI's own files.
    fs: { allow: ['..'] },
    // `just dev` runs the Worker, with Access stood in for, on 8787.
    proxy: { '/api': 'http://127.0.0.1:8787' }
  }
});
