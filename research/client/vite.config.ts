import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Vite is started with `vite client`, so `__dirname` here is the client folder.
export default defineConfig({
  plugins: [react()],
  server: {
    // IPv4 on purpose: Node resolves "localhost" to ::1 first, and Vite would then listen on IPv6 only, which
    // this machine refuses to connect to. Browsers fall back to 127.0.0.1 for http://localhost:5173.
    host: '127.0.0.1',
    port: 5173,
    fs: { allow: [path.resolve(__dirname, '..')] },
    proxy: {
      // Same RESEARCH_PORT variable and default as server/src/config.ts (which listens on IPv4).
      '/api': { target: `http://127.0.0.1:${process.env.RESEARCH_PORT ?? 3320}`, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
