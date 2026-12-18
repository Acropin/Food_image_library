import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), ...tailwindcss()],
  // Preserve the PWA manifest and favicon while writing the app bundle to public/.
  publicDir: false,
  build: {
    outDir: path.resolve(projectRoot, 'public'),
    emptyOutDir: false,
  },
  resolve: {
    alias: {
      '@': projectRoot,
    },
  },
});
