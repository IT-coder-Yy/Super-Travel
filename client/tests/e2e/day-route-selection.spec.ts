import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import type { TripDay, WorkspaceData } from '../../src/types'
import { test, expect, type LocalApp } from '../fixtures/local-app'

test.use({ reducedMotion: 'reduce' })

function fixtureDay(day: number, count: number): TripDay {
  return { day, title: '测试日', subtitle: '离线行程', activities: Array.from({ length: count }, (_, i) => {
    const id = `d${day}-${i}`, name = `第${i + 1}站${'离线测试公园'.repeat(5)}`
    return { id, title: name, time: String(8 + i).padStart(2, '0') + ':00', duration: '约 30 分钟', description: '旧备注', x: 0, y: 0,
      place: { id: 'baidu:' + id, name, address: '', provider: 'baidu', latitude: 30, longitude: 120 + i / 100, coordinateSystem: 'wgs84',
        sourceLocation: { latitude: 30, longitude: 120 + i / 100, coordinateSystem: 'bd09ll' } } }
  }) }
}

async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeEnabled()
  const controls = page.locator('button, input, textarea, select, summary, a[href], [tabindex]')
  for (let i = 0; i < await controls.count() + 2 && !await target.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press('Tab')
  }
  await expect(target).toBeFocused()
  await expect(target).toBeInViewport()
}

async function pressButton(page: Page, name: string) {
  await tabTo(page, page.getByRole('button', { name, exact: true }))
  await page.keyboard.press('Enter')
}

async function openEditor(page: Page, localApp: LocalApp, days: TripDay[], extras: Pick<WorkspaceData, 'favorites' | 'candidates'> & { draft?: TripDay[] } = { favorites: [] }) {
  await localApp.request('/test-fixture/routes', 'POST', { profile: 'options' })
  const doc = await localApp.request('/conversations', 'POST', { title: '单日活动选择', data: {
    schema: 1, days: [], draft: null, selectedDay: 1, messages: [], favorites: [],
  } })
  Object.assign(doc.data, extras, { days, trip: { destination: '杭州', summary: '离线行程', generatedAt: new Date().toISOString(), transportMode: 'transit' } })
  await writeFile(resolve(localApp.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc))
  await page.goto('/')
  await expect(page.getByRole('button', { name: '返回地图首页' })).toBeFocused()
  await pressButton(page, extras.draft ? '继续编辑草稿' : '编辑当天行程')
  return () => localApp.request('/conversations/' + doc.id)
}

