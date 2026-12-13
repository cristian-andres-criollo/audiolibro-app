import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    // El WebView de Android se actualiza desde Play Store; Chrome 100+ es razonable.
    target: ['es2022', 'chrome100'],
    chunkSizeWarningLimit: 2500,
  },
});
