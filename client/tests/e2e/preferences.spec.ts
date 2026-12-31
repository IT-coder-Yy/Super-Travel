import { readFile, writeFile, readdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Locator, Page, Route } from '@playwright/test';
import { createWorkspace, type Conversation, type TravelPreferences } from '../../src/types';
import { test, expect, mockDesktopClose, mockHomeReminders, type DesktopWindow, type LocalApp } from '../fixtures/local-app';

const defaults: TravelPreferences = { schema: 1, enabled: false, budgetAmountFen: null, budgetTier: null,
  pace: null, dietaryNotes: '', companionMode: null, homeCity: '', interests: [], travelStyles: [],
  preferredTransport: null, lodgingPreference: null, avoidItems: [], accessibilityNeeds: [] };
const chosen: TravelPreferences = { ...defaults, enabled: true, budgetAmountFen: 300000, pace: 'relaxed', dietaryNotes: '清淡，不吃辣', companionMode: 'family' };
const endpoint = '/travel-preferences';
const profileRoute = '**/api' + endpoint;
const profile = 'travel-profile.json';
const legacy = 'travel-preferences.json';
const section = (page: Page) => page.getByRole('region', { name: '常用旅行偏好', exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const budgetField = (page: Page) => section(page).getByLabel('全程预算目标（元）');
const saveResponse = (page: Page) => page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === 'PUT');
const createProfile = (app: LocalApp, preferences = chosen) => app.request(endpoint, 'PUT', { preferences, expected_revision: 'missing' });
const consent = (panel: Locator) => panel.getByRole('checkbox', { name: '本条另带无障碍需求', exact: true });

async function open(page: Page) {
  await button(page, '设置与更新').click();
  await expect(section(page).getByLabel('启用常用旅行偏好')).toBeEnabled();
}
async function save(page: Page) {
  const response = saveResponse(page);
  await button(page, '保存旅行偏好').click();
  expect((await response).ok()).toBe(true);
  await expect(section(page).getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
}
async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeEnabled();
  for (let i = 0; i < 60; i++) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
}
async function activate(page: Page, name: string) {
  await tabTo(page, button(page, name));
  await page.keyboard.press('Enter');
}

async function disconnectSave(page: Page, beforeDisconnect?: (route: Route) => Promise<void>) {
  const calls: string[] = [];
  await page.route(profileRoute, async route => {
    const method = route.request().method();
    calls.push(method);
    if (method !== 'PUT') return route.continue();
    await beforeDisconnect?.(route);
    await route.abort('failed');
  });
  return calls;
}

// 同个测试进程共用夹具临时目录，后续用例也应从没有画像文件的状态开始。
async function resetProfile(app: LocalApp) {
  await app.reset();
  for (const file of [profile, profile + '.previous', legacy, legacy + '.previous']) {
    await rm(resolve(app.dataDir, file), { force: true });
  }
}

test.use({ reducedMotion: 'reduce' });
test.beforeEach(async ({ page, localApp }) => {
  await resetProfile(localApp);
  await page.goto('/');
  await expect(page.getByRole('button', { name: '保存行程', exact: true })).toBeEnabled();
});
test.afterEach(async ({ localApp }) => {
  await resetProfile(localApp);
});

test('新画像从空白开始，未保存时可继续编辑或放弃，打开和取消不建文件', async ({ page, localApp }) => {
  await open(page);
  const form = section(page);
  await expect(form.getByText('创建旅行画像', { exact: true })).toBeVisible();
  await expect(form).toContainText('未启用');
  await expect(form).toContainText('已填 0/11 项');
  await expect(button(page, '清空旅行偏好')).toBeDisabled();
  await budgetField(page).fill('70.');
  await button(page, '清空旅行偏好').click();
  await button(page, '确认清空偏好').click();
  await expect(form.getByText('创建旅行画像', { exact: true })).toBeVisible();
  expect(await readdir(localApp.dataDir)).not.toContain(profile);
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
  await expect(budgetField(page)).toHaveValue('');
  await expect(form.getByLabel('旅行节奏', { exact: true })).toHaveValue('');
  await expect(form.getByLabel('启用常用旅行偏好')).not.toBeChecked();
  await budgetField(page).fill('3000');
  await expect(form).toContainText('未保存');
  await button(page, '关闭窗口').click();
  await button(page, '继续编辑').press('Enter');
  await expect(budgetField(page)).toHaveValue('3000');
  await page.keyboard.press('Escape');
  await button(page, '放弃修改并关闭').press('Enter');
  await expect(form).toHaveCount(0);
  expect(await localApp.request(endpoint)).toMatchObject({ preferences: defaults, revision: 'missing' });
  expect(await readdir(localApp.dataDir)).not.toContain(profile);
  await open(page);
  await expect(budgetField(page)).toHaveValue('');
  await button(page, '关闭窗口').click();
  await expect(form).toHaveCount(0);
  expect(await readdir(localApp.dataDir)).not.toContain(profile);
});

test('桌面窗口退出时能取消或放弃编辑，保存中不会销毁窗口', async ({ page, localApp }) => {
  await mockDesktopClose(page, localApp.connection);
  await page.reload();
  await open(page);
  const requestClose = () => page.evaluate(() => { void (window as DesktopWindow).requestClose() });
  const body = page.locator('body');
  await budgetField(page).fill('500.01');
  await requestClose();
  await button(page, '继续编辑').click();
  await expect(body).toHaveAttribute('data-destroyed', '0');
  await expect(budgetField(page)).toHaveValue('500.01');
  await page.route(profileRoute, async route => {
    if (route.request().method() === 'PUT') await page.evaluate(() => (window as DesktopWindow).requestClose());
    await route.continue();
  });
  await save(page);
  await expect(body).toHaveAttribute('data-destroyed', '0');
  await budgetField(page).fill('999');
  await requestClose();
  await button(page, '放弃修改并关闭').click();
  await expect(body).toHaveAttribute('data-destroyed', '1');
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBe(50001);
});

test('旧偏好及备份不带入画像，保存、停用、清空与重启只使用新文件', async ({ page, localApp }, info) => {
  const originals = await Promise.all([legacy, legacy + '.previous'].map(async (name, index) => {
    const path = resolve(localApp.dataDir, name);
    const content = JSON.stringify({ schema: 1, enabled: true, budgetAmountFen: 77700, pace: 'relaxed',
      dietaryNotes: '旧偏好独有标记' + index, companionMode: 'family' });
    await writeFile(path, content);
    return { path, content, mtime: (await stat(path)).mtimeMs };
  }));
  await localApp.restart();
  await page.reload();
  await open(page);
  const form = section(page);
  await expect(form.getByText('创建旅行画像', { exact: true })).toBeVisible();
  await expect(form.getByLabel('启用常用旅行偏好')).not.toBeChecked();
  await expect(form.getByLabel('饮食偏好', { exact: true })).toHaveValue('');
  expect(await localApp.request(endpoint)).toMatchObject({ preferences: defaults, revision: 'missing' });
  expect(await readdir(localApp.dataDir)).not.toContain(profile);
  await budgetField(page).fill('3000');
  await form.getByLabel('启用常用旅行偏好').check();
  await form.getByLabel('旅行节奏', { exact: true }).selectOption('relaxed');
  await form.getByLabel('同行方式', { exact: true }).selectOption('family');
  await form.getByLabel('饮食偏好', { exact: true }).fill(chosen.dietaryNotes);
  await save(page);
  await expect(form).toContainText('已启用');
  await expect(form).toContainText('已填 4/11 项');
  const saved = await localApp.request(endpoint);
  expect(saved.preferences).toEqual(chosen);
  expect(saved.revision).not.toBe('missing');
  expect(JSON.parse(await readFile(resolve(localApp.dataDir, profile), 'utf8'))).toEqual({ revision: saved.revision, preferences: chosen });
  const title = form.getByText('编辑旅行画像', { exact: true });
  await title.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('preferences-1440.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await title.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('preferences-390.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await form.getByRole('button', { name: '清空旅行偏好', exact: true }).click();
  await expect(form.getByRole('button', { name: '取消清空', exact: true })).toBeFocused();
  await page.screenshot({ path: info.outputPath('preferences-actions-390.png'), fullPage: true });
  await form.getByRole('button', { name: '取消清空', exact: true }).click();
  await expect(button(page, '清空旅行偏好')).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 960 });
  await localApp.restart();
  await page.reload();
  await open(page);
  await expect(form.getByLabel('全程预算目标（元）')).toHaveValue('3000');
  await expect(form.getByLabel('饮食偏好', { exact: true })).toHaveValue(chosen.dietaryNotes);
  await budgetField(page).fill('3000.00');
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
  await budgetField(page).fill('3000.01');
  await expect(button(page, '保存旅行偏好')).toBeEnabled();
  await budgetField(page).fill('3000');
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
  expect(await localApp.request(endpoint)).toEqual(saved);
  await form.getByLabel('启用常用旅行偏好').uncheck();
  expect((await localApp.request(endpoint)).preferences.enabled).toBe(true);
  await save(page);
  expect((await localApp.request(endpoint)).preferences).toEqual({ ...chosen, enabled: false });
  await form.getByLabel('启用常用旅行偏好').check();
  await save(page);
  expect((await localApp.request(endpoint)).preferences).toEqual(chosen);
  await form.getByRole('button', { name: '清空旅行偏好', exact: true }).click();
  await expect(form.getByRole('button', { name: '取消清空', exact: true })).toBeFocused();
  await form.getByRole('button', { name: '取消清空', exact: true }).click();
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBe(300000);
  await form.getByRole('button', { name: '清空旅行偏好', exact: true }).click();
  await form.getByRole('button', { name: '确认清空偏好', exact: true }).click();
  await expect(form.getByRole('status').filter({ hasText: '已清空并停用' })).toBeVisible();
  await expect(title).toBeVisible();
  expect((await localApp.request(endpoint)).preferences).toEqual(defaults);
  await expect(form.getByRole('button', { name: '清空旅行偏好', exact: true })).toBeFocused();
  await localApp.restart();
  await page.reload();
  await open(page);
  await expect(form.getByLabel('启用常用旅行偏好')).not.toBeChecked();
  await expect(budgetField(page)).toHaveValue('');
  await expect(form.getByLabel('饮食偏好', { exact: true })).toHaveValue('');
  expect((await localApp.request(endpoint)).preferences).toEqual(defaults);
  for (const original of originals) {
    expect((await stat(original.path)).mtimeMs).toBe(original.mtime);
    expect(await readFile(original.path, 'utf8')).toBe(original.content);
  }
});

