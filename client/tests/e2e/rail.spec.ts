import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Page } from '@playwright/test'
import type { Conversation } from '../../src/types'
import { expect, mockDesktopClose, test, type DesktopWindow, type LocalApp } from '../fixtures/local-app'

test.use({ reducedMotion: 'reduce', timezoneId: 'America/Los_Angeles' })

async function open(page: Page, app: LocalApp) {
  await app.reset()
  const doc: Conversation = await app.request('/conversations', 'POST', {
    title: '往返交通离线测试', data: { schema: 1, days: [], draft: null, selectedDay: 1, messages: [], favorites: [] },
  })
  doc.data.trip = { destination: '杭州', summary: '两日游', generatedAt: '2026-12-01T00:00:00Z' }
  doc.data.days = [1, 2].map(day => ({
    day, title: '杭州', subtitle: '测试行程', activities: [{
      id: 'stop-' + day, title: '湖畔公园', time: day === 1 ? '09:00' : '15:30', duration: '约 60 分钟', description: '测试地点', x: 0, y: 0,
      place: { id: 'baidu:stop-' + day, name: '湖畔公园', address: '杭州', provider: 'baidu', coordinateSystem: 'wgs84', latitude: 30.2, longitude: 120.1 },
    }],
  }))
  await writeFile(resolve(app.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc), 'utf8')
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await page.getByRole('button', { name: '编辑当天行程' }).click()
  await page.getByRole('button', { name: '查询往返交通' }).click()
  await expect(page.getByRole('dialog', { name: '往返交通' })).toBeVisible()
  return () => app.request('/conversations/' + doc.id) as Promise<Conversation>
}

async function search(page: Page, origin = '南京') {
  await page.getByLabel('出发城市或车站').fill(origin)
  await expect(page.getByRole('button', { name: '查询往返直达' })).toBeDisabled()
  await page.getByLabel('去程日期').fill('2099-01-01')
  await expect(page.getByLabel('返程日期', { exact: false })).toHaveValue('2099-01-02')
  await page.getByRole('button', { name: '查询往返直达' }).click()
}

test('旧版 WebView 没有 AbortSignal.any 也能发起查询并显示车次', async ({ page, localApp }) => {
  await page.addInitScript(() => Object.defineProperty(AbortSignal, 'any', { value: undefined }))
  await open(page, localApp)
  await page.getByRole('button', { name: '复制出处', exact: true }).press('Shift+Tab')
  await expect(page.getByRole('link', { name: '12306 官网' })).toBeFocused()
  await search(page)
  await expect(page.getByRole('radio', { name: /G101/ })).toBeVisible()
  await expect(page.locator('.rail-editor [role=alert]')).toHaveCount(0)
})

test('去返分别选车次，正式版隔离、重启和上一版恢复', async ({ page, localApp }) => {
  const read = await open(page, localApp)
  await search(page)
  await page.getByRole('radio', { name: /G101/ }).check()
  await page.getByRole('radio', { name: /G102/ }).check()
  await expect(page.getByText(/G103/).first()).toBeVisible()
  await page.getByRole('button', { name: '保存班次到草稿' }).click()
  await expect(page.getByRole('button', { name: '修改往返交通' })).toBeVisible()
  const draft = await read()
  expect(draft.data.trip!.rail).toBeUndefined()
  expect(draft.data.draftTrip!.rail!.inbound[0].number).toBe('G102')
  await page.getByRole('button', { name: '应用修改' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => (await read()).data.trip!.rail).toEqual(draft.data.draftTrip!.rail)
  await expect(page.getByLabel('去程列车')).toContainText('08:30')
  await expect(page.getByLabel('去程列车')).toContainText('¥116.00')
  await localApp.restart()
  await page.reload()
  await expect(page.getByLabel('去程列车')).toContainText('G101')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  const doc = await read()
  expect(doc.data.trip!.rail).toEqual(draft.data.draftTrip!.rail)
  const exported = await localApp.request('/conversations/' + doc.id + '/trip/export', 'POST', { expected_revision: doc.revision })
  expect(exported.markdown).toContain('G102')
  await page.getByRole('button', { name: '恢复上一版行程' }).click()
  await expect(page.getByLabel('去程列车')).toHaveCount(0)
  expect((await read()).data.trip!.rail).toBeUndefined()
})

async function saveOutbound(page: Page, localApp: LocalApp) {
  const read = await open(page, localApp)
  await search(page)
  await page.getByRole('radio', { name: /G101/ }).check()
  await page.getByRole('button', { name: '保存班次到草稿' }).click()
  await expect(page.getByRole('button', { name: '修改往返交通' })).toBeVisible()
  return read
}

test('保存车次后立即改期并放弃，只提交一次专用撤销，保留未保存的收藏和日期选择', async ({ page, localApp }) => {
  const read = await saveOutbound(page, localApp)
  const before = await read()
  await page.getByRole('button', { name: '关闭窗口' }).click()
  await page.getByRole('button', { name: '收藏地点', exact: true }).click()
  await page.getByRole('button', { name: '继续编辑草稿' }).click()
  await page.locator('.editor-day-tabs').getByRole('button', { name: '第 2 天' }).click()
  const response = page.waitForResponse(r => r.request().method() === 'PUT' || r.url().endsWith('/trip/discard'))
  await page.locator('#departure-date').fill('2099-01-05')
  await page.getByRole('button', { name: '放弃修改' }).press('Enter')
  const discarded = await response
  expect(discarded.url()).toMatch(/\/trip\/discard$/)
  expect(discarded.status()).toBe(200)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => (await read()).data).toMatchObject({
    trip: before.data.trip, days: before.data.days, draft: null, draftTrip: null, favorites: ['stop-1'], selectedDay: 2,
  })
})

