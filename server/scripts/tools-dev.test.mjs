import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolEnvironment, toolPort, withoutIntercitySecrets } from './tools-dev.mjs';

test('仅自部署工具读取交通凭据，构建和桌面进程保留服务地址但不继承提供方凭据', () => {
  const settings = { JUHE_FLIGHT_API_KEY: 'flight', JISU_BUS_API_KEY: 'coach',
    STA_INTERCITY_URL: 'https://gateway.invalid/timetable', STA_INTERCITY_TOKEN: 'gateway' };
  const base = { PATH: 'runtime', STA_SHARED_TOOLS_URL: 'http://127.0.0.1:8080' };
  const service = toolEnvironment(base, settings);
  for (const [key, value] of Object.entries(settings)) assert.equal(service[key], value);
  assert.deepEqual(withoutIntercitySecrets({ ...base, ...settings, Sta_Intercity_Token: 'other' }), base);
});

test('本机工具服务仅加载指定服务凭据，不继承模型与会话凭据', () => {
  const env = toolEnvironment({ PATH: 'runtime', STA_MODEL_API_KEY: 'model', STA_BACKEND_TOKEN: 'session', BAIDU_MAP_API_KEY: 'previous' }, {
    BAIDU_MAP_API_KEY: 'provider', SAGE_API_KEY: 'private-model', XHS_COOKIE: 'cookie', UNRELATED: 'private',
  });
  assert.equal(env.PATH, 'runtime');
  assert.equal(env.BAIDU_MAP_API_KEY, 'provider');
  for (const value of ['model', 'session', 'private-model', 'cookie', 'private']) assert.ok(!Object.values(env).includes(value));
});

test('默认工具端口与用户配置保持一致，拒绝无效端口', () => {
  assert.equal(toolPort(), '8080');
  assert.equal(toolPort('19090'), '19090');
  for (const value of ['0', '65536', '-1', '8080/path', '']) assert.throws(() => toolPort(value));
});
