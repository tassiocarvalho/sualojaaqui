import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// Versão única do sistema (scripts/check-versions.mjs garante que todos os package.json são iguais).
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
  plugins: [
    react(),
    tailwindcss(),
    // PWA: o sistema pode ser "instalado" no PC/celular e continua abrindo sem internet.
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        // Nome padrão (white-label). O nome e a cor de cada loja são aplicados em tempo de execução.
        name: 'SuaLojaAqui — Vendas e estoque',
        short_name: 'SuaLojaAqui',
        description: 'Frente de caixa (PDV não fiscal) e gestão de estoque',
        lang: 'pt-BR',
        start_url: '/',
        display: 'standalone',
        background_color: '#f6f7f9',
        theme_color: '#0f766e',
        icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
      },
      workbox: {
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /\.pdf$/], // o manual em PDF abre direto, não pela tela do sistema
        runtimeCaching: [
          {
            // Só as consultas necessárias para reabrir o PDV offline.
            urlPattern: ({ url, request }) =>
              request.method === 'GET' &&
              ['/api/auth/me', '/api/cash/current', '/api/payment-methods', '/api/settings', '/api/settings/branding'].includes(url.pathname),
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api',
              networkTimeoutSeconds: 6,
              expiration: { maxEntries: 300, maxAgeSeconds: 3 * 24 * 60 * 60 },
            },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: {
    // As telas secundárias já são carregadas sob demanda; o pacote principal (~180 KB gzip) é esperado.
    chunkSizeWarningLimit: 700,
  },
  server: {
    port: 5173,
    host: true,
    // Em desenvolvimento o Vite repassa /api para o back-end: front e API ficam na mesma origem.
    proxy: { '/api': { target: 'http://127.0.0.1:3000', changeOrigin: false } },
  },
  preview: {
    port: 4173,
    proxy: { '/api': { target: 'http://127.0.0.1:3000', changeOrigin: false } },
  },
});
