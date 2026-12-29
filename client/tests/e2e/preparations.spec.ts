import { unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Page } from '@playwright/test'
import type { Conversation } from '../../src/types'
import { expect, test as base, type LocalApp } from '../fixtures/local-app'

const clock = (app: LocalApp) => app.request('/test-fixture/booking-clock', 'POST', { utc: '2028-02-28T12:00:00Z' })
const list = (page: Page) => page.getByRole('dialog', { name: '准备清单' })
const row = (page: Page, name: string) => list(page).getByRole('region', { name, exact: true })
const trigger = (page: Page) => page.getByRole('region', { name: '当日行程' }).getByRole('button', { name: /^准备清单/ })

async function seed(app: LocalApp) {
  await app.reset()
  await clock(app)
  await app.request('/test-fixture/routes', 'POST', { profile: 'verified' })
  const doc: Conversation = await app.request('/conversations', 'POST', {
    title: '准备清单测试', data: { schema: 1, days: [], draft: null, selectedDay: 1, favorites: [], messages: [] },
  })
  doc.data.trip = { destination: '杭州', summary: '两日行程', generatedAt: '2026-12-01T00:00:00Z', departureDate: '2028-02-29' }
  doc.data.days = [['博物馆', '公园'], ['茶园']].map((names, day) => ({
    day: day + 1, title: '杭州', subtitle: '固定地点',
    activities: names.map((name, index) => ({
      id: name, title: name, time: index ? '12:00' : '09:00', duration: '约 60 分钟', description: '离线地点',
      x: 0, y: 0, place: { id: 'baidu:stop-' + day + '-' + index, name, address: '', provider: 'baidu', coordinateSystem: 'wgs84',
        latitude: 30.2, longitude: 120.1 + index / 100 },
    })),
  }))
  const path = resolve(app.dataDir, 'conversations', doc.id + '.json')
  await writeFile(path, JSON.stringify(doc), 'utf8')
  return { path, read: async () => (await app.request('/conversations/' + doc.id) as Conversation).data }
}

const test = base.extend<{ read: () => Promise<Conversation['data']> }>({
  read: async ({ localApp, context }, use) => {
    const fixture = await seed(localApp)
    try { await use(fixture.read) }
    finally {
      await context.close()
      await expect(() => unlink(fixture.path)).toPass({ timeout: 3000 })
      await localApp.request('/test-fixture/booking-clock', 'POST', {})
    }
  },
})
test.use({ reducedMotion: 'reduce', timezoneId: 'America/Los_Angeles' })

async function open(page: Page) {
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await trigger(page).click()
  await expect(list(page)).toBeVisible()
}

async function add(page: Page, name: string, target: string, remind = false) {
  const dialog = list(page)
  await dialog.getByRole('button', { name: '添加准备事项' }).press('Enter')
  await expect(dialog.getByLabel('准备事项', { exact: true })).toBeFocused()
  await dialog.getByLabel('准备事项', { exact: true }).fill(name)
  await dialog.getByLabel('关联范围').selectOption(target)
  if (remind) {
    await dialog.getByLabel('在应用内提醒我').check()
    await dialog.getByLabel('提前量', { exact: true }).fill('0')
    await expect(dialog.getByRole('button', { name: '存入草稿' })).toBeDisabled()
    await dialog.getByLabel('提前量', { exact: true }).fill('1')
  }
  await dialog.getByRole('button', { name: '存入草稿' }).click()
  await expect(row(page, name)).toBeVisible()
}

