import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const src = resolve(import.meta.dirname, 'src');

/** Copies src/manifest.json into dist/ unchanged; its paths mirror the output layout. */
function manifest(): Plugin {
  const file = resolve(src, 'manifest.json');
  return {
    name: 'copy-manifest',
    buildStart() {
      this.addWatchFile(file);
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: readFileSync(file, 'utf8') });
    },
  };
}

export default defineConfig(({ mode }) => ({
  root: src,
  base: './',
  publicDir: resolve(import.meta.dirname, 'public'),
  plugins: [react(), manifest()],
  build: {
    outDir: resolve(import.meta.dirname, 'dist'),
    emptyOutDir: true,
    target: 'chrome116',
    sourcemap: mode === 'development',
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        background: resolve(src, 'background/background.ts'),
        offscreen: resolve(src, 'offscreen/offscreen.html'),
        popup: resolve(src, 'popup/popup.html'),
        devices: resolve(src, 'devices/devices.html'),
      },
      output: {
        // The service worker needs a stable path because the manifest names it.
        entryFileNames: (c) => (c.name === 'background' ? 'background/background.js' : 'assets/[name]-[hash].js'),
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
}));
