import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/**
 * Static hosting under a sub-path (e.g. GitHub Pages at /santa-sleigh/) needs
 * Vite's `base`; set BASE_PATH at build time. All runtime asset URLs use
 * import.meta.env.BASE_URL, so nothing else changes.
 */
export default defineConfig({
  base: process.env.BASE_PATH ?? '/',
  server: {
    host: '127.0.0.1',
    port: 5188,
    strictPort: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 4188,
    strictPort: true,
  },
  build: {
    sourcemap: true,
    // Two pages: the game, and the community city gallery ("Santa's Other Stops").
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        gallery: fileURLToPath(new URL('./gallery.html', import.meta.url)),
      },
    },
    chunkSizeWarningLimit: 900,
  },
});