test('预约留在草稿，可动勾选只在本次有效，三个窗口尺寸均可键盘操作', async ({ page, localApp }) => {
  const read = await openEditor(page, localApp, [fixtureDay(1, 8)])
  const entry = page.getByRole('button', { name: '选择可调整活动' })
  const panel = page.getByRole('dialog', { name: '选择可调整活动' })
  await page.getByLabel('预约固定', { exact: true }).nth(4).check()
  await page.getByLabel('备注', { exact: true }).nth(1).fill('尚未应用的备注')
  for (const [width, height] of [[1440, 960], [960, 640], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await entry.press('Enter')
    const choices = panel.getByRole('checkbox')
    await expect(choices.nth(1)).toBeFocused()
    const before = await read()
    expect(before.data.days[0].activities[4].fixedStart).toBeUndefined()
    expect(before.data.draft[0].activities[4].fixedStart).toBe(true)
    expect(before.data.draft[0].activities[1].description).toBe('尚未应用的备注')
    await expect(panel.locator('input:checked')).toHaveCount(0)
    for (const i of [0, 4, 7]) await expect(choices.nth(i)).toBeDisabled()
    await page.keyboard.press('Space')
    await choices.nth(5).check()
    await expect(panel.getByRole('status')).toContainText('至少勾选相邻两项')
    await choices.nth(1).focus()
    await page.keyboard.press('Tab')
    await expect(choices.nth(2)).toBeFocused()
    await page.keyboard.press('Space')
    await expect(panel.getByRole('status')).toContainText('已勾选 3 项')
    await expect(panel.getByRole('button', { name: '返回编辑' })).toBeInViewport()
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(entry).toBeFocused()
    expect(await read()).toEqual(before)
  }
  expect((await localApp.request('/test-fixture/state')).route_calls).toEqual([])
})

test('逐日说明数量、坐标、供应商和交通限制，过期手选方案也受保护', async ({ page, localApp }) => {
  const days = [2, 3, 9, 4, 4, 4, 4].map((count, i) => fixtureDay(i + 1, count))
  const mixed = days[3]!.activities[1]!.place!
  Object.assign(mixed, { id: 'amap:mixed', provider: 'amap' })
  mixed.sourceLocation!.coordinateSystem = 'gcj02'
  delete days[4]!.activities[1]!.place!.sourceLocation
  const explicit = days[5]!.activities
  explicit[1]!.incomingTransportOverride = { day: 6, fromActivityId: explicit[0]!.id, mode: 'transit' }
  const manual = days[6]!.activities
  manual[1]!.incomingRoute = { fromPlaceId: manual[0]!.place!.id, toPlaceId: manual[1]!.place!.id, mode: 'transit',
    provider: 'baidu', status: 'verified', selection: 'user', durationMinutes: 9, distanceMeters: 200, queriedAt: '2020-01-01T00:00:00Z' }
  await openEditor(page, localApp, days)
  const reasons = ['3～8', '没有相邻的两项', '3～8', '同一地图供应商', '地图原始坐标', '单独指定交通方式', '手选公交方案']
  const edit = page.getByRole('dialog', { name: '编辑当天行程' })
  const panel = page.getByRole('dialog', { name: '选择可调整活动' })
  for (const [i, reason] of reasons.entries()) {
    await edit.getByRole('button', { name: `第 ${i + 1} 天`, exact: true }).click()
    await edit.getByRole('button', { name: '选择可调整活动' }).click()
    await expect(panel.getByRole('status')).toContainText(reason)
    await expect(panel.locator('input:enabled')).toHaveCount(0)
    await expect(panel.getByRole('button', { name: '返回编辑' })).toBeFocused()
    await page.keyboard.press('Escape')
  }
  expect((await localApp.request('/test-fixture/state')).route_calls).toEqual([])
})

test('无效时间和费用留在输入框，保存冲突保留本地预约与备注', async ({ page, localApp }) => {
  const read = await openEditor(page, localApp, [fixtureDay(1, 4)])
  const entry = page.getByRole('button', { name: '选择可调整活动' })
  const time = page.getByLabel('时间', { exact: true }).first()
  await time.fill('08:07')
  await expect(entry).toBeDisabled()
  await expect(time).toHaveValue('08:07')
  await time.fill('08:00')
  const cost = page.getByLabel('活动费用（元）', { exact: true }).first()
  await cost.fill('1.234')
  await expect(entry).toBeDisabled()
  await expect(cost).toHaveValue('1.234')
  await cost.fill('0')
  await entry.click()
  await expect(page.getByRole('dialog', { name: '选择可调整活动' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  const before = await read()
  await localApp.request('/conversations/' + before.id, 'PUT', { title: before.title, data: before.data, expected_revision: before.revision })
  const note = page.getByLabel('备注', { exact: true }).first()
  await note.fill('窗口内的备注')
  await page.getByLabel('预约固定', { exact: true }).nth(1).check()
  await entry.click()
  await expect(page.getByRole('button', { name: '重新读取会话' })).toBeVisible()
  await page.getByRole('button', { name: '重新读取会话' }).click()
  await page.getByRole('button', { name: '保留本地输入' }).click()
  await expect(note).toHaveValue('窗口内的备注')
  await expect(page.getByLabel('预约固定', { exact: true }).nth(1)).toBeChecked()
  expect((await read()).data).toEqual(before.data)
})

test('切换历史会话后另一份行程仍可搜索加入候选', async ({ page, localApp }) => {
  const other = await localApp.request('/conversations', 'POST', { title: '乙行程', data: {
    schema: 1, days: [], draft: null, selectedDay: 1, messages: [], favorites: [],
  } })
  const read = await openEditor(page, localApp, [fixtureDay(1, 4)])
  // Reuse the activity IDs to verify that the conversation owns its validation errors.
  await writeFile(resolve(localApp.dataDir, 'conversations', other.id + '.json'), JSON.stringify({ ...other, data: (await read()).data }))
  await page.getByLabel('活动费用（元）', { exact: true }).first().fill('1.234')
  await expect(page.getByRole('button', { name: '选择可调整活动' })).toBeDisabled()
  await page.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await page.getByRole('button', { name: '历史旅行', exact: true }).click()
  await page.getByRole('button', { name: /乙行程/ }).click()
  await expect(page.locator('.trip-title')).toHaveText('乙行程')
  await page.getByRole('button', { name: '候选', exact: true }).click()
  const search = page.getByRole('button', { name: '搜索加入候选', exact: true })
  await expect(search).toBeEnabled()
  await search.click()
  await expect(page.getByRole('dialog', { name: '搜索加入候选' })).toBeVisible()
})

test('半输费用在切换日期后能用退格明确清空', async ({ page, localApp }) => {
  const read = await openEditor(page, localApp, [fixtureDay(1, 4), fixtureDay(2, 2)])
  const edit = page.getByRole('dialog', { name: '编辑当天行程' })
  const cost = edit.getByLabel('活动费用（元）', { exact: true }).first()
  const compare = edit.getByRole('button', { name: '选择可调整活动' })
  const apply = edit.getByRole('button', { name: '应用修改', exact: true })
  await cost.pressSequentially('1e')
  await expect(cost).toHaveAttribute('aria-invalid', 'true')
  await edit.getByRole('button', { name: '第 2 天', exact: true }).click()
  await expect(apply).toBeDisabled()
  await edit.getByRole('button', { name: '第 1 天', exact: true }).click()
  await expect(cost).toHaveValue('1e')
  await cost.press('End')
  await cost.press('Backspace')
  await expect(cost).toHaveValue('1')
  await cost.press('Backspace')
  await expect(cost).toHaveValue('')
  await expect(compare).toBeEnabled()
  await expect(apply).toBeEnabled()
  await cost.pressSequentially('1e')
  await edit.getByRole('button', { name: '清空费用', exact: true }).click()
  await expect(cost).toBeFocused()
  expect(await cost.evaluate((field: HTMLInputElement) => field.validity.badInput)).toBe(false)
  await expect(cost).toHaveValue('')
  await compare.click()
  await expect(page.getByRole('dialog', { name: '选择可调整活动', exact: true })).toBeVisible()
  expect((await read()).data.draft[0].activities[0].cost).toBeNull()
})

function comparisonDay() {
  const day = fixtureDay(1, 4)
  for (const [i, stop] of day.activities.entries()) {
    const longitude = 120 + [0, 3, 1, 4][i]! / 100
    stop.place!.longitude = stop.place!.sourceLocation!.longitude = longitude
    if (i > 0) stop.incomingRoute = { fromPlaceId: day.activities[i - 1]!.place!.id, toPlaceId: stop.place!.id,
      status: 'verified', mode: 'transit', provider: 'baidu', durationMinutes: [25, 20, 25][i - 1]!, distanceMeters: 400,
      queriedAt: new Date().toISOString() }
  }
  return day
}

test('主动比较才核查路线，三种窗口可用键盘阅读两序、接驳证据与差值', async ({ page, localApp }) => {
  const read = await openEditor(page, localApp, [comparisonDay()])
  const entry = page.getByRole('button', { name: '选择可调整活动' })
  const panel = page.getByRole('dialog', { name: '选择可调整活动' })
  for (const [width, height] of [[960, 640], [390, 844], [1440, 960]]) {
    await page.setViewportSize({ width, height })
    await entry.press('Enter')
    await expect(panel.getByRole('checkbox').nth(1)).toBeFocused()
    const before = await read()
    const requests = (await localApp.request('/test-fixture/state')).route_calls.length
    for (const key of ['Space', 'Tab', 'Space', 'Tab', 'Tab']) await page.keyboard.press(key)
    const compare = panel.getByRole('button', { name: '比较路线' })
    await expect(compare).toBeFocused()
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(requests)
    await page.keyboard.press('Enter')
    const result = panel.getByRole('region', { name: '比较结果' })
    await expect(result).toBeFocused()
    await expect(result.getByRole('heading', { name: '候选节省 40 分钟接驳。' })).toBeVisible()
    await expect(result.getByRole('heading', { name: '原安排 · 总接驳 70 分钟' })).toBeVisible()
    await expect(result.getByRole('heading', { name: '候选安排 · 总接驳 30 分钟' })).toBeVisible()
    const candidate = result.getByRole('list').nth(1).getByRole('listitem')
    await expect(candidate.nth(1)).toContainText('09:00–09:30 · 第3站')
    await expect(candidate.nth(2)).toContainText('10:00–10:30 · 第2站')
    await candidate.nth(1).locator('summary').press('Enter')
    await expect(candidate.nth(1).getByText(/百度地图 · 查询于/)).toBeVisible()
    await expect(panel.getByRole('button', { name: '返回编辑' })).toBeInViewport()
    expect(await panel.locator('.route-comparison-scroll').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(requests + 3)
    await panel.getByRole('checkbox').nth(1).uncheck()
    await expect(result).toHaveCount(0)
    await expect(compare).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(entry).toBeFocused()
    expect(await read()).toEqual(before)
  }
  await localApp.request('/test-fixture/routes', 'POST', { profile: 'quota' })
  await entry.click()
  const beforeFailure = await read()
  await panel.getByRole('checkbox').nth(1).check()
  await panel.getByRole('checkbox').nth(2).check()
  await panel.getByRole('button', { name: '比较路线' }).click()
  const failed = panel.getByRole('region', { name: '比较结果' })
  await expect(failed).toBeFocused()
  await expect(failed).toContainText('无法核验')
  await expect(failed.getByRole('list')).toHaveCount(0)
  await expect(panel.getByRole('button', { name: '保存到草稿' })).toHaveCount(0)
  expect(await read()).toEqual(beforeFailure)
})

async function holdResponse(page: Page, path = '**/trip/routes/day-preview*') {
  let release!: () => void
  let received!: (body: { option_id?: string }) => void
  let delivered!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const arrived = new Promise<{ option_id?: string }>(resolve => { received = resolve })
  const done = new Promise<void>(resolve => { delivered = resolve })
  await page.route(path, async route => {
    const response = await route.fetch()
    received(await response.json())
    await held
    await route.fulfill({ response }).catch(() => {})
    delivered()
  }, { times: 1 })
  return { arrived, release, done }
}

test('取消比较丢弃迟到响应，版本冲突时保留勾选并由用户决定重读', async ({ page, localApp }) => {
  const read = await openEditor(page, localApp, [comparisonDay()])
  const entry = page.getByRole('button', { name: '选择可调整活动' })
  const panel = page.getByRole('dialog', { name: '选择可调整活动' })
  await entry.click()
  const choices = panel.getByRole('checkbox')
  await choices.nth(1).check()
  await choices.nth(2).check()
  const before = await read()
  const held = await holdResponse(page)
  await panel.getByRole('button', { name: '比较路线' }).click()
  const { option_id } = await held.arrived
  expect(option_id).toBeTruthy()
  const cancelled = page.waitForResponse(response => response.url().includes('/trip/routes/day-cancel?'))
  await panel.getByRole('button', { name: '取消比较' }).click()
  expect((await cancelled).ok()).toBe(true)
  held.release()
  await held.done
  await expect(panel.getByRole('region', { name: '比较结果' })).toHaveText('已取消本次比较。')
  await expect(localApp.request('/conversations/' + before.id + '/trip/routes/day-select', 'POST',
    { expected_revision: before.revision, option_id })).rejects.toThrow(/day_preview_expired/)
  expect(await read()).toEqual(before)
  await localApp.request('/conversations/' + before.id, 'PUT', { title: before.title, expected_revision: before.revision, data: before.data })
  await panel.getByRole('button', { name: '比较路线' }).click()
  await panel.getByRole('button', { name: '重新读取会话' }).click()
  await panel.getByRole('button', { name: '保留本地输入' }).click()
  await expect(choices.nth(1)).toBeChecked()
  await expect(choices.nth(2)).toBeChecked()
  await panel.getByRole('button', { name: '重新读取会话' }).click()
  await panel.getByRole('button', { name: '确认重新读取会话' }).click()
  await expect(panel).toHaveCount(0)
  await expect(entry).toBeFocused()
  expect((await read()).data).toEqual(before.data)
})

test('比较中按 Esc 切到第二天后，第一天的迟到结果不会回填', async ({ page, localApp }) => {
  const read = await openEditor(page, localApp, [comparisonDay(), fixtureDay(2, 4)])
  const entry = page.getByRole('button', { name: '选择可调整活动' })
  const panel = page.getByRole('dialog', { name: '选择可调整活动' })
  await entry.click()
  for (const i of [1, 2]) await panel.getByRole('checkbox').nth(i).check()
  const held = await holdResponse(page)
  await panel.getByRole('button', { name: '比较路线' }).click()
  await held.arrived
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  await page.getByRole('button', { name: '第 2 天', exact: true }).click()
  await entry.click()
  await expect(panel).toBeVisible()
  await expect(panel.locator('input:checked')).toHaveCount(0)
  const before = await read()
  for (const i of [1, 2]) await panel.getByRole('checkbox').nth(i).check()
  await panel.getByRole('button', { name: '比较路线' }).click()
  const result = panel.getByRole('region', { name: '比较结果' })
  await expect(result).toContainText('本次未找到不同顺序')
  held.release()
  await held.done
  await expect(result).toContainText('本次新增路线核查 0 次')
  expect(await read()).toEqual(before)
})

async function openImproved(page: Page) {
  await pressButton(page, '选择可调整活动')
  const panel = page.getByRole('dialog', { name: '选择可调整活动' })
  await expect(panel.getByRole('checkbox').nth(1)).toBeFocused()
  for (const key of ['Space', 'Tab', 'Space']) await page.keyboard.press(key)
  await pressButton(page, '比较路线')
  await expect(panel.getByRole('button', { name: '保存到草稿' })).toBeEnabled()
  return panel
}

test('键盘确认只写一次草稿，保存期间锁住窗口，应用后才更新正式行程', async ({ page, localApp }) => {
  const read = await openEditor(page, localApp, [comparisonDay()])
  const panel = await openImproved(page)
  const before = await read()
  const save = panel.getByRole('button', { name: '保存到草稿' })
  const back = panel.getByRole('button', { name: '返回编辑' })
  for (const [width, height] of [[1440, 960], [960, 640], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await expect(back).toBeInViewport()
    await expect(save).toBeInViewport()
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await back.focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await expect(save).toBeFocused()
  }
  const held = await holdResponse(page, '**/trip/routes/day-select')
  let writes = 0
  page.on('request', req => { if (req.url().endsWith('/trip/routes/day-select')) writes++ })
  await page.keyboard.press('Enter')
  await held.arrived
  await expect(panel.getByRole('button', { name: '正在保存…' })).toBeDisabled()
  await expect(back).toBeDisabled()
  await expect(panel.getByRole('button', { name: '关闭窗口' })).toBeDisabled()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
  await expect(panel).toBeVisible()
  held.release()
  await held.done
  await expect(page.getByRole('button', { name: '选择可调整活动' })).toBeFocused()
  const saved = await read()
  expect(writes).toBe(1)
  expect(saved.revision).toBe(before.revision + 1)
  expect(saved.data.days).toEqual(before.data.days)
  expect(saved.data.draft[0].activities.map((item: { id: string }) => item.id)).toEqual(['d1-0', 'd1-2', 'd1-1', 'd1-3'])
  await page.getByRole('button', { name: '应用修改' }).click()
  await expect(page.getByRole('dialog', { name: '编辑当天行程' })).toHaveCount(0)
  expect((await read()).data.days).toEqual(saved.data.draft)
  expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(3)
})

test('另一窗口重比后旧结果失效；明确写盘失败可保留候选并重试', async ({ page, localApp }) => {
  const read = await openEditor(page, localApp, [comparisonDay()])
  const panel = await openImproved(page)
  const before = await read()
  await localApp.request('/conversations/' + before.id + '/trip/routes/day-preview', 'POST',
    { expected_revision: before.revision, day: 1, activity_ids: ['d1-1', 'd1-2'] })
  const save = panel.getByRole('button', { name: '保存到草稿' })
  const result = panel.getByRole('region', { name: '比较结果' })
  await save.click()
  await expect(result).toBeFocused()
  await expect(result).toContainText('已失效')
  await expect(save).toHaveCount(0)
  await expect(panel.locator('input:checked')).toHaveCount(2)
  expect(await read()).toEqual(before)
  await panel.getByRole('button', { name: '比较路线' }).click()
  await expect(save).toBeEnabled()
  const calls = (await localApp.request('/test-fixture/state')).route_calls
  await page.route('**/trip/routes/day-select', route => route.fulfill({ status: 503,
    json: { detail: { code: 'save_failed', message: '测试写盘失败' } } }), { times: 1 })
  await save.click()
  await expect(result).toBeFocused()
  await expect(result).toContainText('测试写盘失败')
  expect(await read()).toEqual(before)
  await save.click()
  await expect(page.getByRole('button', { name: '选择可调整活动' })).toBeFocused()
  expect((await read()).revision).toBe(before.revision + 1)
  expect((await localApp.request('/test-fixture/state')).route_calls).toEqual(calls)
})

for (const [width, height] of [[1440, 960], [960, 640], [390, 844]]) {
  test(`混合行程键盘操作 ${width}×${height}：冲突返回、重开草稿、应用、导出和恢复`, async ({ page, localApp }) => {
    test.setTimeout(90_000)
    await page.setViewportSize({ width, height })
    const first = comparisonDay(), second = structuredClone(first)
    second.day = 2
    second.activities.forEach((visit, i) => { visit.id = 'd2-' + i })
    const manual = second.activities[1]!
    manual.incomingTransportOverride = { day: 2, fromActivityId: second.activities[0]!.id, mode: 'transit' }
    manual.incomingRoute!.selection = 'user'
    manual.description = '第二天同一地点的独立备注'
    const free = first.activities[0]!, paid = first.activities[1]!
    free.cost = { amountFen: 0, currency: 'CNY', source: 'user' }
    paid.cost = { ...free.cost, amountFen: 1234 }
    const read = await openEditor(page, localApp, [first, second], { favorites: [paid.id, manual.id, 'pending'],
      candidates: [{ id: 'pending', place: free.place!, title: free.title, duration: free.duration, destination: '杭州', description: '候选私有备注' }] })
    const entry = page.getByRole('button', { name: '选择可调整活动', exact: true })
    await pressButton(page, '第 2 天')
    await pressButton(page, '选择可调整活动')
    const panel = page.getByRole('dialog', { name: '选择可调整活动' })
    await expect(panel.getByRole('status')).toContainText('单独指定交通方式')
    await page.keyboard.press('Escape')
    await expect(entry).toBeFocused()
    await pressButton(page, '第 1 天')
    await openImproved(page)
    const before = await read()
    const otherWindow = structuredClone(before.data)
    otherWindow.draft[0].activities[1].description = '另一个窗口刚保存的备注'
    const newer = await localApp.request('/conversations/' + before.id, 'PUT',
      { title: before.title, expected_revision: before.revision, data: otherWindow })
    await pressButton(page, '保存到草稿')
    await expect(panel.getByRole('button', { name: '重新读取会话', exact: true })).toBeFocused()
    await pressButton(page, '重新读取会话')
    await pressButton(page, '保留本地输入')
    await expect(panel.locator('input:checked')).toHaveCount(2)
    await expect(panel.getByRole('button', { name: '保存到草稿' })).toHaveCount(0)
    await pressButton(page, '重新读取会话')
    await pressButton(page, '确认重新读取会话')
    await expect(entry).toBeFocused()
    await expect(page.getByLabel('备注', { exact: true }).nth(1)).toHaveValue('另一个窗口刚保存的备注')
    expect(await read()).toEqual(newer)

    await openImproved(page)
    await pressButton(page, '保存到草稿')
    await expect(entry).toBeFocused()
    const saved = await read()
    expect(saved.data.days).toEqual(before.data.days)
    expect(saved.data.draft[1]).toEqual(second)
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(6)
    await localApp.restart()
    await page.reload()
    await expect(page.getByRole('button', { name: '返回地图首页' })).toBeFocused()
    await pressButton(page, '继续编辑草稿')
    expect(await read()).toEqual(saved)
    await expect(page.getByLabel('备注', { exact: true }).nth(2)).toHaveValue('另一个窗口刚保存的备注')
    await pressButton(page, '应用修改')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const applied = await read()
    expect(applied.data.days).toEqual(saved.data.draft)
    expect(applied.data.previousTrip.days).toEqual(before.data.days)
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(0)
    await localApp.restart()
    await page.reload()
    await expect(page.getByRole('button', { name: '返回地图首页' })).toBeFocused()
    await expect(page.getByRole('button', { name: '恢复上一版行程' })).toBeEnabled()
    expect(await read()).toEqual(applied)

    for (const format of ['Markdown', 'PDF']) {
      await pressButton(page, '导出行程')
      if (format === 'PDF') {
        const select = page.getByLabel('导出格式', { exact: true })
        await tabTo(page, select)
        await page.keyboard.press('End')
        await expect(select).toHaveValue('pdf')
      }
      await pressButton(page, '预览正式行程')
      const preview = page.getByLabel(format === 'PDF' ? 'PDF 内容预览' : 'Markdown 预览', { exact: true })
      // A restarted backend loads the PDF fonts on its first export. Match the export request deadline.
      await expect(preview).toBeFocused({ timeout: 15_000 })
      const text = (await preview.textContent())!.replaceAll('\\:', ':')
      expect(text).toContain('09:00 · ' + first.activities[2]!.title)
      expect(text).toContain('10:00 · ' + paid.title)
      expect(text).toContain('另一个窗口刚保存的备注')
      expect(text).toContain('用户选用方案')
      expect(text).not.toContain('候选私有备注')
      const waiting = page.waitForEvent('download')
      await pressButton(page, '保存 ' + format)
      const file = await waiting
      expect(await file.failure()).toBeNull()
      expect(file.suggestedFilename()).toBe('杭州-行程.' + (format === 'PDF' ? 'pdf' : 'md'))
      await page.keyboard.press('Escape')
      await expect(page.getByRole('button', { name: '导出行程', exact: true })).toBeFocused()
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await pressButton(page, '恢复上一版行程')
    await expect.poll(async () => (await read()).data.days).toEqual(before.data.days)
    const restored = await read()
    for (const key of ['candidates', 'favorites']) {
      expect(applied.data[key]).toEqual(before.data[key])
      expect(restored.data[key]).toEqual(before.data[key])
    }
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(0)
  })
}

async function rereadRouteNotice(page: Page, panel: Locator) {
  await panel.getByRole('button', { name: '重新读取会话', exact: true }).click()
  await panel.getByRole('button', { name: '确认重新读取会话' }).click()
  const notice = page.locator('.toast')
  await expect(notice).toContainText('已核对')
  await expect(notice).toBeInViewport({ ratio: 1 })
  return notice.innerText()
}

for (const [failure, alreadyFormal] of [
  ['未发出', false], ['已保存后断线', false], ['已保存后网关报错', false], ['回执的草稿查询时间不符', false],
  ['未发出', true], ['已保存后断线', true],
] as const) {
  test(`确认应答异常（${failure}），正式行程${alreadyFormal ? '原本相同' : '原本不同'}时分别核对草稿和正式行程`, async ({ page, localApp }) => {
    const persisted = failure !== '未发出'
    const slow = comparisonDay(), formal = structuredClone(slow)
    if (alreadyFormal) {
      await page.setViewportSize({ width: 390, height: 844 })
      formal.activities = [0, 2, 1, 3].map(i => formal.activities[i]!)
      formal.activities.forEach((stop, i) => {
        stop.time = slow.activities[i]!.time
        if (i > 0) Object.assign(stop.incomingRoute!, { fromPlaceId: formal.activities[i - 1]!.place!.id, durationMinutes: 10 })
      })
    }
    const read = await openEditor(page, localApp, [formal], { favorites: [], draft: [slow] })
    const panel = await openImproved(page)
    const before = await read()
    let writes = 0
    await page.route('**/trip/routes/day-select', async route => {
      writes++
      if (!persisted) return route.abort('failed')
      const reply = await route.fetch()
      expect(reply.ok()).toBe(true)
      if (failure === '回执的草稿查询时间不符') {
        const ack = await reply.json()
        ack.data.draft[0].activities[1].incomingRoute.queriedAt = '2000-01-01T00:00:00Z'
        return route.fulfill({ json: ack })
      }
      if (failure === '已保存后网关报错') return route.fulfill({ status: 502, body: 'Bad Gateway' })
      return route.abort('failed')
    })
    await panel.getByRole('button', { name: '保存到草稿' }).click()
    await expect(panel.getByRole('alert')).toContainText('保存结果尚未确认')
    await expect(panel.getByRole('button', { name: '保存到草稿' })).toHaveCount(0)
    const notice = await rereadRouteNotice(page, panel)
    const actual = await read()
    expect(actual.revision).toBe(before.revision + Number(persisted))
    expect(actual.data.days).toEqual(before.data.days)
    expect(actual.data.draft[0].activities[1].id).toBe(persisted ? 'd1-2' : 'd1-1')
    expect(writes).toBe(1)
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(alreadyFormal ? 0 : 3)
    if (alreadyFormal && !persisted) {
      await page.getByRole('button', { name: '应用修改', exact: true }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      expect((await read()).data.days).toEqual(before.data.draft)
    }
    expect(notice).toContain(persisted ? '当前草稿已采用候选路线' : '当前草稿未采用候选路线')
    expect(notice).toContain(alreadyFormal ? '正式行程与候选路线一致' : '正式行程与候选路线不同')
  })
}

for (const [evidence, busChange] of [
  ['复用原路线', null], ['只刷新查询时间', null], ['刷新后耗时和距离改变', null],
  ['只换公交线路', { lineName: '27路' }], ['只换上车站', { departureStop: '公园东站' }], ['只换下车站', { arrivalStop: '博物馆西站' }],
] as const) {
  test(`断线后另一窗口应用草稿（${evidence}），重读核对正式路线`, async ({ page, localApp }) => {
    const read = await openEditor(page, localApp, [comparisonDay()])
    const bus = { mode: 'bus', lineName: '7路', departureStop: '公园站', arrivalStop: '博物馆站' }
    const setBus = ({ lineName, departureStop, arrivalStop }: typeof bus) =>
      localApp.request('/test-fixture/routes', 'POST', { profile: 'options', steps: [
        [{ type: 5 }], [{ type: 3, vehicle: { type: 0, name: lineName, start_name: departureStop, end_name: arrivalStop } }],
      ] })
    await setBus(bus)
    const panel = await openImproved(page)
    let writes = 0
    await page.route('**/trip/routes/day-select', async route => {
      writes++
      expect((await route.fetch()).ok()).toBe(true)
      await route.abort('failed')
    })
    await panel.getByRole('button', { name: '保存到草稿' }).click()
    await expect(panel.getByRole('alert')).toContainText('保存结果尚未确认')
    const saved = await read()
    const refresh = evidence !== '复用原路线'
    const metricsChanged = evidence === '刷新后耗时和距离改变'
    if (refresh) {
      // Cross the 24-hour cache boundary for just one leg before the second window applies.
      const expired = structuredClone(saved)
      expired.data.draft[0].activities[1].incomingRoute.queriedAt = new Date(Date.now() - (24 * 60 * 60 + 1) * 1000).toISOString()
      await writeFile(resolve(localApp.dataDir, 'conversations', saved.id + '.json'), JSON.stringify(expired))
      if (metricsChanged) await localApp.request('/test-fixture/routes', 'POST', { profile: 'normal' })
      if (busChange) await setBus({ ...bus, ...busChange })
    }
    const calls = (await localApp.request('/test-fixture/state')).route_calls.length
    const other = await page.context().newPage()
    await other.goto(localApp.url)
    await other.getByRole('button', { name: '继续编辑草稿', exact: true }).click()
    await other.getByRole('button', { name: '应用修改', exact: true }).click()
    await expect(other.getByRole('dialog')).toHaveCount(0)
    await other.close()
    const applied = await read()
    expect(applied.revision).toBe(saved.revision + 1)
    expect(applied.data.draft).toBeNull()
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(calls + Number(refresh))
    const expected = structuredClone(saved.data.draft)
    const beforeLeg = expected[0].activities[1].incomingRoute, afterLeg = applied.data.days[0].activities[1].incomingRoute
    if (refresh) {
      expect(Date.parse(afterLeg.queriedAt)).toBeGreaterThan(Date.parse(beforeLeg.queriedAt))
      beforeLeg.queriedAt = afterLeg.queriedAt
    }
    if (busChange) {
      expect(beforeLeg).toMatchObject({ durationMinutes: 10, distanceMeters: 1000, transit: { segments: [{ mode: 'walking' }, bus] } })
      Object.assign(beforeLeg.transit.segments[1], busChange)
    }
    if (metricsChanged) {
      expect(afterLeg.durationMinutes).not.toBe(beforeLeg.durationMinutes)
      expect(afterLeg.distanceMeters).not.toBe(beforeLeg.distanceMeters)
    } else expect(applied.data.days).toEqual(expected)
    const notice = await rereadRouteNotice(page, panel)
    expect(await read()).toEqual(applied)
    expect(writes).toBe(1)
    expect(notice).toContain(metricsChanged || busChange ? '正式行程与候选路线不同' : '正式行程与候选路线一致')
    expect(notice).toContain('当前没有待应用的行程草稿')
  })
}
