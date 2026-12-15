import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev: the UI runs here and talks to server.js (node server.js, port 3000).
export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    port: 5190,
    proxy: { '/api': 'http://localhost:3000', '/media': 'http://localhost:3000' },
  },
});
