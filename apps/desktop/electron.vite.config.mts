import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Workspace packages ship TypeScript source, so they must be bundled, not externalized.
const workspace = ['@kaizen/core', '@kaizen/module-sdk', '@kaizen/today'];

export default defineConfig({
  main: {
    build: {
      externalizeDeps: { exclude: workspace },
      rollupOptions: { external: ['node:sqlite'] },
    },
  },
  preload: {
    build: {
      externalizeDeps: { exclude: workspace },
    },
  },
  renderer: {
    resolve: {
      alias: { '@renderer': resolve(dirname(fileURLToPath(import.meta.url)), 'src/renderer/src') },
    },
    plugins: [react(), tailwindcss()],
  },
});
