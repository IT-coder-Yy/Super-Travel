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

async function progress(page: Page, attempt: string, source: 'mirror' | 'backup' | 'fallback', percent: number) {
  await page.evaluate(payload => {
    const desktop = window as typeof window & { reportUpdate: (event: { payload: unknown }) => void };
    desktop.reportUpdate({ payload });
  }, { attempt, phase: 'downloading', source, percent });
}

const staged = { configured: true, version: '1.10.0', prepared: true };
const withBackup = { configured: true, version: staged.version, mirror: true, backupMirror: true };

test('备用镜像下载成功后按实际来源提示，不误报为官方源', async ({ page, localApp }) => {
  const done = Promise.withResolvers<void>();
  let attempt = '';
  const dialog = await openSettings(page, localApp, async (command, id) => {
    if (command === 'check_update') return withBackup;
    if (command === 'prepare_update') {
      attempt = id!;
      await done.promise;
      return staged;
    }
  });
  await expect(dialog.getByText(/依次尝试备用镜像和官方源/)).toBeVisible();
  await dialog.getByRole('button', { name: '仅下载，稍后重启' }).click();
  try {
    await expect.poll(() => attempt).toBeTruthy();
    await progress(page, attempt, 'mirror', 30);
    await progress(page, attempt, 'backup', 4);
    await expect(dialog.getByText(/已切换到备用镜像/)).toBeInViewport();
    await expect(dialog.getByRole('button', { name: '下载中 4%' })).toBeVisible();
  } finally { done.resolve(); }
  await expect(dialog.getByRole('status').filter({ hasText: '已从备用镜像下载完成并通过校验' })).toBeVisible();
  await expect(dialog.getByText(/已切换到官方源/)).toHaveCount(0);
});

test('显示镜像和回源，暂存不重启，下次启动确认并且保存成功才安装', async ({ page, localApp }) => {
  const done = Promise.withResolvers<void>();
  let attempt = '';
  let saved = false;
  let installation: [string | undefined, boolean | undefined] | undefined;
  const dialog = await openSettings(page, localApp, async (command, id, version, prepared) => {
    if (command === 'check_update') return saved ? staged : withBackup;
    if (command === 'prepare_update') {
      attempt = id!;
      await done.promise;
      saved = true;
      return staged;
    }
    if (command === 'install_update') {
      installation = [version, prepared];
      throw 'UPDATE_CACHE_INVALID';
    }
  });
  await expect(dialog.getByText(/优先从镜像下载/)).toBeVisible();
  const start = dialog.getByRole('button', { name: '仅下载，稍后重启' });
  await start.click();
  try {
    await expect.poll(() => attempt).toBeTruthy();
    await progress(page, attempt, 'mirror', 20);
    await expect(dialog.getByText('正在从镜像下载')).toBeInViewport();
    await progress(page, 'old', 'fallback', 99);
    await expect(dialog.getByRole('button', { name: '下载中 20%' })).toBeVisible();
    await progress(page, attempt, 'backup', 15);
    await expect(dialog.getByText(/已切换到备用镜像/)).toBeInViewport();
    await progress(page, attempt, 'fallback', 8);
    await expect(dialog.getByText(/已切换到官方源/)).toBeInViewport();
    await expect(dialog.getByRole('button', { name: '下载中 8%' })).toBeVisible();
  } finally { done.resolve(); }
  const restart = dialog.getByRole('button', { name: '保存并重启更新' });
  await expect(restart).toBeEnabled();
  await expect(dialog.getByRole('status').filter({ hasText: '已切换到官方源，下载完成并通过校验' })).toBeVisible();
  expect(installation).toBeUndefined();
  await dialog.getByRole('button', { name: '关闭窗口' }).click();
  await page.reload();
  await page.getByRole('button', { name: '设置与更新', exact: true }).click();
  await expect(dialog.getByText('已暂存更新 v1.10.0')).toBeVisible();
  await expect(dialog.getByText(/尚未确认是否为最新版本/)).toBeVisible();
  const writes = /\/api\/conversations(?:\/[^/]+)?$/;
  await page.route(writes, route =>
    ['POST', 'PUT'].includes(route.request().method()) ? route.fulfill({ status: 503 }) : route.fallback());
  await restart.click();
  await expect(dialog.getByRole('alert')).toContainText('当前内容未能保存');
  expect(installation).toBeUndefined();
  await page.unroute(writes);
  await restart.click();
  await expect(dialog.getByRole('alert')).toContainText('暂存的更新包已丢失、损坏或发生变化');
  expect(installation).toEqual(['1.10.0', true]);
  await expect(restart).toHaveCount(0);
  await expect(dialog.getByText('已暂存更新 v1.10.0')).toHaveCount(0);
  await dialog.getByRole('button', { name: '移除暂存包' }).click();
  await expect(dialog.getByRole('button', { name: '检查更新' })).toBeEnabled();
  await expect(restart).toHaveCount(0);
});

