import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

function emitStableServiceWorker(): Plugin {
  return {
    name: 'emit-stable-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const cacheUrls = [
        './',
        ...Object.values(bundle)
          .filter((entry) => !entry.fileName.endsWith('.map'))
          .map((entry) => `./${entry.fileName}`)
      ];
      const serviceWorker = readFileSync(resolve(import.meta.dirname, 'service-worker.js'), 'utf8')
        .replace(
          /const CACHE_URLS = \[[\s\S]*?\];/,
          `const CACHE_URLS = ${JSON.stringify(cacheUrls, null, 2)};`
        );
      this.emitFile({
        type: 'asset',
        fileName: 'service-worker.js',
        source: serviceWorker
      });
    }
  };
}

export default defineConfig({
  base: './',
  plugins: [emitStableServiceWorker()],
  build: {
    target: 'es2022',
    sourcemap: true,
    emptyOutDir: true
  },
  server: {
    host: '127.0.0.1',
    port: 4173
  },
  preview: {
    host: '127.0.0.1',
    port: 4173
  },
  test: {
    include: ['tests/**/*.test.ts']
  }
});
