import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const notices = 'THIRD-PARTY-NOTICES.md';

export default defineConfig({
  plugins: [react(), {
    // 补齐 npm 包缺失的许可正文和已经内联到地图依赖中的代码许可。
    name: 'map-licenses',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const file = bundle[notices];
        if (file?.type !== 'asset' || typeof file.source !== 'string') this.error('未生成第三方许可清单');
        const extra = readFileSync(new URL('./licenses/map-libraries.md', import.meta.url), 'utf8');
        for (const entry of extra.split(/(?=^## )/m)) {
          const title = entry.split(/\r?\n/, 1)[0];
          file.source = file.source.includes(title)
            ? file.source.replace(title, () => entry.trimEnd())
            : file.source + '\n' + entry;
        }
      },
    },
  }],
  base: './',
  clearScreen: false,
  server: { host: '127.0.0.1', port: 1420, strictPort: true, watch: { ignored: ['**/.local/**', '**/artifacts/**', '**/test-results/**'] } },
  build: {
    license: { fileName: notices },
    target: ['es2022', 'chrome105', 'safari15'],
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [
          { name: 'leaflet', test: /[\\/]node_modules[\\/](?:protomaps-)?leaflet[\\/]/ },
          { name: 'reminders', test: /[\\/]src[\\/]components[\\/](?:BookingEditor|BookingDifference|(?:Home)?BookingReminders|PreparationList)\.tsx$/ },
          { name: 'replay', test: /[\\/]src[\\/]replay\.ts$/ },
          { name: 'rail', test: /[\\/]src[\\/](?:rail\.ts|components[\\/]RailEditor\.tsx)$/ },
        ] },
      },
    },
  },
});
