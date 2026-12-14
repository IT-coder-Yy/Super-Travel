import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
  clearScreen: false,
  server: { host: '127.0.0.1', port: 1420, strictPort: true, watch: { ignored: ['**/.local/**', '**/artifacts/**', '**/test-results/**'] } },
  build: {
    license: { fileName: 'THIRD-PARTY-NOTICES.md' },
    target: ['es2022', 'chrome105', 'safari15'],
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [{ name: 'leaflet', test: /[\\/]node_modules[\\/](?:protomaps-)?leaflet[\\/]/ }] },
      },
    },
  },
});
