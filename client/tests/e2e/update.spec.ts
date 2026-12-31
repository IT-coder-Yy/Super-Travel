import type { Page } from '@playwright/test';
import { test, expect, type LocalApp } from '../fixtures/local-app';

type OnUpdate = (command: string, attempt?: string, version?: string, prepared?: boolean) => unknown;
async function openSettings(page: Page, { connection }: LocalApp, onUpdate: OnUpdate) {
  await page.exposeFunction('invokeUpdate', onUpdate);
  await page.addInitScript(connection => {
    const desktop = window as typeof window & { invokeUpdate: OnUpdate };
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' } },
        transformCallback: (fn: unknown) => fn,
        async invoke(command: string, args?: { event?: string; handler?: unknown; attempt?: string; version?: string; prepared?: boolean }) {
          if (command === 'backend_connection') return connection;
          if (command === 'app_version') return '0.1.0';
          if (command === 'get_model_settings') return { baseUrl: '', model: '', storageAvailable: true, hasKey: false };
          if (command === 'plugin:event|listen' && args?.event === 'supertravel-update') {
            Object.assign(window, { reportUpdate: args.handler });
            return desktop.invokeUpdate('listen');
          }
          if (command.endsWith('_update')) {
            const result = desktop.invokeUpdate(command, args?.attempt, args?.version, args?.prepared);
            if (command === 'cancel_update') Object.assign(window, { cancelResult: result });
            return result;
          }
        },
      },
    });
  }, connection);
  await page.goto('/');
  await page.getByRole('button', { name: '设置与更新', exact: true }).click();
  return page.getByRole('dialog', { name: '设置与更新' });
}

test('启动断网保持静默，手动检查失败在设置窗口内可见，恢复网络后可重试', async ({ page, localApp }) => {
  let offline = true;
  const dialog = await openSettings(page, localApp, () => {
    if (offline) throw '暂时无法检查新版本：https://example.invalid/private';
    return { configured: true };
  });
  const check = dialog.getByRole('button', { name: '检查更新' });
  const error = dialog.getByRole('alert');
  await expect(page.locator('.toast--error')).toHaveCount(0);
  await expect(error).toHaveCount(0);
  await check.evaluate(button => button.scrollIntoView({ block: 'end' }));
  await check.click();
  await expect(error).toContainText('请检查网络连接后重试');
  await expect(error).toBeInViewport({ ratio: 1 });
  await expect(error).not.toContainText('example.invalid');
  await expect(page.locator('.toast--error')).toHaveCount(0);

  offline = false;
  await check.click();
  await expect(dialog.getByText('当前已是最新版本。')).toBeInViewport({ ratio: 1 });
  await expect(error).toHaveCount(0);
  await dialog.getByRole('button', { name: '关闭窗口' }).click();
  await expect(page.locator('.toast--error')).toHaveCount(0);
});