test('准备清单按全程、行程日、活动存到草稿，统一应用、提醒、完成、撤销、删除和还原', async ({ page, localApp, read }) => {
  await page.goto('/')
  await open(page)
  await add(page, '带身份证', 'trip', true)
  await add(page, '装好雨衣', 'day:2')
  await add(page, '带望远镜', 'activity:公园')
  await expect(row(page, '装好雨衣')).toContainText('第 2 天 · 2028-03-01')
  await expect(row(page, '带望远镜')).toContainText('12:00 公园')
  await expect(page.locator('.home-bookings').getByRole('button', { name: /带身份证/ })).toHaveCount(0)
  const draft = (await read()).draftPreparations!
  expect(draft).toHaveLength(3)
  expect((await read()).preparations).toBeUndefined()
  await localApp.restart()
  await clock(localApp)
  await page.reload()
  await open(page)
  await list(page).getByRole('button', { name: '应用修改' }).click()
  await expect.poll(async () => (await read()).preparations).toEqual(draft)
  expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(0)
  const reminder = page.locator('.home-bookings').getByRole('button', { name: /带身份证/ })
  await expect(reminder).toContainText('2028-02-28 20:00')
  await expect(reminder).toContainText('已到期 · 待准备')
  await reminder.click()
  const complete = row(page, '带身份证').getByRole('button', { name: '标记完成' })
  await expect(complete).toBeFocused()
  await complete.click()
  await row(page, '带身份证').getByRole('button', { name: '撤销完成' }).click()
  await complete.click()
  await row(page, '装好雨衣').getByRole('button', { name: '编辑准备事项' }).click()
  await list(page).getByLabel('准备事项', { exact: true }).fill('带雨伞')
  await list(page).getByRole('button', { name: '保存到草稿' }).click()
  await row(page, '带望远镜').getByRole('button', { name: '删除准备事项' }).click()
  await list(page).getByRole('button', { name: '取消删除' }).press('Enter')
  await row(page, '带望远镜').getByRole('button', { name: '删除准备事项' }).click()
  await list(page).getByRole('button', { name: '确认删除' }).click()
  await expect(row(page, '带望远镜')).toHaveCount(0)
  expect((await read()).preparations).toEqual(draft)
  await list(page).getByRole('button', { name: '应用修改' }).click()
  await expect(reminder).toHaveCount(0)
  expect((await read()).preparations).toEqual([{ ...draft[0], completed: true }, { ...draft[1], name: '带雨伞' }])
  await page.getByRole('button', { name: '恢复上一版行程' }).click()
  await expect.poll(async () => (await read()).preparations).toEqual(draft)
})

test('存入草稿后保留用户刚移到添加按钮的焦点', async ({ page, read }) => {
  await page.clock.install()
  await page.goto('/')
  await open(page)
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)))
  await add(page, '带身份证', 'trip')
  await list(page).getByRole('button', { name: '添加准备事项' }).focus()
  await page.clock.runFor(32)
  await page.keyboard.press('Enter')
  await expect(list(page).getByLabel('准备事项', { exact: true })).toBeFocused()
  expect((await read()).draftPreparations?.[0].completed).toBe(false)
})

