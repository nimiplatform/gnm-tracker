import { defineConfig } from 'vite';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

export default defineConfig({
  root: 'managed',
  base: './',
  plugins: [nimiAppVitePlugin({ root: import.meta.dirname })],
  build: {
    target: 'es2022',
    outDir: '../dist/renderer',
    emptyOutDir: true,
  },
});