test('启动检查未返回时手动检查复用请求，关闭再打开设置不残留错误', async ({ page, localApp }) => {
  let checks = 0;
  const pending = Promise.withResolvers<void>();
  const dialog = await openSettings(page, localApp, async () => {
    checks++;
    await pending.promise;
    throw '暂时无法检查新版本：超时';
  });
  await dialog.getByRole('button', { name: '检查更新' }).click();
  await expect(dialog.getByRole('button', { name: '正在检查' })).toBeDisabled();
  pending.resolve();
  await expect(dialog.getByRole('alert')).toContainText('暂时无法检查更新');
  expect(checks).toBe(1);
  await dialog.getByRole('button', { name: '关闭窗口' }).click();
  await page.getByRole('button', { name: '设置与更新', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
});

for (const reopenFirst of [false, true]) test(`关闭设置后，${reopenFirst ? '重开再失败' : '失败再重开'}都不显示旧检查错误`, async ({ page, localApp }) => {
  const pending = Promise.withResolvers<void>();
  const dialog = await openSettings(page, localApp, async () => {
    await pending.promise;
    throw '暂时无法检查新版本：超时';
  });
  await dialog.getByRole('button', { name: '检查更新' }).click();
  await dialog.getByRole('button', { name: '关闭窗口' }).click();
  await expect(dialog).toHaveCount(0);
  if (!reopenFirst) pending.resolve();
  await page.getByRole('button', { name: '设置与更新', exact: true }).click();
  if (reopenFirst) {
    await expect(dialog.getByRole('button', { name: '正在检查' })).toBeDisabled();
    pending.resolve();
  }
  await expect(dialog.getByRole('button', { name: '检查更新' })).toBeEnabled();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('.toast--error')).toHaveCount(0);
  await dialog.getByRole('button', { name: '检查更新' }).click();
  await expect(dialog.getByRole('alert')).toContainText('请检查网络连接后重试');
});

test('保存后复核其他会话，后台生成或无法确认都只能暂存，安装前再次复核', async ({ page, localApp }) => {
  const calls: string[] = [];
  const dialog = await openSettings(page, localApp, command => {
    calls.push(command);
    if (command === 'check_update') return { configured: true, version: '0.2.0' };
    if (command === 'prepare_update') return { configured: true, version: '0.2.0', prepared: true };
    if (command === 'install_update') throw 'UPDATE_AGENT_ACTIVE';
  });
  const readiness = '**/api/updates/readiness';
  await page.route(readiness, route => route.fulfill({ json: { ready: false } }));
  await dialog.getByRole('button', { name: '保存并更新' }).click();
  await expect(dialog.getByRole('alert')).toContainText('还有会话正在生成行程');
  await dialog.getByRole('button', { name: '仅下载，稍后重启' }).click();
  await expect(dialog.getByText('已暂存更新 v0.2.0')).toBeVisible();
  const install = dialog.getByRole('button', { name: '保存并重启更新' });
  await page.route(readiness, route => route.fulfill({ status: 404 }));
  await install.click();
  await expect(dialog.getByRole('alert')).toContainText('无法确认本地任务状态');
  await page.route(readiness, route => route.fulfill({ json: { ready: 'true' } }));
  await install.click();
  await expect(install).toBeEnabled();
  await expect(dialog.getByRole('alert')).toContainText('无法确认本地任务状态');
  expect(calls).not.toContain('install_update');
  await page.unroute(readiness);
  await install.click();
  await expect(dialog.getByRole('alert')).toContainText('还有会话正在生成行程');
  expect(calls.filter(command => command === 'install_update')).toHaveLength(1);
  await expect(dialog.getByText('已暂存更新 v0.2.0')).toBeVisible();
});

test('保存行程失败时在更新区域说明原因，不启动下载', async ({ page, localApp }) => {
  const commands: string[] = [];
  const dialog = await openSettings(page, localApp, command => {
    commands.push(command);
    return { configured: true, version: '0.2.0' };
  });
  await page.route(/\/api\/conversations(?:\/[^/]+)?$/, route =>
    ['POST', 'PUT'].includes(route.request().method()) ? route.fulfill({ status: 409 }) : route.fallback());
  const install = dialog.getByRole('button', { name: '保存并更新' });
  await install.click();
  await expect(dialog.getByRole('alert')).toContainText('当前内容未能保存');
  await expect(install).toBeEnabled();
  expect(commands).not.toContain('install_update');
});

for (const stage of ['保存', '注册下载监听', '注册下载监听（失败）']) test(`${stage}期间取消，完成保存后不启动安装且允许重试`, async ({ page, localApp }) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const commands: string[] = [];
  const dialog = await openSettings(page, localApp, async command => {
    commands.push(command);
    if (command === 'check_update') return { configured: true, version: '0.2.0' };
    if (command === 'listen' && stage !== '保存' && commands.filter(c => c === 'listen').length === 1) {
      started.resolve();
      await release.promise;
      if (stage === '注册下载监听（失败）') throw '模拟监听注册失败';
    }
    if (command === 'install_update') throw '模拟下载失败';
  });
  if (stage === '保存') await page.route(/\/api\/conversations(?:\/[^/]+)?$/, async route => {
    if (['POST', 'PUT'].includes(route.request().method())) {
      started.resolve();
      await release.promise;
    }
    await route.fallback();
  });
  const install = dialog.getByRole('button', { name: '保存并更新' });
  await install.click();
  await started.promise;
  const cancel = dialog.getByRole('button', { name: '取消下载' });
  try {
    await cancel.click();
    await expect(cancel).toBeDisabled();
    await expect(dialog.getByText(/已取消更新/)).toBeVisible();
  } finally { release.resolve(); }
  await expect(install).toBeEnabled();
  expect(commands).not.toContain('install_update');
  expect(commands).not.toContain('cancel_update');
  await expect(dialog.getByText('下载已取消。')).toBeVisible();
  await install.click();
  await expect(dialog.getByRole('alert')).toContainText('下载或校验失败');
  expect(commands.filter(c => c === 'install_update')).toHaveLength(1);
});