test('窄窗准备清单关联活动，删除前提示保留事项，放弃后仍可编辑', async ({ page, read }) => {
  await page.setViewportSize({ width: 360, height: 680 })
  await page.goto('/')
  await open(page)
  const name = '准备' + 'x'.repeat(140)
  await add(page, name, 'activity:公园')
  expect(await list(page).evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await list(page).getByRole('button', { name: '应用修改' }).click()
  await page.getByRole('button', { name: '编辑当天行程' }).click()
  await page.locator('[data-activity-id="公园"]').getByRole('button', { name: '删除活动' }).click()
  await expect(page.getByText(/关联的 1 项准备事项会保留/)).toBeVisible()
  await page.getByRole('button', { name: '确认从草稿删除' }).click()
  await page.getByRole('dialog', { name: '编辑当天行程' }).getByRole('button', { name: /^准备清单/ }).click()
  await expect(row(page, name)).toContainText('原安排已移除')
  await list(page).getByRole('button', { name: '关闭窗口' }).click()
  await page.getByRole('dialog', { name: '编辑当天行程' }).getByRole('button', { name: /^准备清单/ }).click()
  await list(page).getByRole('button', { name: '放弃修改' }).click()
  await expect.poll(async () => (await read()).draft).toBeNull()
  await open(page)
  await expect(row(page, name)).toContainText('12:00 公园')
})

for (const transfer of [false, true]) {
  test(transfer ? '替换地点勾选转移后，准备提醒跟随新地点和时间' : '替换地点默认暂停旧提醒，保留事项供重新关联', async ({ page, read }) => {
    await page.goto('/')
    await open(page)
    const name = '取公园专属票'
    await add(page, name, 'activity:公园', true)
    await list(page).getByRole('button', { name: '应用修改' }).click()
    const reminder = page.locator('.home-bookings').getByRole('button', { name: /取公园专属票/ })
    await expect(reminder).toContainText('2028-02-28 12:00')
    const original = (await read()).preparations
    await page.getByRole('button', { name: '编辑当天行程' }).click()
    await expect(page.locator('[data-activity-id="公园"]')).toContainText('重新定位到其他地点时，准备事项会保留并暂停提醒')
    await page.locator('#replace-trip-place-公园').click()
    await page.getByLabel('搜索地点').fill('固定测试花园')
    await page.getByLabel('搜索地点').press('Enter')
    const choice = page.getByRole('checkbox', { name: /将这些准备事项转到新地点/ })
    await page.getByRole('radio', { name: /固定测试公园地址/ }).check()
    await choice.check()
    await page.getByRole('radio', { name: /固定测试花园地址/ }).check()
    await expect(page.getByText(/原活动关联了 1 项准备事项/)).toBeVisible()
    await expect(choice).not.toBeChecked()
    if (transfer) await choice.check()
    await page.getByLabel('开始时间', { exact: true }).fill('13:00')
    await page.getByRole('button', { name: '保存到草稿' }).click()
    await page.getByRole('dialog', { name: '编辑当天行程' }).getByRole('button', { name: /^准备清单/ }).click()
    await expect(row(page, name)).toContainText(transfer ? '13:00 固定测试花园' : '原地点「公园」已替换')
    expect((await read()).preparations).toEqual(original)
    await list(page).getByRole('button', { name: '应用修改' }).click()
    if (!transfer) {
      await expect(reminder).toHaveCount(0)
      await open(page)
      await expect(row(page, name)).toContainText('提醒暂停')
      await row(page, name).getByRole('button', { name: '编辑准备事项' }).click()
      await expect(list(page).getByRole('button', { name: '保存到草稿' })).toBeDisabled()
      await list(page).getByLabel('关联范围').selectOption('activity:公园')
      await list(page).getByRole('button', { name: '保存到草稿' }).click()
      await list(page).getByRole('button', { name: '应用修改' }).click()
    }
    await expect(reminder).toContainText('固定测试花园')
    await expect(reminder).toContainText('2028-02-28 13:00')
    expect((await read()).preparations).toEqual(original)
  })
}

test('两个窗口同时新增准备事项，保留输入，重新读取后不会覆盖另一窗口', async ({ page, context, localApp, read }) => {
  await page.goto('/')
  await open(page)
  const dialog = list(page)
  await dialog.getByRole('button', { name: '添加准备事项' }).click()
  await dialog.getByLabel('准备事项', { exact: true }).fill('甲窗口的事项')
  const second = await context.newPage()
  await second.goto(localApp.url)
  await open(second)
  await add(second, '乙窗口的事项', 'day:1')
  await dialog.getByRole('button', { name: '存入草稿' }).click()
  await expect(dialog.getByRole('alert')).toContainText('会话已被更新')
  await dialog.getByRole('button', { name: '重新读取会话' }).click()
  await expect(dialog.getByLabel('准备事项', { exact: true })).toHaveValue('甲窗口的事项')
  await dialog.getByRole('button', { name: '存入草稿' }).click()
  await expect(row(page, '甲窗口的事项')).toBeVisible()
  expect((await read()).draftPreparations?.map(item => item.name)).toEqual(['乙窗口的事项', '甲窗口的事项'])
  await row(second, '乙窗口的事项').getByRole('button', { name: '编辑准备事项' }).click()
  await list(second).getByLabel('准备事项', { exact: true }).fill('乙窗口的修改')
  await row(page, '乙窗口的事项').getByRole('button', { name: '标记完成' }).click()
  await expect(row(page, '乙窗口的事项')).toContainText('已完成')
  await list(second).getByRole('button', { name: '保存到草稿' }).click()
  await list(second).getByRole('button', { name: '重新读取会话' }).click()
  await expect(list(second).getByRole('alert')).toContainText('已在别处修改')
  await expect(list(second).getByLabel('准备事项', { exact: true })).toHaveValue('乙窗口的修改')
  await expect(list(second).getByRole('button', { name: '保存到草稿' })).toBeDisabled()
  expect((await read()).draftPreparations?.[0]).toMatchObject({ name: '乙窗口的事项', completed: true })
})

test('最小桌面窗口同时显示准备和订票提醒，同名事项分别办理', async ({ page, localApp, read }) => {
  const data = await read()
  const [doc] = await localApp.request('/conversations')
  const url = '/conversations/' + doc.id
  const rule = { enabled: true, amount: 1, unit: 'days', time: '20:00' }
  const common = { id: randomUUID(), name: '办理入场', reminder: rule, activityId: '博物馆' }
  const staged = await localApp.request(url, 'PUT', {
    expected_revision: doc.revision, title: doc.title,
    data: { ...data, draft: data.days, draftBookingActions: [common], draftPreparations: [{ ...common, completed: false }] },
  })
  await localApp.request(url + '/trip/apply', 'POST', { expected_revision: staged.revision })
  await page.setViewportSize({ width: 960, height: 640 })
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  const alerts = page.locator('.home-bookings').getByRole('button', { name: /办理入场/ })
  await expect(alerts).toHaveCount(2)
  const ticket = page.locator('.booking-overview')
  await expect(ticket).toBeVisible()
  await expect(trigger(page)).toBeInViewport()
  expect(await page.locator('.activities').evaluate(node => node.clientHeight)).toBeGreaterThanOrEqual(96)
  await expect(page.locator('.restore-trip-button')).toBeInViewport({ ratio: 1 })
  await page.locator('.restore-trip-button').click({ trial: true })
  expect(await ticket.evaluate(node => node.clientWidth)).toBeGreaterThan(80)
  expect(await trigger(page).evaluate(node => node.parentElement!.scrollWidth <= node.parentElement!.clientWidth + 1)).toBe(true)
  await alerts.filter({ hasText: '· 准备清单 ·' }).click()
  await row(page, '办理入场').getByRole('button', { name: '标记完成' }).click()
  await list(page).getByRole('button', { name: '应用修改' }).click()
  await expect(alerts).toHaveCount(1)
  await alerts.click()
  await expect(page.getByRole('dialog', { name: /预约提醒/ })).toBeVisible()
  const saved = await read()
  expect(saved.preparations?.[0].completed).toBe(true)
  expect(saved.bookingActions?.[0].completedAt).toBeUndefined()
})

test('活动提醒按活动时刻倒推，移入候选暂停，删除候选前显示影响', async ({ page, read }) => {
  await page.goto('/')
  await open(page)
  await add(page, '准备门禁卡', 'activity:公园', true)
  await list(page).getByRole('button', { name: '应用修改' }).click()
  const reminder = page.locator('.home-bookings').getByRole('button', { name: /准备门禁卡/ })
  await expect(reminder).toContainText('2028-02-28 12:00')
  await page.getByRole('button', { name: '编辑当天行程' }).click()
  await page.locator('#park-trip-activity-公园').click()
  await expect(page.locator('#park-trip-activity-公园')).toHaveCount(0)
  await page.getByRole('dialog', { name: '编辑当天行程' }).getByRole('button', { name: /^准备清单/ }).click()
  await expect(row(page, '准备门禁卡')).toContainText('候选 · 公园')
  await expect(row(page, '准备门禁卡')).toContainText('提醒暂停')
  await list(page).getByRole('button', { name: '应用修改' }).click()
  await expect(reminder).toHaveCount(0)
  await page.getByRole('button', { name: '候选', exact: true }).click()
  await page.locator('#delete-trip-candidate-公园').click()
  await expect(page.getByText(/关联的 1 项准备事项会保留/)).toBeVisible()
  await page.getByRole('button', { name: '确认从候选删除' }).click()
  await expect(page.locator('.candidate-list > li')).toHaveCount(0)
  await page.getByRole('dialog').getByRole('button', { name: '应用修改' }).click()
  await open(page)
  await expect(row(page, '准备门禁卡')).toContainText('原安排已移除')
  await row(page, '准备门禁卡').getByRole('button', { name: '编辑准备事项' }).click()
  await list(page).getByLabel('关联范围').selectOption('day:2')
  await list(page).getByRole('button', { name: '保存到草稿' }).click()
  await list(page).getByRole('button', { name: '应用修改' }).click()
  await expect(reminder).toContainText('2028-02-29 20:00')
  expect((await read()).preparations?.[0].activityId).toBeUndefined()
})
