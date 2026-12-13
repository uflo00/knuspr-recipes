import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        changeOrigin: false,
      },
      '/mcp': {
        target: 'http://localhost:8080',
        changeOrigin: false,
      },
      '/oauth': {
        target: 'http://localhost:8080',
        changeOrigin: false,
      },
      '/p': {
        target: 'http://localhost:8080',
        changeOrigin: false,
      },
      '/.well-known': {
        target: 'http://localhost:8080',
        changeOrigin: false,
      },
      '/manifest.json': {
        target: 'http://localhost:8080',
        changeOrigin: false,
      },
      '/healthz': {
        target: 'http://localhost:8080',
        changeOrigin: false,
      },
    },
  },
});
