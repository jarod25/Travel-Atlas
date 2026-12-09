import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  server: {
    proxy: mode === 'demo' ? {} : { '/api': 'http://127.0.0.1:3001' },
  },
  build: {
    outDir: mode === 'demo' ? 'dist-demo' : 'dist',
  },
}));
