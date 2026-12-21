import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // Pas de changeOrigin : l'en-tête Origin doit rester http://localhost:5173 (contrôle anti-CSRF de l'API)
      '/api': { target: 'http://localhost:3000' },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