test('下载失败可在设置窗口内重试，取消后仍保留可用版本', async ({ page, localApp }) => {
  const download = Promise.withResolvers<void>();
  const attempts: (string | undefined)[] = [];
  let cancelled: string | undefined;
  const dialog = await openSettings(page, localApp, (command, attempt) => {
    if (command === 'check_update') return { configured: true, version: '0.2.0' };
    if (command === 'install_update') {
      attempts.push(attempt);
      if (attempts.length === 1) throw '镜像与官方源均未取得可信更新包，当前版本保持不变：下载超时';
      return download.promise;
    }
    if (command === 'cancel_update') {
      cancelled = attempt;
      download.reject('UPDATE_CANCELLED');
    }
  });
  const install = dialog.getByRole('button', { name: '保存并更新' });
  await install.click();
  await expect(dialog.getByRole('alert')).toContainText('下载或校验失败');
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await install.click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => attempts.length).toBe(2);
  await dialog.getByRole('button', { name: '取消下载' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: '下载已取消' })).toBeInViewport({ ratio: 1 });
  expect(cancelled).toBeTruthy();
  expect(cancelled).toBe(attempts[1]);
  expect(cancelled).not.toBe(attempts[0]);
  await expect(dialog.getByText('发现新版本 v0.2.0')).toBeVisible();
  await expect(install).toBeEnabled();
  await expect(page.locator('.toast--error')).toHaveCount(0);
});

for (const retry of [false, true]) test(`旧取消失败不覆盖${retry ? '重试中的下载' : '下载失败的原因'}`, async ({ page, localApp }) => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  let downloads = 0;
  const dialog = await openSettings(page, localApp, command => {
    if (command === 'check_update') return { configured: true, version: '0.2.0' };
    if (command === 'install_update') return ++downloads === 1 ? first.promise : second.promise;
    if (command === 'cancel_update') return downloads === 1 ? late.promise : Promise.reject('UPDATE_NOT_CANCELLABLE');
  });
  const start = dialog.getByRole('button', { name: '保存并更新' });
  const cancel = dialog.getByRole('button', { name: '取消下载' });
  const alert = dialog.getByRole('alert');
  await start.click();
  await expect.poll(() => downloads).toBe(1);
  await cancel.click();
  await page.waitForFunction(() => 'cancelResult' in window);
  first.reject('下载失败');
  await expect(alert).toContainText('下载或校验失败');
  if (retry) {
    await start.click();
    await expect.poll(() => downloads).toBe(2);
  }
  late.reject('UPDATE_NOT_CANCELLABLE');
  await page.evaluate(async () => {
    await (window as typeof window & { cancelResult: Promise<void> }).cancelResult.catch(() => {});
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  if (retry) {
    await expect(alert).toHaveCount(0);
    await cancel.click();
    await expect(alert).toContainText('未能取消下载');
    second.reject('UPDATE_CANCELLED');
    await expect(start).toBeEnabled();
  } else await expect(alert).toContainText('下载或校验失败');
});

test('分别提示更新配置、启动和安装失败', async ({ page, localApp }) => {
  let invalid = true;
  let listenFails = true;
  const dialog = await openSettings(page, localApp, command => {
    if (command === 'check_update') {
      if (invalid) throw 'UPDATE_CONFIG_INVALID';
      return { configured: true, version: '0.2.0' };
    }
    if (command === 'listen' && listenFails) throw '模拟监听注册失败';
    if (command === 'install_update') throw 'UPDATE_INSTALL_FAILED';
  });
  const check = dialog.getByRole('button', { name: '检查更新' });
  await check.click();
  await expect(dialog.getByRole('alert')).toContainText('更新配置无效');
  invalid = false;
  await check.click();
  const install = dialog.getByRole('button', { name: '保存并更新' });
  await install.click();
  await expect(dialog.getByRole('alert')).toContainText('未能启动更新');
  listenFails = false;
  await install.click();
  await expect(dialog.getByRole('alert')).toContainText('更新安装失败');
});
