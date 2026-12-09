import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('./public-view', import.meta.url)),
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL('./dist-public', import.meta.url)),
    emptyOutDir: true,
  },
});