test('离线导入允许取消，拒绝错误包和缺签名，成功只暂存，未保存设置阻止重启', async ({ page, localApp }) => {
  let count = 0;
  const commands: string[] = [];
  const dialog = await openSettings(page, localApp, command => {
    commands.push(command);
    if (command === 'check_update') throw 'offline';
    if (command === 'import_update') {
      count++;
      if (count === 1) return null;
      if (count === 2) throw 'UPDATE_WRONG_PACKAGE';
      if (count === 3) throw 'UPDATE_SIGNATURE_MISSING';
      if (count === 4) throw 'UPDATE_CACHE_WRITE';
      return staged;
    }
  });
  const select = dialog.getByRole('button', { name: '导入签名包' });
  await select.click();
  await expect(select).toBeEnabled();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  for (const message of ['当前应用、系统或处理器不匹配', '.sig 签名文件', '磁盘空间']) {
    await select.click();
    await expect(dialog.getByRole('alert')).toContainText(message);
  }
  await select.click();
  const restart = dialog.getByRole('button', { name: '保存并重启更新' });
  await expect(restart).toBeEnabled();
  await expect(dialog.getByText(/当前已是最新版本/)).toHaveCount(0);
  const model = dialog.getByLabel('模型名称', { exact: true });
  await model.fill('pending');
  await expect(restart).toBeDisabled();
  await model.fill('');
  await expect(restart).toBeEnabled();
  const tools = dialog.getByLabel('工具服务地址', { exact: true });
  const previous = await tools.inputValue();
  await tools.fill('https://example.invalid/tools');
  await expect(restart).toBeDisabled();
  await tools.fill(previous);
  await expect(restart).toBeEnabled();
  await dialog.getByRole('button', { name: '关闭窗口' }).click();
  await page.getByLabel('旅行对话输入').fill('尚未发送的输入');
  await page.getByRole('button', { name: '设置与更新', exact: true }).click();
  await expect(restart).toBeDisabled();
  await expect(dialog.getByText(/未发送的消息/)).toBeVisible();
  expect(commands).toEqual(['check_update', ...Array(5).fill('import_update')]);
});

test('启动时发现暂存包损坏，窄屏提示重新获取，不误报最新版本', async ({ page, localApp }) => {
  let checks = 0;
  const dialog = await openSettings(page, localApp, command => {
    if (command === 'check_update') return ++checks === 1
      ? { configured: true, invalid: true }
      : { configured: true, version: staged.version, mirror: true };
  });
  const error = dialog.getByText(/暂存包未通过复核/);
  await expect(error).toBeVisible();
  await expect(dialog.getByText(/当前已是最新版本/)).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '保存并重启更新' })).toHaveCount(0);
  await dialog.getByRole('button', { name: '检查更新' }).click();
  const prepare = dialog.getByRole('button', { name: '仅下载，稍后重启' });
  await expect(prepare).toBeEnabled();
  await expect(error).toHaveCount(0);
  for (const width of [360, 390, 430]) {
    await page.setViewportSize({ width, height: 800 });
    await prepare.scrollIntoViewIfNeeded();
    await expect(prepare).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  }
});

test('仅下载允许取消或重试，磁盘写入失败不能显示已暂存', async ({ page, localApp }) => {
  const cancel = Promise.withResolvers<void>();
  let active: string | undefined;
  let calls = 0;
  const dialog = await openSettings(page, localApp, async (command, attempt) => {
    if (command === 'check_update') return { configured: true, version: staged.version };
    if (command === 'prepare_update') {
      active = attempt;
      calls++;
      if (calls === 1) await cancel.promise;
      if (calls === 2) throw 'UPDATE_CACHE_WRITE';
      return staged;
    }
    if (command === 'cancel_update' && active && active === attempt) cancel.reject('UPDATE_CANCELLED');
    if (command === 'install_update') throw 'Unexpected installation';
  });
  const start = dialog.getByRole('button', { name: '仅下载，稍后重启' });
  await start.click();
  await expect.poll(() => active).toBeTruthy();
  await dialog.getByRole('button', { name: '取消下载' }).click();
  await expect(dialog.getByText('下载已取消。')).toBeVisible();
  await start.click();
  await expect(dialog.getByRole('alert')).toContainText('磁盘空间');
  await expect(dialog.getByText('已暂存更新 v1.10.0')).toHaveCount(0);
  await start.click();
  await expect(dialog.getByText('已暂存更新 v1.10.0')).toBeVisible();
});