test('金额校验、零预算与精确分；保存失败保留输入和旧配置并可重试', async ({ page, localApp }) => {
  await open(page);
  const form = section(page), budget = form.getByLabel('全程预算目标（元）');
  for (const invalid of ['-1', '1.234', '1e3', '1000000.01']) {
    await budget.fill(invalid);
    await form.getByRole('button', { name: '保存旅行偏好', exact: true }).click();
    await expect(budget).toHaveAttribute('aria-invalid', 'true');
    await expect(budget).toBeFocused();
    expect((await localApp.request(endpoint)).preferences).toEqual(defaults);
  }
  await budget.fill('1000000'); await save(page);
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBe(100000000);
  await budget.fill('0.01'); await save(page);
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBe(1);
  await budget.fill('0'); await save(page);
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBe(0);
  await budget.fill('12.34');
  await page.route(profileRoute, route => route.request().method() === 'PUT' ? route.fulfill({ status: 503, json: { detail: { message: '固定测试：磁盘暂不可写' } } }) : route.continue());
  await form.getByRole('button', { name: '保存旅行偏好', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText('输入仍保留');
  await expect(budget).toHaveValue('12.34');
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBe(0);
  await page.unroute(profileRoute);
  await save(page);
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBe(1234);
  await budget.fill(''); await save(page);
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBeNull();
});

test('窄屏切换预算方式可取消，零元与档次互斥，重启后可把档次填入对话', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const form = section(page);
  const method = form.getByLabel('预算方式', { exact: true });
  const tier = form.getByLabel('消费档次', { exact: true });
  await form.getByLabel('启用常用旅行偏好').check();
  await budgetField(page).fill('0');
  await method.selectOption('tier');
  await expect(button(page, '取消切换')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(method).toBeFocused();
  await expect(budgetField(page)).toHaveValue('0');
  await method.selectOption('tier');
  await button(page, '确认切换').press('Enter');
  await expect(tier).toBeFocused();
  await tier.selectOption('舒适');
  await form.getByLabel('同行方式', { exact: true }).selectOption('business');
  await save(page);
  const saved = await localApp.request(endpoint);
  expect(saved.preferences).toEqual({ ...defaults, enabled: true, budgetTier: '舒适', companionMode: 'business' });
  await localApp.restart();
  await page.reload();
  await open(page);
  await expect(tier).toHaveValue('舒适');
  await method.selectOption('amount');
  await button(page, '取消切换').click();
  await expect(tier).toHaveValue('舒适');
  await button(page, '关闭窗口').click();
  await button(page, '对话').click();
  await page.getByRole('button', { name: /^本条偏好/ }).click();
  await expect(button(page, '同行方式 商务')).toBeVisible();
  await button(page, '消费档次 舒适').click();
  await expect(page.getByLabel('旅行对话输入')).toHaveValue('消费档次 舒适');
  expect(await localApp.request(endpoint)).toEqual(saved);
});

test('饮食偏好按完整字符计数，1000 个表情能保存，超限时原文可修改', async ({ page, localApp }) => {
  await open(page);
  const field = section(page).getByLabel('饮食偏好', { exact: true });
  const limit = '🍜'.repeat(1000);
  await section(page).getByLabel('启用常用旅行偏好').check();
  await budgetField(page).fill('0');
  await field.fill(limit);
  await expect(field).toHaveValue(limit);
  await expect(button(page, '素食')).toBeDisabled();
  await save(page);
  await button(page, '关闭窗口').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await button(page, '对话').click();
  await page.getByRole('button', { name: /^本条偏好/ }).click();
  await page.getByRole('button', { name: /全程预算 0 元/ }).click();
  await expect(page.getByLabel('旅行对话输入')).toHaveValue('全程预算 0 元');
  await open(page);
  await field.fill(limit + '粥');
  await button(page, '保存旅行偏好').click();
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(section(page).getByRole('alert')).toContainText('1000');
  await expect(field).toHaveValue(limit + '粥');
  expect((await localApp.request(endpoint)).preferences.dietaryNotes).toBe(limit);
  await field.fill('粥'.repeat(1000));
  await save(page);
  await button(page, '关闭窗口').click();
  await open(page);
  await expect(field).toHaveValue('粥'.repeat(1000));
});

for (const [action, width, height] of [['首次创建', 1440, 960], ['编辑', 960, 640], ['清空', 390, 844]] as const) {
  test(`两窗口${action}冲突时保留输入，键盘确认重读后采用新值，输入法选词不误发 · ${width}×${height}`, async ({ page, context, localApp }) => {
    if (width === 390) await mockHomeReminders(page);
    const { id, input, revision } = await prepareChat(page, localApp, '双窗口' + action, action === '首次创建' ? null : chosen);
    const other = await context.newPage();
    await other.goto('/');
    await expect(button(other, '保存行程')).toBeEnabled();
    await open(other);
    await page.setViewportSize({ width, height });
    await button(page, '设置与更新').press('Enter');
    const budget = budgetField(page);
    await tabTo(page, budget);
    await page.keyboard.press('ControlOrMeta+a');
    const typed = action === '清空' ? '66.' : '66.01';
    await page.keyboard.insertText(typed);
    await tabTo(page, section(page).getByLabel('饮食偏好', { exact: true }));
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('窗口甲未保存的输入');
    const last = section(page).getByRole('checkbox', { name: '婴儿车友好' });
    await tabTo(page, last);
    await expect(last).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');
    await expect(button(page, '保存旅行偏好')).toBeFocused();
    await expect(button(page, '保存旅行偏好')).toBeInViewport({ ratio: 1 });
    await activate(page, '清空旅行偏好');
    await expect(button(page, '取消清空')).toBeFocused();
    await page.keyboard.press(action === '编辑' ? 'Escape' : 'Enter');
    await expect(button(page, '清空旅行偏好')).toBeFocused();
    await expect(budget).toHaveValue(typed);

    if (action === '首次创建') await section(other).getByLabel('启用常用旅行偏好').press('Space');
    await budgetField(other).fill('4200');
    await save(other);
    const latest = await localApp.request(endpoint);
    expect(latest.revision).not.toBe(revision);
    expect(latest.preferences.budgetAmountFen).toBe(420000);
    if (action === '清空') await activate(page, '清空旅行偏好');
    const response = saveResponse(page);
    await activate(page, action === '清空' ? '确认清空偏好' : '保存旅行偏好');
    const conflict = await response;
    expect(conflict.status()).toBe(409);
    expect(conflict.request().postDataJSON().expected_revision).toBe(revision);
    await expect(button(page, '重新读取旅行偏好')).toBeFocused();
    await expect(last).toBeChecked();
    await expect(budget).toHaveValue(typed);
    await activate(page, '重新读取旅行偏好');
    await activate(page, '保留输入');
    await expect(budget).toHaveValue(typed);
    await expect(section(page).getByLabel('饮食偏好', { exact: true })).toHaveValue('窗口甲未保存的输入');
    await activate(page, '重新读取旅行偏好');
    await activate(page, '确认重新读取');
    await expect(budget).toHaveValue('4200');
    await expect(budget).toBeFocused();
    await expect(last).not.toBeChecked();
    await expect(section(page).getByLabel('饮食偏好', { exact: true })).toHaveValue(latest.preferences.dietaryNotes);
    await expect(button(page, '保存旅行偏好')).toBeDisabled();
    expect(await localApp.request(endpoint)).toEqual(latest);
    expect(await section(page).evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await page.keyboard.press('Escape');
    await tabTo(page, input);
    await page.keyboard.insertText('固定行程，杭州');
    // 中文输入法选词时应取消回车的默认提交，选词完成后的回车才发送。
    expect(await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', isComposing: true, bubbles: true, cancelable: true,
    })))).toBe(false);
    await expect(input).toHaveValue('固定行程，杭州');
    await page.keyboard.insertText('两天');
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Agent 任务进度')).toContainText('任务已完成');
    const summary = page.locator('.agent-preference-summary');
    await expect(summary).toContainText('预算目标：4200元（常用偏好）');
    if (width === 390) {
      await expect(page.locator('.home-bookings button')).toHaveCount(2);
      await expect(button(page, '发送消息')).toBeInViewport({ ratio: 1 });
    }
    await expect(summary).toBeInViewport(width === 390 ? { ratio: 1 } : {});
    expect(await summary.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const { data }: Conversation = await localApp.request('/conversations/' + id);
    expect(data.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(['固定行程，杭州两天']);
  });
}

test('保存请求未送达，重读发现原版未变，保留输入并允许按原修订重试', async ({ page, localApp }) => {
  const original = await createProfile(localApp);
  await open(page);
  await budgetField(page).fill('5123.45');
  const calls = await disconnectSave(page);
  await button(page, '保存旅行偏好').click();
  await expect(section(page).getByRole('alert')).toContainText('输入仍保留');
  expect(calls).toEqual(['PUT', 'GET']);
  expect(await localApp.request(endpoint)).toEqual(original);
  expect(await readdir(localApp.dataDir)).not.toContain(profile + '.previous');
  await expect(budgetField(page)).toHaveValue('5123.45');
  await expect(button(page, '保存旅行偏好')).toBeEnabled();
  await page.unroute(profileRoute);
  await save(page);
  expect((await localApp.request(endpoint)).preferences).toEqual({ ...chosen, budgetAmountFen: 512345 });
});

test('写入中不允许关闭，成功后丢失应答只重读核对，不重复写入或滚动备份', async ({ page, localApp }) => {
  const original = await createProfile(localApp);
  await open(page);
  await budgetField(page).fill('7300');
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const calls = await disconnectSave(page, async route => {
    await pending;
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
  });
  try {
    await button(page, '保存旅行偏好').click();
    await expect.poll(() => calls.slice()).toEqual(['PUT']);
    await expect(button(page, '保存旅行偏好')).toBeDisabled();
    await expect(button(page, '关闭窗口')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(section(page)).toBeVisible();
  } finally {
    release();
  }
  await expect(section(page).getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
  expect(calls).toEqual(['PUT', 'GET']);
  expect((await localApp.request(endpoint)).preferences.budgetAmountFen).toBe(730000);
  expect(JSON.parse(await readFile(resolve(localApp.dataDir, profile + '.previous'), 'utf8'))).toEqual(original);
});

test('写入后断线且另一窗口已再次改价，保留本地金额直到确认重读', async ({ page, localApp }) => {
  await createProfile(localApp);
  await open(page);
  await budgetField(page).fill('7300');
  const calls = await disconnectSave(page, async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const saved = await response.json();
    expect(saved.preferences.budgetAmountFen).toBe(730000);
    await localApp.request(endpoint, 'PUT', {
      expected_revision: saved.revision, preferences: { ...chosen, budgetAmountFen: 860000 },
    });
  });
  await button(page, '保存旅行偏好').click();
  await expect(button(page, '重新读取旅行偏好')).toBeVisible();
  expect(calls).toEqual(['PUT', 'GET']);
  const latest = await localApp.request(endpoint);
  expect(latest.preferences.budgetAmountFen).toBe(860000);
  await expect(budgetField(page)).toHaveValue('7300');
  await button(page, '重新读取旅行偏好').click();
  await expect(budgetField(page)).toHaveValue('7300');
  await button(page, '确认重新读取').click();
  await expect(budgetField(page)).toHaveValue('8600');
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
  expect(await localApp.request(endpoint)).toEqual(latest);
});

test('读取失败可重试，损坏文件明确提示且显式修复保留原件', async ({ page, localApp }) => {
  await page.route(profileRoute, route => route.fulfill({ status: 503, json: { detail: { message: '固定测试读取失败' } } }));
  await page.getByRole('button', { name: '设置与更新', exact: true }).click();
  await expect(section(page).getByRole('button', { name: '重新读取旅行偏好', exact: true })).toBeVisible();
  await page.unroute(profileRoute);
  await section(page).getByRole('button', { name: '重新读取旅行偏好', exact: true }).click();
  await expect(section(page).getByLabel('启用常用旅行偏好')).toBeEnabled();
  await page.getByRole('button', { name: '关闭窗口', exact: true }).click();
  const path = resolve(localApp.dataDir, profile);
  const corrupt = '{固定测试损坏的偏好原件';
  await writeFile(path, corrupt, 'utf8');
  await open(page);
  await expect(section(page).getByRole('alert')).toContainText('原件已保留');
  expect(await readFile(path, 'utf8')).toBe(corrupt);
  await section(page).getByLabel('饮食偏好', { exact: true }).fill('清淡');
  await button(page, '保存旅行偏好').click();
  await expect(button(page, '确认修复并保存')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(button(page, '保存旅行偏好')).toBeFocused();
  await expect(section(page).getByLabel('饮食偏好', { exact: true })).toHaveValue('清淡');
  expect(await readFile(path, 'utf8')).toBe(corrupt);
  await button(page, '保存旅行偏好').click();
  const response = saveResponse(page);
  await button(page, '确认修复并保存').click();
  expect((await response).request().postDataJSON().repair).toBe(true);
  await expect(section(page).getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
  await expect(section(page).getByRole('alert')).toHaveCount(0);
  expect((await localApp.request(endpoint)).preferences.dietaryNotes).toBe('清淡');
  const originals = (await readdir(localApp.dataDir)).filter(name => name.startsWith(profile + '.corrupt-'));
  expect(originals.length).toBeGreaterThan(0);
  expect(await Promise.all(originals.map(name => readFile(resolve(localApp.dataDir, name), 'utf8')))).toContain(corrupt);
});

test('新版本或过大文件只能重读，不泄露原文或用空画像覆盖，恢复可读后允许编辑', async ({ page, localApp }) => {
  const path = resolve(localApp.dataDir, profile);
  const saved = await createProfile(localApp);
  const future = JSON.stringify({ ...saved, preferences: { ...chosen, schema: 2, dietaryNotes: '未识别的保密输入' } });
  await writeFile(path, future);
  await button(page, '设置与更新').click();
  const form = section(page);
  await expect(form.getByRole('alert')).toContainText('无法识别');
  await expect(form).not.toContainText('未识别的保密输入');
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
  await expect(button(page, '清空旅行偏好')).toBeDisabled();
  expect(await readFile(path, 'utf8')).toBe(future);
  const oversized = '超'.repeat(5500);
  await writeFile(path, oversized);
  await button(page, '重新读取旅行偏好').click();
  await expect(form.getByRole('alert')).toContainText('无法安全读取');
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
  await expect(button(page, '清空旅行偏好')).toBeDisabled();
  expect(await readFile(path, 'utf8')).toBe(oversized);
  await writeFile(path, JSON.stringify(saved));
  await button(page, '重新读取旅行偏好').click();
  await expect(budgetField(page)).toBeEnabled();
  await expect(budgetField(page)).toHaveValue('3000');
  await expect(form.getByRole('alert')).toHaveCount(0);
});

async function prepareChat(page: Page, localApp: LocalApp, title: string | null, preferences: TravelPreferences | null = chosen) {
  const { revision } = preferences ? await createProfile(localApp, preferences) : { revision: 'missing' };
  await localApp.request('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture-model', api_key: 'fixture-key-not-real' });
  const document = title ? await localApp.request('/conversations', 'POST', { title, data: createWorkspace() }) : null;
  // 同一夹具可能已有其他用例的会话，仅首次加载时模拟空列表。
  if (!document) await page.route('**/api/conversations', route => route.fulfill({ json: [] }), { times: 1 });
  await page.reload();
  if (document) await expect(page.locator('.trip-title')).toHaveText(document.title);
  else await expect(page.getByText('本地服务已连接', { exact: true })).toBeVisible();
  await expect(page.locator('.startup-intro')).toHaveCount(0);
  return { id: document?.id, revision, input: page.getByLabel('旅行对话输入'),
    mode: page.getByRole('button', { name: /^本条偏好/ }), panel: page.getByRole('dialog', { name: '本条偏好' }) };
}

async function submitMessage(page: Page, status: number) {
  const response = page.waitForResponse(r => r.url().endsWith('/messages') && r.request().method() === 'POST');
  await button(page, '发送消息').press('Enter');
  const result = await response;
  expect(result.status()).toBe(status);
  return result.request().postDataJSON();
}

test('仅有本地提示时按需填入出发地，已有文字不覆盖，停用后隐藏', async ({ page, localApp }) => {
  const { id, input, mode, panel } = await prepareChat(page, localApp, '本地出发地',
    { ...defaults, enabled: true, lodgingPreference: '地铁附近' });
  await open(page);
  const form = section(page), city = form.getByLabel('常住城市', { exact: true });
  await city.fill('城'.repeat(41));
  await expect(form.getByRole('alert')).toContainText('常住城市最多 40 字');
  await city.fill('  苏州  ');
  await save(page);
  expect((await localApp.request(endpoint)).preferences.homeCity).toBe('苏州');
  await button(page, '关闭窗口').click();
  await mode.press('Enter');
  await expect(panel).toContainText('仅有本地提示');
  await expect(consent(panel)).toHaveCount(0);
  const fill = button(page, '填入出发地');
  await fill.press('Enter');
  await expect(input).toHaveValue('从苏州出发');
  await input.fill('从上海出发');
  await mode.press('Enter');
  await expect(fill).toBeDisabled();
  await button(page, '完成').click();
  await expect(input).toHaveValue('从上海出发');
  expect((await localApp.request('/conversations/' + id)).data.messages).toEqual([]);
  await open(page);
  await form.getByLabel('启用常用旅行偏好').uncheck();
  await save(page);
  await button(page, '关闭窗口').click();
  await mode.press('Enter');
  await expect(panel).toContainText('未启用');
  await expect(fill).toHaveCount(0);
  await expect(panel).not.toContainText('苏州');
});

test('杭州两日游沿用七组画像中的自然风光，本次改预算并排除博物馆，原画像不变', async ({ page, localApp }) => {
  const { id, input, mode, panel } = await prepareChat(page, localApp, '七组画像与杭州行程');
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const form = section(page);
  const option = (group: string, name: string) => form.getByRole('group', { name: group, exact: true })
    .getByRole('checkbox', { name, exact: true });
  await form.getByLabel('同行方式', { exact: true }).selectOption('seniors');
  await button(page, '素食').press('Enter');
  await expect(button(page, '素食')).toBeDisabled();
  const dietaryNotes = chosen.dietaryNotes + '、素食';
  await expect(form.getByLabel('饮食偏好', { exact: true })).toHaveValue(dietaryNotes);
  await option('旅行兴趣', '博物馆').check();
  await option('旅行兴趣', '自然风光').press('Space');
  await option('旅行风格', '深度游').check();
  await option('避免项', '长距离步行').check();
  await option('避免项', '爬山').check();
  await expect(form).toContainText('已填 7/11 项');
  await save(page);
  const saved = await localApp.request(endpoint);
  expect(saved.preferences).toEqual({ ...chosen, dietaryNotes, companionMode: 'seniors',
    interests: ['自然风光', '博物馆'], travelStyles: ['深度游'], avoidItems: ['爬山', '长距离步行'] });
  await option('旅行兴趣', '博物馆').uncheck();
  await expect(option('旅行兴趣', '自然风光')).toBeChecked();
  await option('旅行兴趣', '博物馆').check();
  await expect(button(page, '保存旅行偏好')).toBeDisabled();
  await button(page, '关闭窗口').click();
  await input.fill('固定行程，杭州两天，这次预算5000元，不去博物馆');
  await mode.press('Enter');
  for (const name of ['全程预算 3000 元', '节奏 慢节奏', '同行方式 带老人', '饮食偏好 ' + dietaryNotes,
    '旅行兴趣 自然风光、博物馆', '旅行风格 深度游', '避免项 爬山、长距离步行']) {
    await expect(panel.getByRole('button', { name, exact: true })).toBeDisabled();
  }
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await button(page, '完成').click();
  await page.setViewportSize({ width: 960, height: 640 });
  expect((await submitMessage(page, 202)).preference_revision).toBe(saved.revision);
  const progress = page.getByLabel('Agent 任务进度');
  await expect(progress).toContainText('任务已完成');
  for (const text of ['预算目标：5000元（本次要求）', '保留自然风光', '排除博物馆', '深度游', '爬山', '长距离步行']) {
    await expect(progress).toContainText(text);
  }
  await expect(progress.getByRole('status')).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('tablist', { name: '行程日期' })).toBeInViewport({ ratio: 1 });
  expect(await progress.evaluate(el => el.getBoundingClientRect().top >= document.querySelector('.day-tabs')!.getBoundingClientRect().bottom)).toBe(true);
  expect((await localApp.request('/test-fixture/state')).last_place_search).toEqual({ region: '杭州', query: '自然风光' });
  const { data }: Conversation = await localApp.request('/conversations/' + id);
  expect(data.trip?.destination).toBe('杭州');
  expect(data.draft).toBeNull();
  expect(data.days.map(day => day.activities.map(item => item.place?.id))).toEqual([['baidu:fixture-park'], ['baidu:fixture-garden']]);
  expect(await localApp.request(endpoint)).toEqual(saved);
  await input.fill('你好');
  await submitMessage(page, 202);
  await expect(page.getByText('固定测试回复：你好，旅行者。')).toBeVisible();
  await expect(progress).not.toContainText('本次规划偏好');
});

async function chooseLodging(page: Page) {
  const queries: string[] = [];
  page.on('request', request => {
    if (request.url().endsWith('/trip/places/search')) queries.push(request.postDataJSON().query);
  });
  await button(page, '安排住宿').press('Enter');
  await button(page, '选择住宿').press('Enter');
  const suggestion = button(page, '填入住宿偏好 地铁附近');
  const query = page.getByLabel('搜索住宿');
  await expect(query).toHaveValue('');
  await suggestion.press('Enter');
  await expect(query).toHaveValue('地铁附近');
  await expect(button(page, '保存住宿到草稿')).toBeDisabled();
  await button(page, '返回编辑').click();
  expect(queries).toEqual([]);

  // 第二次打开时让偏好晚于手填、搜索、选店和填价返回。
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(profileRoute, async route => { await pending; await route.continue(); });
  const west = page.getByRole('radio', { name: /西岸店/ });
  const price = page.getByLabel('每晚房费（元）');
  try {
    await Promise.all([page.waitForRequest(profileRoute), button(page, '选择住宿').press('Enter')]);
    await query.fill('湖畔酒店');
    await query.press('Enter');
    await west.check();
    await price.fill('128.05');
  } finally {
    release();
  }
  await expect(suggestion).toBeDisabled();
  await expect(query).toHaveValue('湖畔酒店');
  await expect(west).toBeChecked();
  await expect(price).toHaveValue('128.05');
  expect(queries).toEqual(['湖畔酒店']);
  await button(page, '保存住宿到草稿').click();
  await expect(button(page, '修改住宿')).toBeEnabled();
  await button(page, '应用修改').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

test('杭州两日游从上海出发，常用公交实际算路，本条授权后续改只推迟末站并保留住宿', async ({ page, localApp }) => {
  test.setTimeout(90_000);
  const base: TravelPreferences = { ...chosen, interests: ['自然风光', '博物馆'], travelStyles: ['深度游'], avoidItems: ['爬山'] };
  const { id, mode, panel, input } = await prepareChat(page, localApp, '杭州行程与住宿', base);
  const read = (): Promise<Conversation> => localApp.request('/conversations/' + id);
  const state = () => localApp.request('/test-fixture/state');
  await open(page);
  const form = section(page);
  await form.getByLabel('常住城市', { exact: true }).fill('苏州');
  await form.getByLabel('市内交通', { exact: true }).selectOption('transit');
  await form.getByLabel('住宿偏好', { exact: true }).selectOption('地铁附近');
  for (const name of ['少走楼梯', '无障碍通道']) await form.getByRole('checkbox', { name, exact: true }).check();
  await expect(form).toContainText('已填 11/11 项');
  await save(page);
  const saved = await localApp.request(endpoint);
  expect(saved.preferences).toEqual({ ...base, homeCity: '苏州', preferredTransport: 'transit',
    lodgingPreference: '地铁附近', accessibilityNeeds: ['无障碍通道', '少走楼梯'] });
  await button(page, '关闭窗口').click();
  const content = '从上海出发，2027 年 1 月 16 日去杭州玩两天，这次预算 5000 元，不去博物馆';
  await input.fill(content);
  await mode.press('Enter');
  await expect(button(page, '填入出发地')).toBeDisabled();
  await expect(button(page, '市内交通 公共交通')).toBeDisabled();
  for (const need of saved.preferences.accessibilityNeeds) await expect(panel).toContainText(need);
  await expect(consent(panel)).not.toBeChecked();
  await consent(panel).check();
  await button(page, '完成').click();
  await expect(mode).toHaveAccessibleName(/无障碍/);
  await localApp.request('/test-fixture/routes', 'POST', { profile: 'verified' });
  try {
    expect(await submitMessage(page, 202)).toEqual({ message_id: expect.any(String), content,
      preference_revision: saved.revision, include_accessibility: true });
    await expect(mode).toHaveAccessibleName(/常规$/);
    const progress = page.getByLabel('Agent 任务进度');
    await expect(progress).toContainText('任务已完成');
    for (const text of ['预算目标：5000元（本次要求）', '保留自然风光', '排除博物馆', '慢节奏', '市内交通：公共交通（常用偏好）',
      '已考虑出行便利需求，场馆设施及换乘条件仍需核实']) await expect(progress).toContainText(text);
    const lookup = await state();
    expect(lookup.last_place_search).toEqual({ query: '自然风光', region: '杭州' });
    expect(lookup.route_calls).toEqual([{ origin: '30.250000,120.150000', destination: '30.280000,120.170000', model: 'transit' }]);
    const { data } = await read();
    expect(data.trip).toMatchObject({ destination: '杭州', transportMode: 'transit', departureDate: '2027-01-16' });
    expect(data.days.map(day => day.activities.map(item => item.place?.id))).toEqual([['baidu:fixture-park', 'baidu:fixture-garden'], ['baidu:fixture-lake']]);
    expect(data.days[0].activities[1].incomingRoute).toMatchObject({ status: 'verified', mode: 'transit' });
    expect(JSON.stringify(data)).not.toMatch(/苏州|地铁附近|无障碍通道|少走楼梯|preference_application/);
    expect(await localApp.request(endpoint)).toEqual(saved);

    await chooseLodging(page);
    const formal = await read();
    expect(formal.data.trip?.lodging).toMatchObject({ place: { address: '西岸店' }, nightlyCost: { amountFen: 12805 } });
    const routes = (await state()).route_calls;
    await localApp.request(endpoint, 'PUT', { expected_revision: saved.revision,
      preferences: { ...saved.preferences, preferredTransport: 'driving' } });
    expect(await read()).toEqual(formal);
    await input.fill('只把第二天最后一站推迟 15 分钟');
    expect(await submitMessage(page, 202)).not.toHaveProperty('include_accessibility');
    await expect(page.locator('.draft-label')).toBeVisible();
    await expect(progress).toContainText('市内交通：公共交通（已有行程）');
    await expect(progress).toContainText('预算目标：5000元（已确认用户条件）');
    await expect(progress).toContainText('排除博物馆（已确认用户条件）');
    await expect(progress).not.toContainText('出行便利需求');
    const edited = (await read()).data;
    expect(edited.trip).toEqual(formal.data.trip);
    expect(edited.days).toEqual(formal.data.days);
    expect(edited.draftTrip).toMatchObject({ departureDate: '2027-01-16', transportMode: 'transit', lodging: formal.data.trip?.lodging });
    const expected = structuredClone(formal.data.days);
    expected[1].activities[0].time = '09:15';
    expect(edited.draft).toEqual(expected);
    expect((await state()).route_calls).toEqual(routes);
  } finally {
    await localApp.request('/test-fixture/routes', 'POST', { profile: null });
  }
});

for (const choice of ['本条不带', '另带无障碍']) test(`窄屏键盘选择${choice}，切换会话和发送失败保留选择，受理后追问恢复常规`, async ({ page, localApp }) => {
  const titles = [choice + '乙', choice + '甲'];
  await localApp.request('/conversations', 'POST', { title: titles[0], data: createWorkspace() });
  const { id, input, mode, panel, revision } = await prepareChat(page, localApp, titles[1],
    { ...chosen, accessibilityNeeds: ['无障碍通道'] });
  const off = choice === '本条不带';
  const selected = off ? /不带/ : /无障碍/;
  const content = '缺少城市，请先确认';
  const budget = panel.getByRole('button', { name: /预算.*3,?000/ });
  await page.setViewportSize({ width: 390, height: 844 });
  await input.fill(content);
  await tabTo(page, mode);
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('radio', { name: '使用常规偏好' })).toBeChecked();
  await expect(budget).toBeDisabled();
  await consent(panel).press('Space');
  await expect(consent(panel)).toBeChecked();
  if (off) {
    await panel.getByRole('radio', { name: '本条不带偏好' }).press('Space');
    await expect(budget).toBeHidden();
    await expect(panel).not.toContainText(chosen.dietaryNotes);
    await expect(panel).not.toContainText('无障碍通道');
  }
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(mode).toBeFocused();
  await expect(mode).toHaveAccessibleName(selected);
  await expect(input).toHaveValue(content);
  await page.setViewportSize({ width: 960, height: 640 });
  for (const title of titles) {
    await button(page, '历史旅行').press('Enter');
    await page.getByRole('dialog', { name: '历史旅行' }).getByText(title, { exact: true }).click();
    await expect(page.locator('.trip-title')).toHaveText(title);
    if (title === titles[0]) {
      await expect(input).toHaveValue('');
      await expect(mode).toHaveAccessibleName(/常规$/);
    }
  }
  await page.route('**/messages', route => route.fulfill({ status: 503, json: { detail: '固定发送失败' } }), { times: 1 });
  await expect(input).toHaveValue(content);
  await expect(mode).toHaveAccessibleName(selected);
  const failed = await submitMessage(page, 503);
  expect(failed).toEqual({ message_id: expect.any(String), content,
    ...(off ? { preference_mode: 'off' } : { preference_revision: revision, include_accessibility: true }) });
  await expect(button(page, '发送消息')).toBeEnabled();
  await expect(input).toHaveValue(content);
  await expect(mode).toHaveAccessibleName(selected);
  expect(await submitMessage(page, 202)).toEqual(failed);
  await expect(page.getByText('你准备查询哪个城市？', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(mode).toHaveAccessibleName(/常规$/);
  const reminder = page.getByText(/补答如需附带无障碍需求.*重新勾选/);
  if (off) await expect(reminder).toHaveCount(0);
  else await expect(reminder).toBeVisible();
  await mode.press('Enter');
  await expect(budget).toBeEnabled();
  await expect(consent(panel)).not.toBeChecked();
  await budget.press('Enter');
  await expect(input).toHaveValue(/3,?000/);
  if (await panel.isVisible()) await page.keyboard.press('Escape');
  await input.press('End');
  await page.keyboard.insertText('，杭州');
  await expect(input).toHaveValue(/3,?000.*，杭州$/);
  const { data } = await localApp.request('/conversations/' + id);
  expect(data.messages.filter((m: { role: string }) => m.role === 'user')).toHaveLength(1);
});

async function authorizeFirstDraft(page: Page, localApp: LocalApp) {
  const draft = await prepareChat(page, localApp, null, { ...chosen, accessibilityNeeds: ['少走楼梯'] });
  await draft.input.fill('缺少城市，请先确认');
  await expect(draft.input).toHaveValue('缺少城市，请先确认');
  await draft.mode.click();
  await consent(draft.panel).check();
  await button(page, '完成').click();
  await expect(draft.mode).toHaveAccessibleName(/无障碍$/);
  return draft;
}

test('首条草稿未建档时打开另一窗口创建的会话，正文和无障碍授权不串用', async ({ page, localApp }) => {
  const { input, mode, revision } = await authorizeFirstDraft(page, localApp);
  const target = await localApp.request('/conversations', 'POST', { title: '另一窗口的会话', data: createWorkspace() });
  await open(page);
  await button(page, '扫描本地备份').click();
  await expect(button(page, '扫描本地备份')).toBeEnabled();
  await button(page, '关闭窗口').click();
  await button(page, '历史旅行').click();
  await page.getByText(target.title, { exact: true }).click();
  await expect(page.locator('.trip-title')).toHaveText(target.title);
  await expect(input).toHaveValue('');
  await expect(mode).toHaveAccessibleName(/常规$/);
  await input.fill('你好');
  expect(await submitMessage(page, 202)).not.toHaveProperty('include_accessibility');
  expect((await localApp.request('/conversations/' + target.id)).data.messages[0].content).toBe('你好');
  await button(page, '历史旅行').press('Enter');
  await page.getByRole('button', { name: /我的新旅程.*仅本窗口/ }).press('Enter');
  await expect(input).toHaveValue('缺少城市，请先确认');
  await expect(mode).toHaveAccessibleName(/无障碍$/);
  const created = page.waitForResponse(r => r.url().endsWith('/conversations') && r.request().method() === 'POST');
  expect(await submitMessage(page, 202)).toMatchObject({
    content: '缺少城市，请先确认', preference_revision: revision, include_accessibility: true,
  });
  const first = await created;
  expect(first.request().postDataJSON()).toEqual({ title: '我的新旅程', data: createWorkspace() });
  const { id } = await first.json();
  expect((await localApp.request('/conversations/' + id)).data.messages[0].content).toBe('缺少城市，请先确认');
});

test('新建会话失败不清空首条草稿，成功后两份待发内容只在本窗口保留', async ({ page, localApp }) => {
  const { input, mode } = await authorizeFirstDraft(page, localApp);
  const before = await localApp.request('/conversations');
  await button(page, '旅程').press('Enter');
  await page.getByLabel('会话名称').fill('新开的旅程');
  await page.route('**/api/conversations', route => route.fulfill({ status: 503, json: { detail: '创建失败' } }), { times: 1 });
  await button(page, '创建本地会话').press('Enter');
  await expect(page.getByText('创建失败', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('缺少城市，请先确认');
  await expect(mode).toHaveAccessibleName(/无障碍$/);
  await button(page, '创建本地会话').press('Enter');
  await expect(page.getByRole('dialog', { name: '开始一段新旅程' })).toHaveCount(0);
  await expect(page.locator('.trip-title')).toHaveText('新开的旅程');
  await expect(input).toHaveValue('');
  await expect(mode).toHaveAccessibleName(/常规$/);
  await input.fill('新旅程自己的文字');
  await button(page, '历史旅行').press('Enter');
  await page.getByRole('button', { name: /我的新旅程.*仅本窗口/ }).press('Enter');
  await expect(input).toHaveValue('缺少城市，请先确认');
  await expect(mode).toHaveAccessibleName(/无障碍$/);
  await button(page, '历史旅行').press('Enter');
  await page.getByRole('button', { name: /新开的旅程/ }).press('Enter');
  await expect(input).toHaveValue('新旅程自己的文字');
  await expect(mode).toHaveAccessibleName(/常规$/);
  const after = await localApp.request('/conversations');
  expect(after).toHaveLength(before.length + 1);
  const saved = await readFile(resolve(localApp.dataDir, 'conversations', after[0].id + '.json'), 'utf8');
  expect(saved).not.toMatch(/缺少城市|新旅程自己的文字|includeAccessibility|include_accessibility|preference_revision/);
  await page.reload();
  await expect(page.locator('.trip-title')).toHaveText('新开的旅程');
  await expect(page.locator('.startup-intro')).toHaveCount(0);
  await expect(input).toHaveValue('');
  await button(page, '历史旅行').press('Enter');
  await expect(page.getByRole('button', { name: /新开的旅程/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /仅本窗口/ })).toHaveCount(0);
});

test('首次发送自动建档保留授权，受理后回执丢失再改写正文须重新授权', async ({ page, localApp }) => {
  const { input, revision } = await authorizeFirstDraft(page, localApp);
  async function loseReceipt() {
    let status = 0;
    await page.route('**/messages', async route => {
      status = (await route.fetch()).status();
      await route.abort('failed');
    }, { times: 1 });
    const lost = page.waitForEvent('requestfailed', r => r.url().endsWith('/messages'));
    await button(page, '发送消息').click();
    const request = await lost;
    expect(status).toBe(202);
    return request.postDataJSON();
  }
  const created = page.waitForResponse(r => r.url().endsWith('/conversations') && r.request().method() === 'POST');
  const first = await loseReceipt();
  const { id } = await (await created).json();
  expect(first).toMatchObject({ message_id: expect.any(String), preference_revision: revision, include_accessibility: true });
  await expect.poll(async () => (await localApp.request('/conversations/' + id)).data.messages.at(-1)?.content)
    .toBe('你准备查询哪个城市？');
  expect(await loseReceipt()).toEqual(first);
  await input.fill('你好');
  const next = await submitMessage(page, 202);
  expect(next.message_id).not.toBe(first.message_id);
  expect(next).not.toHaveProperty('include_accessibility');
});

for (const failure of ['画像无法识别', '读取请求失败']) test(`本条预览${failure}后恢复，发送前须重新核对或明确不带`, async ({ page, localApp }) => {
  const { id, input, mode, panel } = await prepareChat(page, localApp, failure);
  const unsupported = failure === '画像无法识别';
  await page.route(profileRoute, route => route.fulfill(unsupported
    ? { json: { preferences: defaults, revision: null, error: '本次不使用默认偏好' } }
    : { status: 503 }));
  await input.fill('你好');
  await mode.click();
  await expect(panel.getByRole('alert')).toContainText(unsupported ? '本次不使用默认偏好' : '暂时无法读取');
  await button(page, '完成').click();
  await page.unroute(profileRoute);
  await expect(mode).toHaveAccessibleName(/需核对$/);
  await button(page, '发送消息').click();
  await expect(panel.getByRole('alert')).toContainText('需要核对');
  expect((await localApp.request('/conversations/' + id)).data.messages).toEqual([]);
  await panel.getByRole('radio', { name: '本条不带偏好' }).check();
  await button(page, '完成').click();
  expect(await submitMessage(page, 202)).toMatchObject({ content: '你好', preference_mode: 'off' });
});

test('授权后画像被更改，拒绝旧版本且不追加消息，重读再发送采用新值并取消授权', async ({ page, localApp }) => {
  const { id, revision, input, mode, panel } = await prepareChat(page, localApp, '本条偏好修订核对',
    { ...chosen, accessibilityNeeds: ['轮椅友好'] });
  const content = '偏好验收，查询杭州天气';
  await input.fill(content);
  await mode.press('Enter');
  for (const name of [/预算.*3,?000/, /慢节奏/, /清淡，不吃辣/, /亲子/]) {
    await expect(panel.getByRole('button', { name })).toBeDisabled();
  }
  await expect(panel).toContainText('轮椅友好');
  await consent(panel).check();
  await button(page, '完成').click();
  const latest = await localApp.request(endpoint, 'PUT', { expected_revision: revision,
    preferences: { ...chosen, budgetAmountFen: 500000, accessibilityNeeds: ['少走楼梯'] } });
  expect(await submitMessage(page, 409)).toEqual({ message_id: expect.any(String), content,
    preference_revision: revision, include_accessibility: true });
  await expect(panel).toBeVisible();
  expect((await localApp.request('/conversations/' + id)).data.messages).toEqual([]);
  await button(page, '重新读取偏好').press('Enter');
  await expect(panel).toContainText(/5,?000/);
  await expect(panel).toContainText('少走楼梯');
  await expect(panel).not.toContainText('轮椅友好');
  await expect(consent(panel)).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue(content);
  const { preference_mode, ...body } = await submitMessage(page, 202);
  expect(preference_mode).not.toBe('off');
  expect(body).toEqual({ message_id: expect.any(String), content, preference_revision: latest.revision });
  await expect(page.getByLabel('Agent 任务进度')).toContainText('预算目标：5000元（常用偏好）');
  await button(page, '取消任务').click();
  await expect(page.getByLabel('Agent 任务进度')).toContainText('任务已取消');
});

test('运行中保存偏好不改旧摘要，普通答复不沿用旧摘要，下个任务采用新快照', async ({ page, localApp }, info) => {
  const { id, input, mode, panel } = await prepareChat(page, localApp, '偏好快照固定验收');
  await expect(page.getByRole('heading', { name: '下一站，想去哪里？' })).toBeVisible();
  await page.getByLabel('旅行对话输入').fill('偏好验收，查询杭州天气');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const progress = page.getByLabel('Agent 任务进度');
  await expect(progress).toContainText('本次规划偏好：预算目标：3000元（常用偏好）；节奏：慢节奏（常用偏好）');
  await expect.poll(async () => (await localApp.request('/test-fixture/state')).pending).toBe(1);
  const before = await localApp.request('/conversations/' + id);
  await open(page);
  await section(page).getByLabel('全程预算目标（元）').fill('5000');
  await section(page).getByLabel('旅行节奏', { exact: true }).selectOption('packed');
  await save(page);
  const after = await localApp.request('/conversations/' + id);
  expect(after.data.agent.run_id).toBe(before.data.agent.run_id);
  expect(after.data.agent.status).toBe('running');
  expect(after.data.agent.preference_summary).toBe(before.data.agent.preference_summary);
  expect(after.data.days).toEqual(before.data.days);
  await page.getByRole('button', { name: '关闭窗口', exact: true }).click();
  await expect(progress).toContainText('预算目标：3000元（常用偏好）；节奏：慢节奏（常用偏好）');
  await mode.click();
  await panel.getByRole('radio', { name: '本条不带偏好' }).check();
  await button(page, '完成').click();
  await input.fill('你好');
  expect(await submitMessage(page, 202)).toHaveProperty('preference_mode', 'off');
  await expect(page.getByText('固定测试回复：你好，旅行者。', { exact: true })).toBeVisible();
  await expect(progress).toContainText('正在查询');
  await expect(progress).not.toContainText('本次规划偏好');
  await progress.getByRole('button', { name: '取消任务', exact: true }).click();
  await expect.poll(async () => (await localApp.request(`/conversations/${id}`)).data.agent.status).toBe('cancelled');
  await localApp.request('/test-fixture/release', 'POST');
  await expect(progress).toContainText('任务已取消');
  await page.getByLabel('旅行对话输入').fill('偏好验收，再次查询杭州天气');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(progress).toContainText('本次规划偏好：预算目标：5000元（常用偏好）；节奏：紧凑（常用偏好）');
  await expect(page.getByRole('heading', { name: '下一站，想去哪里？' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('task-preferences.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(progress).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('task-preferences-390.png'), fullPage: true });
  await progress.getByRole('button', { name: '取消任务', exact: true }).click();
  await expect.poll(async () => (await localApp.request(`/conversations/${id}`)).data.agent.status).toBe('cancelled');
  await localApp.request('/test-fixture/release', 'POST');
});
