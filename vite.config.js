import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
// Sibling libraries are linked with `file:`; Vite follows the symlink to the real path.
const jsLibs = path.resolve(here, '..');

export default defineConfig({
  plugins: [
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.js',
      registerType: 'prompt',
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2,ttf}'],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
      },
      includeAssets: [
        'icons/icon.svg',
        'apple-touch-icon-180x180.png',
        'pwa-192x192.png',
        'pwa-512x512.png',
        'maskable-icon-512x512.png',
      ],
      manifest: {
        id: '/',
        name: 'MGL Notes — ᠲᠡᠮᠳᠡᠭ',
        short_name: 'Notes',
        description: 'ᠮᠣᠩᠭᠣᠯ ᠪᠢᠴᠢᠭ ᠦᠨ ᠲᠡᠮᠳᠡᠭᠯᠡᠯ',
        lang: 'mn-Mong',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'any',
        launch_handler: {
          client_mode: ['focus-existing', 'auto'],
        },
        theme_color: '#edf4fb',
        background_color: '#edf4fb',
        icons: [
          { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          {
            src: '/maskable-icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  server: {
    host: true,
    port: 5180,
    fs: {
      allow: [here, jsLibs],
    },
  },
  preview: {
    host: true,
    port: 5180,
  },
  optimizeDeps: {
    exclude: ['block-editor', 'mgl-common-ui', 'mgl-web-ime'],
  },
  build: {
    target: 'es2020',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('flexsearch')) return 'vendor-search';
          if (id.includes('mgl-web-ime')) return 'vendor-ime';
          if (id.includes('block-editor') || id.includes('mgl-common-ui')) return 'vendor-ui';
        },
      },
    },
  },
});
