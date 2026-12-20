import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Workspace packages ship TypeScript source, so they must be bundled, not externalized.
const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
const workspace = Object.keys(pkg.dependencies).filter((d) => d.startsWith('@kaizen/'));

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
      alias: { '@renderer': resolve(here, 'src/renderer/src') },
    },
    plugins: [react(), tailwindcss()],
  },
});
