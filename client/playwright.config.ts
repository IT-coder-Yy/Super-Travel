import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:1420',
    channel: process.env.CI ? undefined : 'msedge',
    viewport: { width: 1440, height: 960 },
    permissions: [], // 普通回归禁用设备权限，定位用例单独授权并提供测试坐标。
    trace: 'retain-on-failure',
  },
});