test('改期自动保存期间放弃并关窗，遇到其他窗口修改会保留窗口和最新草稿', async ({ page, localApp }) => {
  await mockDesktopClose(page, localApp.connection)
  const read = await saveOutbound(page, localApp)
  const before = await read()
  const path = '/conversations/' + before.id
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api' + path, async route => {
    const response = await route.fetch()
    await held
    await route.fulfill({ response })
  }, { times: 1 })
  await page.locator('#departure-date').fill('2099-01-05')
  await expect.poll(async () => (await read()).data.draftTrip?.departureDate).toBe('2099-01-05')
  const newer = await read()
  newer.data.draft![0].activities[0].description = '其他窗口的修改'
  const saved = await localApp.request(path, 'PUT', { title: newer.title, expected_revision: newer.revision, data: newer.data })
  const discard = page.getByRole('button', { name: '放弃修改' })
  await discard.press('Enter')
  try {
    await expect(discard).toBeDisabled()
    await page.evaluate(() => { void (window as DesktopWindow).requestClose() })
  } finally { release() }
  await expect(page.getByRole('button', { name: '重新读取会话' })).toBeVisible()
  await expect(page.locator('body')).toHaveAttribute('data-destroyed', '0')
  expect(await read()).toEqual(saved)
})

test('先选去程，再补返程时保留原去程及其查询时间', async ({ page, localApp }) => {
  const read = await saveOutbound(page, localApp)
  await page.getByRole('button', { name: '应用修改' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const first = (await read()).data.trip!.rail!
  expect(first.inbound).toHaveLength(0)
  await page.getByRole('button', { name: '编辑当天行程' }).click()
  await page.getByRole('button', { name: '修改往返交通' }).click()
  await page.getByRole('button', { name: '查询往返直达' }).click()
  await expect(page.getByRole('radio', { name: /保留原去程 G101/ })).toBeChecked()
  await page.getByRole('radio', { name: /G102/ }).check()
  await page.getByRole('button', { name: '保存班次到草稿' }).click()
  await page.getByRole('button', { name: '应用修改' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const second = (await read()).data.trip!.rail!
  expect(second.outbound).toEqual(first.outbound)
  expect(second.queriedAt.outbound).toBe(first.queriedAt.outbound)
  expect(second.inbound[0].number).toBe('G102')
})

test('无票与未核实分开说明，冲突只能留在草稿，重新查询并移除', async ({ page, localApp }) => {
  const read = await open(page, localApp)
  await search(page, '无票')
  await expect(page.getByText(/暂无余票/)).toBeVisible()
  await expect(page.getByText(/暂时无法核实余票/)).toBeVisible()
  await expect(page.getByRole('button', { name: '保存班次到草稿' })).toBeDisabled()
  await page.getByLabel('出发城市或车站').fill('南京')
  await page.getByRole('button', { name: '查询往返直达' }).click()
  await page.getByRole('radio', { name: /G103/ }).check()
  await page.getByRole('button', { name: '保存班次到草稿' }).click()
  await expect(page.getByRole('button', { name: '应用修改' })).toBeDisabled()
  await expect(page.getByRole('alert').filter({ hasText: '10:30' })).toBeVisible()
  await page.getByRole('button', { name: '修改往返交通' }).click()
  await page.getByText(/已选班次/).click()
  await page.getByRole('button', { name: '从草稿移除往返交通' }).click()
  await expect(page.getByRole('button', { name: '应用修改' })).toBeEnabled()
  expect((await read()).data.draftTrip!.rail).toBeUndefined()
})

test('小窗口选车、改期后旧车次不能直接应用，未保存的改期可撤销', async ({ page, localApp }) => {
  const read = await open(page, localApp)
  await page.setViewportSize({ width: 375, height: 667 })
  await search(page)
  await page.getByRole('radio', { name: /G101/ }).check()
  await page.getByRole('radio', { name: /G102/ }).check()
  for (const selector of ['dialog', '.route-comparison-scroll', '.rail-fields']) {
    expect(await page.locator(selector).first().evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }
  await page.getByRole('button', { name: '保存班次到草稿' }).click()
  await page.getByRole('button', { name: '应用修改' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.setViewportSize({ width: 960, height: 640 })
  await page.getByRole('button', { name: '编辑当天行程' }).click()
  await page.locator('#departure-date').fill('2099-01-05')
  await expect(page.getByRole('alert').filter({ hasText: '重新查询或移除往返交通' })).toBeVisible()
  await expect(page.getByRole('button', { name: '应用修改' })).toBeDisabled()
  await page.getByRole('button', { name: '放弃修改' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect((await read()).data.trip!.departureDate).toBe('2099-01-01')
})

test('去程航班和返程大巴分次保存，重启后保留来源和时间，正式导出不混入铁路', async ({ page, localApp }) => {
  const read = await open(page, localApp)
  const pick = (name: string) => page.getByRole('radio', { name, exact: true }).check()
  await page.getByText('发车时段和中转站').click()
  await page.getByLabel('中转城市或车站').fill('上海')
  await pick('航班')
  await expect(page.getByLabel('中转城市或车站')).toHaveCount(0)
  await expect(page.getByRole('link', { name: '12306 官网' })).toHaveCount(0)
  await page.getByLabel('出发城市', { exact: true }).fill('南京')
  await expect(page.getByRole('button', { name: '查询往返航班' })).toBeDisabled()
  await page.getByLabel('去程日期').fill('2099-01-01')
  await page.getByRole('button', { name: '查询往返航班' }).click()
  await page.getByRole('radio', { name: /SC101.*离线航班/ }).check()
  await page.getByRole('button', { name: '保存班次到草稿' }).click()
  await page.getByRole('button', { name: '修改往返交通' }).click()
  const first = (await read()).data.draftTrip!.rail!
  expect(first.inbound).toEqual([])
  await pick('大巴')
  await page.getByRole('button', { name: '查询往返大巴' }).click()
  await expect(page.getByRole('radio', { name: /保留原去程 航班 SC101/ })).toBeChecked()
  await page.getByRole('radio', { name: /B102.*离线客运/ }).check()
  await page.getByRole('button', { name: '保存班次到草稿' }).click()
  await expect(page.getByRole('button', { name: '应用修改' })).toBeEnabled()
  expect((await read()).data.trip!.rail).toBeUndefined()
  await page.getByRole('button', { name: '应用修改' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await localApp.restart()
  await page.reload()
  await expect(page.getByLabel('去程航班')).toContainText('¥529.00')
  await page.getByRole('tab', { name: '第 2 天' }).click()
  await expect(page.getByLabel('返程大巴')).toContainText('离线客运')
  await expect.poll(async () => (await read()).data.selectedDay).toBe(2)
  const doc = await read()
  expect(doc.data.trip!.rail!.outbound).toEqual(first.outbound)
  expect(doc.data.trip!.rail!.queriedAt.outbound).toEqual(first.queriedAt.outbound)
  const exported = await localApp.request('/conversations/' + doc.id + '/trip/export', 'POST', { expected_revision: doc.revision })
  for (const value of ['SC101', 'B102', '离线航班', '离线客运']) expect(exported.markdown).toContain(value)
  expect(exported.markdown).not.toContain('12306')
  await page.getByRole('button', { name: '恢复上一版行程' }).click()
  await expect(page.getByLabel('返程大巴')).toHaveCount(0)
  await expect.poll(async () => (await read()).data.trip!.rail).toBeUndefined()
})

test('窄屏切换方式清空旧选项，参考时刻、缺少配置和限额均不可当作有票', async ({ page, localApp }, info) => {
  const read = await open(page, localApp)
  const original = await read()
  await page.setViewportSize({ width: 360, height: 800 })
  await search(page)
  await page.getByRole('radio', { name: /G101/ }).check()
  const save = page.getByRole('button', { name: '保存班次到草稿' })
  await expect(save).toBeEnabled()
  for (const mode of ['航班', '大巴']) {
    await page.getByRole('radio', { name: mode, exact: true }).check()
    await expect(save).toBeDisabled()
    await expect(page.locator('.route-options')).toHaveCount(0)
    await page.getByLabel('出发城市', { exact: true }).fill('参考')
    await page.getByRole('button', { name: '查询往返' + mode }).click()
    const rows = page.locator('.rail-references')
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toContainText(mode === '大巴' ? '运行日期、到达时间和余票未核实' : 'SC101')
    await expect(rows.first()).toContainText('单位待核实')
    await expect(rows.first()).toBeInViewport()
    await page.screenshot({ path: info.outputPath(mode + '-reference.png') })
    await expect(page.locator('.route-options input')).toHaveCount(0)
    await expect(save).toBeDisabled()
    expect(await page.locator('.route-comparison-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }
  await page.getByLabel('出发城市', { exact: true }).fill('暂缺')
  await page.getByRole('button', { name: '查询往返大巴' }).click()
  await expect(page.getByText(/尚未配置此项查询/)).toBeVisible()
  await expect(page.getByText(/查询次数已用尽/)).toBeVisible()
  await expect(save).toBeDisabled()
  expect((await read()).data).toEqual(original.data)
})
