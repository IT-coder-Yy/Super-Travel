import { unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import type { BookingEdit, Conversation, HomeBookingList, WorkspaceData } from '../../src/types'
import { expect, test, mockDesktopClose, type DesktopWindow, type LocalApp } from '../fixtures/local-app'

test.use({ reducedMotion: 'reduce', timezoneId: 'America/Los_Angeles' })

async function seed(localApp: LocalApp, prepare?: (data: WorkspaceData) => void, title = '两处景点的订票待办') {
  await localApp.reset()
  await localApp.request('/test-fixture/routes', 'POST', { profile: 'verified' })
  const doc: Conversation = await localApp.request('/conversations', 'POST', {
    title, data: { schema: 1, days: [], draft: null, selectedDay: 1, messages: [], favorites: [] },
  })
  doc.data.trip = { destination: '杭州', summary: '离线两处景点', generatedAt: '2026-12-01T00:00:00Z' }
  doc.data.days = [{ day: 1, title: '杭州', subtitle: '同日两处', activities: ['博物馆', '公园'].map((name, index) => ({
    id: 'visit-' + index, title: name, time: index ? '12:00' : '09:00', duration: '约 60 分钟', description: '离线地点',
    x: 0, y: 0, fixedStart: true, place: { name, id: 'baidu:stop-' + index, address: '', provider: 'baidu',
      coordinateSystem: 'wgs84', latitude: 30.2, longitude: 120.1 + index / 100 },
  })) }]
  prepare?.(doc.data)
  await writeFile(resolve(localApp.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc), 'utf8')
  return () => localApp.request('/conversations/' + doc.id) as Promise<Conversation>
}

async function openEditor(page: Page) {
  const entry = page.getByRole('button', { name: /^(编辑当天行程|继续编辑草稿)$/ })
  await expect(entry).toBeEnabled()
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await entry.press('Enter')
}
const row = (page: Page, index: number) => page.locator(`[data-activity-id="visit-${index}"]`)
const add = (page: Page, index: number) => row(page, index).getByRole('button', { name: '添加订票待办' })
const ticketForm = (page: Page) => page.getByRole('dialog', { name: /^(编辑|添加)订票待办$/ })
const setClock = (app: LocalApp, utc: string) => app.request('/test-fixture/booking-clock', 'POST', { utc })
const overview = (page: Page) => page.getByRole('button', { name: /^预约提醒 ·/ })
const homeBookings = (page: Page) => page.getByRole('region', { name: '首页预约提醒' })
const reminders = (page: Page) => page.getByRole('dialog', { name: '本行程预约提醒' })

for (const [width, height] of [[390, 844], [960, 640], [1440, 960]]) {
  test(`三张票分别存草稿、应用和重开 ${width}×${height}`, async ({ page, localApp }) => {
    test.setTimeout(90_000)
    await page.setViewportSize({ width, height })
    const read = await seed(localApp)
    await page.goto('/')
    await openEditor(page)
    const form = ticketForm(page)
    const save = form.getByRole('button', { name: '存入草稿' })
    const cases = [
      { name: '入馆票', index: 0, amount: '7', unit: 'days', time: '20:00', enabled: true },
      { name: '特展票', index: 0, amount: '5', unit: 'days', time: '', enabled: false },
      { name: '公园门票', index: 1, amount: '3', unit: 'hours', time: '', enabled: true },
    ]
    for (const item of cases) {
      const trigger = add(page, item.index)
      await trigger.press('Enter')
      await form.getByRole('button', { name: '关闭窗口' }).press('Tab')
      await expect(form.getByLabel('票名')).toBeFocused()
      await expect(form.getByLabel('票名')).toBeInViewport()
      expect(await form.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      await form.getByLabel('票名').fill(item.name)
      await form.getByLabel('票名').press('Tab')
      await expect(form.getByLabel('开启这张票的提醒')).toBeFocused()
      await expect(form.getByLabel('开启这张票的提醒')).toBeChecked()
      if (!item.enabled) await page.keyboard.press('Space')
      await form.getByLabel('提前量', { exact: true }).fill('0')
      await expect(save).toBeDisabled()
      await form.getByLabel('提前量', { exact: true }).fill(item.amount)
      await form.getByLabel('提前单位').selectOption(item.unit)
      if (item.time) {
        await form.getByLabel('提醒钟点', { exact: false }).fill('25:00')
        await expect(save).toBeDisabled()
        await form.getByLabel('提醒钟点', { exact: false }).fill(item.time)
      }
      if (item.enabled) await expect(form.getByText(/待补出发日期/)).toBeVisible()
      await form.getByLabel(item.unit === 'days' ? '提醒钟点' : '提前单位').press('Tab')
      await expect(form.getByRole('button', { name: '取消' })).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(save).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(trigger).toBeFocused()
      await expect(row(page, item.index).getByRole('button', { name: new RegExp(item.name) })).toBeVisible()
    }
    const draft = (await read()).data
    expect(draft.bookingActions ?? []).toEqual([])
    expect(draft.draftBookingActions?.map(({ name, activityId, reminder }) => ({ name, activityId, reminder }))).toEqual(
      cases.map(item => ({ name: item.name, activityId: 'visit-' + item.index, reminder: { amount: Number(item.amount),
        unit: item.unit, enabled: item.enabled, ...(item.time ? { time: item.time } : {}) } })))
    expect(new Set(draft.draftBookingActions?.map(item => item.id)).size).toBe(3)
    await localApp.restart()
    await page.reload()
    await openEditor(page)
    await page.getByRole('button', { name: '应用修改', exact: true }).press('Enter')
    await expect.poll(async () => (await read()).data.bookingActions).toEqual(draft.draftBookingActions)
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(0)
    await localApp.restart()
    await page.reload()
    await expect(page.locator('.activity-booking')).toHaveText([
      '订票待办 · 入馆票 · 提前 7 天 · 20:00 · 待补出发日期', '订票待办 · 特展票 · 提醒已关闭',
      '订票待办 · 公园门票 · 提前 3 小时 · 待补出发日期',
    ])
    await openEditor(page)
    const first = row(page, 0).getByRole('button', { name: /入馆票/ })
    await expect(first).toContainText('提前 7 天 · 20:00 · 待补出发日期')
    await expect(row(page, 0).getByRole('button', { name: /特展票/ })).toContainText('提醒已关闭')
    await expect(row(page, 1).getByRole('button', { name: /公园门票/ })).toContainText('提前 3 小时')
    await row(page, 0).getByRole('button', { name: /特展票/ }).press('Enter')
    await expect(form.getByLabel('开启这张票的提醒')).not.toBeChecked()
    await expect(form.getByLabel('提前量', { exact: true })).toHaveValue('5')
    await form.getByLabel('票名').press('Escape')
    await first.press('Enter')
    await form.getByLabel('开启这张票的提醒').press('Space')
    await save.press('Enter')
    await expect(first).toBeFocused()
    await expect(first).toContainText('提醒已关闭')
    await page.getByLabel('出发日期（北京时间，选填）').fill('2028-02-29')
    await page.getByRole('button', { name: '放弃修改' }).press('Enter')
    await expect.poll(async () => (await read()).data.draftBookingActions).toBeUndefined()
    expect((await read()).data.bookingActions).toEqual(draft.draftBookingActions)
    expect((await read()).data.trip?.departureDate).toBeUndefined()
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(0)
  })
}

test('两窗口写同一草稿，失败窗口保留票名和提前量', async ({ page, context, localApp }) => {
  const read = await seed(localApp)
  await page.goto('/')
  await openEditor(page)
  await expect.poll(async () => (await read()).data.draft).not.toBeNull()
  await add(page, 0).press('Enter')
  const pending = ticketForm(page)
  await pending.getByLabel('票名').fill('窗口甲的特展')
  await pending.getByLabel('提前量', { exact: true }).fill('6')
  const other = await context.newPage()
  await other.goto(localApp.url)
  await openEditor(other)
  await add(other, 1).press('Enter')
  await ticketForm(other).getByLabel('票名').fill('窗口乙的门票')
  await ticketForm(other).getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(add(other, 1)).toBeFocused()
  await pending.getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(pending.getByRole('alert')).toContainText('会话已被更新')
  await expect(pending.getByLabel('票名')).toHaveValue('窗口甲的特展')
  await expect(pending.getByLabel('提前量', { exact: true })).toHaveValue('6')
  expect((await read()).data.draftBookingActions?.map(item => item.name)).toEqual(['窗口乙的门票'])
})

test('存票途中关窗，失败保留表单，重试成功后才销毁窗口', async ({ page, localApp }) => {
  const read = await seed(localApp)
  await mockDesktopClose(page, localApp.connection)
  await page.goto('/')
  await openEditor(page)
  await expect.poll(async () => (await read()).data.draft != null).toBe(true)
  let attempts = 0
  await page.route('**/api/conversations/' + (await read()).id, async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    await page.evaluate(() => { void (window as DesktopWindow).requestClose() })
    if (++attempts === 1) return route.fulfill({ status: 503, body: '{}' })
    return route.continue()
  })
  await add(page, 0).press('Enter')
  const form = ticketForm(page), submit = form.getByRole('button', { name: '存入草稿' })
  await form.getByLabel('票名').fill('关窗保留的门票')
  await submit.press('Enter')
  await expect(submit).toBeFocused()
  await expect(form.getByLabel('票名')).toHaveValue('关窗保留的门票')
  await expect(page.locator('body')).toHaveAttribute('data-destroyed', '0')
  await page.evaluate(() => (window as DesktopWindow).requestClose())
  await expect(page.locator('body')).toHaveAttribute('data-destroyed', '0')
  await submit.press('Enter')
  await expect(page.locator('body')).toHaveAttribute('data-destroyed', '1')
  expect((await read()).data.draftBookingActions?.map(item => item.name)).toEqual(['关窗保留的门票'])
})

test('存入草稿失败可以原样重试，取消编辑会把焦点还给原票', async ({ page, localApp }) => {
  const read = await seed(localApp)
  await page.goto('/')
  await openEditor(page)
  const form = ticketForm(page)
  const attempts: string[] = []
  await expect.poll(async () => (await read()).data.draft != null).toBe(true)
  const base = (await read()).revision
  await page.route('**/api/conversations/*', async route => {
    const request = route.request()
    const edits = request.method() === 'PUT' && request.postDataJSON()?.data.draftBookingActions
    if (edits?.length) {
      attempts.push(edits[0].id)
      if (attempts.length === 1) return route.fulfill({ status: 503, json: { detail: { message: '离线写入失败' } } })
      await route.fetch()
      return route.fulfill({ status: 503, json: { detail: { message: '已落盘，回执中断' } } })
    }
    return route.continue()
  })
  await add(page, 0).press('Enter')
  await form.getByLabel('票名').fill('可重试的门票')
  await form.getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(form.getByRole('alert')).toHaveText('离线写入失败')
  await expect(form.getByLabel('票名')).toHaveValue('可重试的门票')
  expect((await read()).revision).toBe(base)
  await expect(form.getByRole('button', { name: '存入草稿' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(add(page, 0)).toBeFocused()
  expect(attempts).toHaveLength(2)
  expect((await read()).data.draftBookingActions?.map(item => item.id)).toEqual([attempts[0]])
  expect(attempts[0]).toBe(attempts[1])
  expect((await read()).revision).toBe(base + 1)
  const ticket = row(page, 0).getByRole('button', { name: /可重试的门票/ })
  await ticket.press('Enter')
  await form.getByLabel('票名').fill('取消这次改名')
  await form.getByLabel('票名').press('Escape')
  await expect(ticket).toBeFocused()
  expect((await read()).data.draftBookingActions?.[0]?.name).toBe('可重试的门票')
})

for (const [width, height, refresh] of [[390, 844, '前台一分钟'], [960, 640, '返回前台'], [1440, 960, '关闭重开']] as const) {
  test(`订票到期、已读和完成 · ${refresh} ${width}×${height}`, async ({ page, localApp }) => {
    test.setTimeout(90_000)
    const before = '2027-01-26T11:59:59Z', due = '2027-01-26T12:00:00Z'
    const read = await seed(localApp, data => {
      data.trip!.departureDate = '2027-02-01'
      const museum = { ...data.days[0]!.activities[0]!, id: 'second-museum' }
      data.days.push({ day: 2, title: '第二天', subtitle: '再次参观', activities: [museum] })
    })
    await setClock(localApp, before)
    await page.setViewportSize({ width, height })
    await page.clock.install({ time: new Date(before) })
    await page.goto('/')
    await openEditor(page)
    await page.getByRole('button', { name: '第 2 天', exact: true }).press('Enter')
    await page.getByRole('button', { name: '添加订票待办' }).press('Enter')
    const form = ticketForm(page)
    await form.getByLabel('票名').fill('周二特展')
    await expect(form.getByLabel('开启这张票的提醒')).toBeChecked()
    await form.getByLabel('提前量', { exact: true }).fill('7')
    await form.getByLabel('提醒钟点').fill('20:00')
    await form.getByRole('button', { name: '存入草稿' }).press('Enter')
    await expect(form).toHaveCount(0)
    const draft = await read()
    expect((await localApp.request('/conversations/' + draft.id + '/trip/bookings')).items).toEqual([])
    await page.getByRole('button', { name: '应用修改', exact: true }).press('Enter')
    await expect(overview(page)).toContainText('1 张待办')
    const applied = await read()
    if (refresh === '关闭重开') {
      await page.goto('about:blank')
      await localApp.restart()
    }
    await setClock(localApp, due)
    if (refresh === '关闭重开') await page.goto(localApp.url)
    else if (refresh === '前台一分钟') await page.clock.fastForward(60_000)
    else await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    const entry = overview(page), panel = reminders(page)
    await expect(entry).toContainText('1 张到期未读')
    await expect(entry).toContainText('博物馆 · 周二特展 · 2027-01-26 20:00')
    expect((await read()).revision).toBe(applied.revision)
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    await entry.press('Enter')
    await panel.getByRole('button', { name: '关闭窗口' }).press('Tab')
    const acknowledge = panel.getByRole('button', { name: '知道了' }), complete = panel.getByRole('button', { name: '标记完成' })
    await expect(acknowledge).toBeFocused()
    await expect(acknowledge).toBeInViewport()
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.keyboard.press('Enter')
    await expect(complete).toBeFocused()
    await expect(panel.getByText(/已读 · 待订票/)).toBeVisible()
    const acknowledged = await read()
    expect(acknowledged.data.bookingActions?.[0]?.readDueMinute).toBeTruthy()
    await page.goto('about:blank')
    await localApp.restart()
    await setClock(localApp, due)
    await page.goto(localApp.url)
    await expect(entry).toContainText('1 张待办')
    await expect(entry).toBeInViewport()
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    await entry.press('Enter')
    await expect(panel.getByRole('region', { name: '博物馆 · 周二特展' })).toHaveCount(1)
    await expect(acknowledge).toHaveCount(0)
    expect((await read()).revision).toBe(acknowledged.revision)
    await complete.press('Enter')
    const done = panel.locator('summary')
    await expect(done).toBeFocused()
    await expect(done).toHaveText('已完成 1 张')
    await done.press('Enter')
    await expect(panel.getByText('博物馆 · 周二特展', { exact: true })).toBeVisible()
    await done.press('Escape')
    await expect(entry).toBeFocused()
    await expect(entry).toContainText('已完成 1 张')
    expect((await read()).data.bookingActions?.[0]?.completedAt).toBe('2027-01-26T12:00:00+00:00')
    expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(0)
  })
}

function existingTicket(data: WorkspaceData, departureDate: string | null) {
  data.trip!.departureDate = departureDate
  const ticket: BookingEdit = { id: '00000000-0000-4000-8000-000000000001', name: '离线门票', activityId: 'visit-0',
    visit: { day: 1, time: '09:00', placeId: 'baidu:stop-0', placeName: '博物馆', departureDate },
    reminder: { enabled: true, amount: 1, unit: 'hours' } }
  data.bookingActions = [ticket]
}

async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible()
  await expect(target).toBeEnabled()
  for (let i = 0; i < 100; i++) {
    if (await target.evaluate(el => el === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  await expect(target).toBeFocused({ timeout: 100 })
}

async function activate(page: Page, target: Locator) {
  await tabTo(page, target)
  await page.keyboard.press('Enter')
}

async function typeText(page: Page, target: Locator, text: string) {
  await tabTo(page, target)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(text)
}

test('无日期可完成，写失败可重试，丢应答重读后只显示一份完成记录', async ({ page, localApp }) => {
  const read = await seed(localApp, data => existingTicket(data, null))
  await setClock(localApp, '2027-01-25T12:00:00Z')
  await page.goto('/')
  await expect(overview(page)).toContainText('1 张待办')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await overview(page).press('Enter')
  const panel = reminders(page), complete = panel.getByRole('button', { name: '标记完成' })
  await expect(panel.getByText('待补出发日期')).toBeVisible()
  let writes = 0
  await page.route('**/trip/bookings/*/complete', async route => {
    if (++writes === 2) await route.fetch()
    await route.fulfill({ status: 503, json: { detail: { message: '离线写入应答失败' } } })
  })
  const before = await read()
  await complete.press('Enter')
  await expect(panel.getByRole('alert')).toContainText('离线写入应答失败')
  expect((await read()).revision).toBe(before.revision)
  await complete.press('Enter')
  await expect(panel.locator('summary')).toHaveText('已完成 1 张')
  await expect(panel.getByRole('alert')).toHaveCount(0)
  expect((await read()).revision).toBe(before.revision + 1)
  expect(writes).toBe(2)
})

test('前台重读提醒保留另一个窗口修改期间的半截出发日期和焦点', async ({ page, context, localApp }) => {
  const read = await seed(localApp, data => existingTicket(data, '2027-02-01'))
  await setClock(localApp, '2027-01-25T12:00:00Z')
  await page.goto('/')
  await openEditor(page)
  await expect.poll(async () => (await read()).data.draft).not.toBeNull()
  const date = page.getByLabel('出发日期（北京时间，选填）')
  await date.fill('2027-')
  const old = await read(), ticket = old.data.bookingActions![0]!
  const path = '/conversations/' + old.id + '/trip/bookings'
  const other = await context.newPage()
  await other.goto(localApp.url)
  await expect(other.locator('.startup-intro')).toHaveCount(0)
  await homeBookings(other).locator('#home-ticket-' + old.id + '-' + ticket.id).press('Enter')
  let hold!: () => void, resume!: () => void
  const held = new Promise<void>(resolve => { hold = resolve })
  const release = new Promise<void>(resolve => { resume = resolve })
  await page.route('**' + path, async route => {
    const oldSnapshot = await route.fetch()
    hold(); await release
    await route.fulfill({ response: oldSnapshot })
  }, { times: 1 })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await held
  await other.getByRole('dialog', { name: old.title + ' · 预约提醒' }).getByRole('button', { name: '标记完成' }).press('Enter')
  await expect(other.getByRole('dialog').getByText('已完成 1 张')).toBeVisible()
  const refreshed = page.waitForResponse(res => res.url().endsWith(path) && res.request().method() === 'GET')
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
  await refreshed
  await expect(page.locator('.booking-overview')).toContainText('已完成 1 张')
  const late = page.waitForResponse(res => res.url().endsWith(path))
  resume(); await late
  await expect(page.locator('.booking-overview')).toContainText('已完成 1 张')
  await expect(date).toBeFocused()
  await expect(date).toHaveValue('2027-')
  await date.fill('2027-02-03')
  await page.getByRole('button', { name: '应用修改' }).press('Enter')
  await expect(page.getByRole('button', { name: '重新读取会话', exact: true })).toBeVisible()
  await expect(date).toHaveValue('2027-02-03')
  expect((await read()).revision).toBe(old.revision + 1)
})

test('另一窗口已读后，旧修订不能完成，重新确认后仍可编辑行程', async ({ page, localApp }) => {
  const read = await seed(localApp, data => existingTicket(data, '2027-02-01'))
  await setClock(localApp, '2027-02-01T01:00:00Z')
  await page.goto('/')
  await expect(overview(page)).toContainText('1 张到期未读')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  // Wait until opening the panel has read its revision, then act as the other window.
  const opened = page.waitForResponse(res => res.url().endsWith('/trip/bookings'))
  await overview(page).press('Enter')
  await opened
  const doc = await read(), item = doc.data.bookingActions![0]!
  const path = '/conversations/' + doc.id + '/trip/bookings/' + item.id
  await localApp.request(path + '/read', 'POST', { expected_revision: doc.revision })
  const panel = reminders(page), complete = panel.getByRole('button', { name: '标记完成' })
  await complete.press('Enter')
  await expect(panel.getByRole('alert')).toContainText('会话已被更新')
  await expect(panel.getByText(/已读 · 待订票/)).toBeVisible()
  expect((await read()).data.bookingActions?.[0]?.completedAt).toBeUndefined()
  await complete.press('Enter')
  await expect(panel.locator('summary')).toHaveText('已完成 1 张')
  await panel.locator('summary').press('Escape')
  await openEditor(page)
  await page.getByLabel('出发日期（北京时间，选填）').fill('2027-02-03')
  await page.getByRole('button', { name: '应用修改' }).press('Enter')
  await expect.poll(async () => (await read()).data.trip?.departureDate).toBe('2027-02-03')
  expect((await read()).data.bookingActions?.[0]?.completedAt).toBeTruthy()
})

function museumTickets(data: WorkspaceData) {
  existingTicket(data, '2027-02-01')
  const general = data.bookingActions![0]!
  general.name = '入馆票'
  data.bookingActions!.push({ ...general, id: '00000000-0000-4000-8000-000000000002', name: '特展票',
    completedAt: '2027-01-23T01:00:00+00:00', reminder: { ...general.reminder, enabled: false } })
}
const draftDifferences = (page: Page) => page.getByRole('region', { name: '草稿中的预约差异' })

type SeedHomeTrip = (prepare: (data: WorkspaceData) => void, title: string) => ReturnType<typeof seed>
const homeTest = test.extend<{ seedHome: SeedHomeTrip }>({
  seedHome: async ({ localApp, context }, use) => {
    const files: string[] = []
    try {
      await use(async (prepare, title) => {
        const read = await seed(localApp, prepare, title)
        files.push(resolve(localApp.dataDir, 'conversations', (await read()).id + '.json'))
        return read
      })
    } finally {
      await context.close()
      // A final request can still hold its fixture file briefly on Windows.
      await Promise.all(files.map(file => expect(() => unlink(file)).toPass({ timeout: 3000 })))
    }
  },
})

homeTest('同馆同名且同时提醒的票按参观日区分，短窗口仍能查看行程和恢复', async ({ page, localApp, seedHome }) => {
  const title = '连续参观'
  const read = await seedHome(data => {
    existingTicket(data, '2027-02-01')
    const first = data.days[0]!, ticket = data.bookingActions![0]!
    data.days.push({ ...first, day: 2, activities: [{ ...first.activities[0]!, id: 'visit-2' }] })
    ticket.reminder = { enabled: true, amount: 1, unit: 'days' }
    data.bookingActions!.push({ ...ticket, id: randomUUID(), activityId: 'visit-2',
      visit: { ...ticket.visit!, day: 2 }, reminder: { ...ticket.reminder, amount: 2 } })
    data.previousTrip = { days: data.days, trip: data.trip! }
  }, title)
  await setClock(localApp, '2027-01-31T02:00:00Z')
  await page.setViewportSize({ width: 960, height: 640 })
  await page.goto('/')
  const cards = homeBookings(page).getByRole('button', { name: /连续参观.*离线门票/ })
  await expect(cards).toHaveCount(2)
  await expect(overview(page)).toContainText('2 张到期未读')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  expect(await page.locator('.activities').evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(96)
  await expect(page.locator('.restore-trip-button')).toBeInViewport({ ratio: 1 })
  await page.locator('.restore-trip-button').click({ trial: true })
  expect(await cards.allTextContents()).toEqual(expect.arrayContaining([
    expect.stringContaining('2027-02-01 09:00'), expect.stringContaining('2027-02-02 09:00'),
  ]))
  await overview(page).press('Enter')
  const sections = reminders(page).getByRole('region', { name: /博物馆 · 离线门票/ })
  await expect(sections).toHaveCount(2)
  await expect(sections.filter({ hasText: '2027-02-02 09:00' })).toHaveCount(1)
  await sections.filter({ hasText: '2027-02-02 09:00' }).getByRole('button', { name: '标记完成' }).press('Enter')
  await expect(sections).toHaveCount(1)
  await expect(sections).toContainText('2027-02-01 09:00')
  await reminders(page).getByText('已完成 1 张').press('Enter')
  await expect(reminders(page).locator('details')).toContainText('2027-02-02 09:00')
  expect((await read()).data.bookingActions!.map(item => !!item.completedAt)).toEqual([false, true])
  await reminders(page).getByRole('button', { name: /撤销完成标记/ }).press('Enter')
  await expect(sections).toHaveCount(2)
  await expect(sections.filter({ hasText: '2027-02-02 09:00' }).getByRole('button', { name: '标记完成' })).toBeFocused()
  expect((await read()).data.bookingActions!.map(item => !!item.completedAt)).toEqual([false, false])
})

homeTest('空会话能打开另一窗口新生成的行程提醒并保留未发输入', async ({ page, context, localApp, seedHome }) => {
  const read = await seedHome(data => { data.days = []; delete data.trip }, '双窗口新行程')
  await localApp.request('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture-model', api_key: 'fixture-key-not-real' })
  await page.goto('/')
  await expect(page.locator('.trip-title')).toHaveText('双窗口新行程')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  const composer = page.getByLabel('旅行对话输入')
  await composer.fill('还没发出去')
  const other = await context.newPage()
  await other.goto(localApp.url)
  await expect(other.locator('.trip-title')).toHaveText('双窗口新行程')
  await expect(other.locator('.startup-intro')).toHaveCount(0)
  await other.getByLabel('旅行对话输入').fill('生成固定行程，杭州两天')
  await other.getByRole('button', { name: '发送消息', exact: true }).click()
  await expect(other.getByRole('button', { name: '编辑当天行程' })).toBeEnabled({ timeout: 20_000 })
  await openEditor(other)
  await other.getByRole('button', { name: '添加订票待办' }).first().press('Enter')
  await ticketForm(other).getByLabel('票名').fill('新行程首张票')
  await ticketForm(other).getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(ticketForm(other)).toHaveCount(0)
  await apply(other)
  await expect(overview(other)).toContainText('1 张待办')
  await localApp.reset() // 在夹具清理会话文件前关闭离线 Agent 会话。
  await page.bringToFront()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(composer).toHaveValue('还没发出去')
  await homeBookings(page).getByRole('button', { name: /新行程首张票/ }).press('Enter')
  const detail = page.getByRole('dialog', { name: /双窗口新行程 · 预约提醒/ })
  await expect(detail).toContainText('新行程首张票')
  await detail.getByRole('button', { name: '标记完成' }).press('Enter')
  await expect(detail).toContainText('已完成 1 张')
  expect((await read()).data.bookingActions![0]!.completedAt).toBeTruthy()
  await page.keyboard.press('Escape')
  await expect(composer).toHaveValue('还没发出去')
})

homeTest('放弃票务草稿已落盘却丢失回执时，不误报其他窗口修改', async ({ page, seedHome }) => {
  const read = await seedHome(data => existingTicket(data, null), '放弃草稿核对')
  await page.goto('/')
  await openEditor(page)
  await add(page, 0).press('Enter')
  await ticketForm(page).getByLabel('票名').fill('准备放弃的票')
  await ticketForm(page).getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(ticketForm(page)).toHaveCount(0)
  const before = await read()
  await page.route('**/api/conversations/' + before.id + '/trip/discard', async route => {
    expect(route.request().postDataJSON()).toEqual({ expected_revision: before.revision })
    expect((await route.fetch()).ok()).toBe(true)
    await route.fulfill({ status: 503, body: '{}' })
  }, { times: 1 })
  await row(page, 0).getByLabel('备注', { exact: true }).fill('未保存的备注')
  await page.getByRole('button', { name: '放弃修改' }).press('Enter')
  await expect.poll(async () => (await read()).data.draft).toBeNull()
  const saved = await read()
  expect(saved.data.draftBookingActions).toBeUndefined()
  expect(saved.data.bookingActions).toEqual(before.data.bookingActions)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText(/已放弃日程和候选草稿/)).toBeVisible()
})

homeTest('双窗口同时从首页完成同一张票，只有一个写入成功', async ({ page, context, localApp, seedHome }) => {
  const title = '双窗口办理'
  const read = await seedHome(data => existingTicket(data, '2081-02-02'), title)
  await setClock(localApp, '2081-02-02T00:00:00Z')
  const original = await read(), other = await context.newPage()
  const writes: number[] = []
  let release!: () => void
  const bothReady = new Promise<void>(resolve => { release = resolve })
  const detail = (p: Page) => p.getByRole('dialog', { name: title + ' · 预约提醒' })
  for (const window of [page, other]) {
    await window.goto(localApp.url)
    await expect(window.locator('.startup-intro')).toHaveCount(0)
    await homeBookings(window).getByRole('button', { name: /双窗口办理.*离线门票/ }).press('Enter')
    await expect(detail(window).getByRole('button', { name: '标记完成' })).toBeEnabled()
    await window.route('**/trip/bookings/*/complete', async route => {
      writes.push(route.request().postDataJSON().expected_revision)
      if (writes.length === 2) release()
      await bothReady
      await route.continue()
    })
  }
  const replies = await Promise.all([page, other].map(async window => {
    const response = window.waitForResponse(res => res.url().endsWith('/complete'))
    await detail(window).getByRole('button', { name: '标记完成' }).press('Enter')
    return (await response).status()
  }))
  expect([...replies].sort()).toEqual([200, 409])
  expect(writes).toEqual([original.revision, original.revision])
  await expect(detail(replies[0] === 409 ? page : other).getByRole('alert')).toContainText('会话已被更新')
  for (const window of [page, other]) {
    await expect(detail(window).getByText('已完成 1 张')).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(homeBookings(window).getByRole('button', { name: /双窗口办理.*离线门票/ })).toHaveCount(0)
  }
  expect((await read()).revision).toBe(original.revision + 1)
})

homeTest('双窗口编辑同一张票的提醒，重读后核对票名和自己选的提前量再保存', async ({ page, context, localApp, seedHome }) => {
  const read = await seedHome(data => existingTicket(data, null), '同票提醒设置')
  await page.goto('/')
  await openEditor(page)
  await expect.poll(async () => (await read()).data.draft != null).toBe(true)
  const original = await read(), other = await context.newPage()
  await other.goto(localApp.url)
  await openEditor(other)
  for (const window of [page, other]) await row(window, 0).getByRole('button', { name: /离线门票/ }).press('Enter')
  const a = ticketForm(page), b = ticketForm(other)
  await a.getByLabel('票名').fill('窗口甲确认的票名')
  await a.getByLabel('提前量', { exact: true }).fill('3')
  await b.getByLabel('提前量', { exact: true }).fill('7')
  await b.getByLabel('提前单位').selectOption('days')
  await b.getByLabel('提醒钟点').fill('20:00')
  await a.getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(a).toHaveCount(0)
  const written = await read()
  expect(written.revision).toBe(original.revision + 1)
  await b.getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(b.getByRole('alert')).toContainText('会话已被更新')
  await expect(b.getByRole('button', { name: '存入草稿' })).toBeDisabled()
  await b.getByRole('button', { name: '重新读取会话' }).press('Enter')
  await b.getByRole('button', { name: '保留本地输入' }).press('Enter')
  await expect(b.getByLabel('提醒钟点')).toHaveValue('20:00')
  await b.getByRole('button', { name: '重新读取会话' }).press('Enter')
  await b.getByRole('button', { name: '确认重新读取会话' }).press('Enter')
  await expect(b.getByRole('status')).toContainText('窗口甲确认的票名')
  await expect(b.getByLabel('票名')).toHaveValue('窗口甲确认的票名')
  await expect(b.getByLabel('提前量', { exact: true })).toHaveValue('7')
  await expect(b.getByLabel('提醒钟点')).toHaveValue('20:00')
  expect(await read()).toEqual(written)
  await b.getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(b).toHaveCount(0)
  const final = await read()
  expect(final.revision).toBe(written.revision + 1)
  expect(final.data.draftBookingActions).toEqual([{ ...written.data.draftBookingActions![0], reminder: { enabled: true, amount: 7, unit: 'days', time: '20:00' } }])
})

homeTest('回执中断时票面相同而行程备注不同，核对后保住另一窗口的备注', async ({ page, localApp, seedHome }) => {
  const read = await seedHome(data => existingTicket(data, null), '回执中断核对')
  await page.goto('/')
  await openEditor(page)
  await expect.poll(async () => (await read()).data.draft != null).toBe(true)
  const before = await read(), path = '/conversations/' + before.id
  await row(page, 0).getByRole('button', { name: /离线门票/ }).press('Enter')
  const form = ticketForm(page), save = form.getByRole('button', { name: '存入草稿' })
  await form.getByLabel('票名').fill('双方填写相同的票名')
  await page.route('**/api' + path, async route => {
    const payload = route.request().postDataJSON()
    payload.data.draft[0].activities[0].description = '另一窗口写好的备注'
    await localApp.request(path, 'PUT', payload)
    await route.fulfill({ status: 503, body: '{}' })
  }, { times: 1 })
  await save.press('Enter')
  await expect(form.getByRole('alert')).toContainText('会话已被更新')
  await expect(save).toBeDisabled()
  const written = await read()
  expect(written.revision).toBe(before.revision + 1)
  await form.getByRole('button', { name: '重新读取会话' }).press('Enter')
  await form.getByRole('button', { name: '确认重新读取会话' }).press('Enter')
  await expect(form.getByRole('status')).toContainText('双方填写相同的票名')
  await save.press('Enter')
  await expect(form).toHaveCount(0)
  await expect(row(page, 0).getByLabel('备注', { exact: true })).toHaveValue('另一窗口写好的备注')
  expect(await read()).toEqual(written)
})

homeTest('未建档时打开预约，读取失败保留输入，成功后可返回草稿或明确放弃', async ({ page, localApp, seedHome }) => {
  const read = await seedHome(data => existingTicket(data, '2081-03-02'), '另一窗口的预约')
  await setClock(localApp, '2081-03-01T01:00:00Z')
  await page.route('**/api/conversations', route => route.fulfill({ json: [] }), { times: 1 })
  await page.goto('/')
  await expect(page.getByText('本地服务已连接', { exact: true })).toBeVisible()
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  const input = page.getByLabel('旅行对话输入')
  const button = (name: string | RegExp) => page.getByRole('button', { name })
  const entry = homeBookings(page).getByRole('button', { name: /另一窗口的预约.*离线门票/ })
  const draft = button(/我的新旅程.*仅本窗口/)
  await input.fill('未建档的消息')
  await button(/^本条偏好/).press('Enter')
  await page.getByRole('radio', { name: '本条不带偏好' }).check()
  await button('完成').press('Enter')
  await page.route('**/api/conversations/' + (await read()).id, route => route.fulfill({ status: 503 }), { times: 1 })
  await entry.press('Enter')
  await button('放弃输入并打开').press('Enter')
  await expect(page.getByRole('alert')).toContainText('503')
  await expect(input).toHaveValue('未建档的消息')
  await expect(button(/^本条偏好/)).toHaveAccessibleName(/不带$/)
  for (const choice of ['保留输入并打开', '放弃输入并打开']) {
    await entry.press('Enter')
    await button(choice).press('Enter')
    await expect(page.getByRole('dialog', { name: '另一窗口的预约 · 预约提醒' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(input).toHaveValue('')
    await expect(button(/^本条偏好/)).toHaveAccessibleName(/常规$/)
    await button('历史旅行').press('Enter')
    await expect(page.getByRole('dialog', { name: '历史旅行' }).getByText('另一窗口的预约')).toBeVisible()
    if (choice === '放弃输入并打开') await expect(draft).toHaveCount(0)
    else {
      await draft.press('Enter')
      await expect(input).toHaveValue('未建档的消息')
      await expect(button(/^本条偏好/)).toHaveAccessibleName(/不带$/)
    }
  }
  expect((await read()).data.messages).toEqual([])
})

homeTest('跨行程保留半截输入，取消慢读取也不会串到另一趟行程', async ({ page, localApp, seedHome }) => {
  const b = await seedHome(data => existingTicket(data, '2081-03-03'), '乙的门票')
  const a = await seedHome(data => existingTicket(data, '2081-03-02'), '甲的门票')
  const other = await b()
  await setClock(localApp, '2081-03-01T01:00:00Z')
  await page.goto('/')
  await expect(page.locator('.trip-title')).toHaveText('甲的门票')
  await openEditor(page)
  const date = page.locator('#departure-date'), activity = row(page, 0)
  const time = activity.getByLabel('时间', { exact: true }), cost = activity.getByLabel('活动费用（元）')
  await date.fill('2081-')
  await time.fill('09:')
  await cost.fill('1e')
  await activity.getByLabel('备注', { exact: true }).fill('甲已填写的备注')
  await page.keyboard.press('Escape')
  const composer = page.getByLabel('旅行对话输入')
  await composer.fill('甲还没发的消息')
  const entry = homeBookings(page).getByRole('button', { name: /乙的门票.*离线门票/ })
  await entry.press('Enter')
  await page.getByRole('button', { name: '留在当前行程' }).press('Enter')
  await expect(entry).toBeFocused()
  let entered!: () => void, release!: () => void
  const reading = new Promise<void>(resolve => { entered = resolve })
  const resume = new Promise<void>(resolve => { release = resolve })
  const path = '**/api/conversations/' + other.id
  await page.route(path, async route => {
    const saved = await route.fetch()
    entered(); await resume
    await route.fulfill({ response: saved }).catch(() => undefined)
  }, { times: 1 })
  await entry.press('Enter')
  await page.getByRole('button', { name: '保留输入并打开' }).press('Enter')
  await reading
  await page.keyboard.press('Escape')
  release()
  await expect(composer).toHaveValue('甲还没发的消息')
  await expect(entry).toBeFocused()
  await entry.press('Enter')
  await page.getByRole('button', { name: '保留输入并打开' }).press('Enter')
  await expect(page.getByRole('dialog', { name: '乙的门票 · 预约提醒' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(composer).toHaveValue('')
  await composer.fill('乙自己的文字')
  const latest = await a()
  await page.route('**/api/conversations/' + latest.id, route => route.fulfill({
    json: { ...latest, revision: latest.revision - 1 },
  }), { times: 1 })
  await page.getByRole('button', { name: '历史旅行' }).press('Enter')
  const back = page.getByRole('dialog', { name: '历史旅行' }).getByRole('button', { name: /甲的门票/ })
  await back.press('Enter')
  await expect(page.getByText('读到的行程版本已过期，请重新打开行程。')).toBeVisible()
  await expect(page.locator('.trip-title')).toHaveText('乙的门票')
  await back.press('Enter')
  await expect(composer).toHaveValue('甲还没发的消息')
  await openEditor(page)
  await expect(date).toHaveValue('2081-')
  await expect(time).toHaveValue('09:')
  await expect(cost).toHaveValue('1e')
  await expect(activity.getByLabel('备注', { exact: true })).toHaveValue('甲已填写的备注')
  await expect(page.getByRole('button', { name: '应用修改' })).toBeDisabled()
  const saved = (await a()).data
  expect(saved.draft![0]!.activities[0]).toMatchObject({ time: '09:00', description: '甲已填写的备注' })
  expect(saved.trip!.departureDate).toBe('2081-03-02')
  expect(await b()).toEqual(other)
})

for (const [width, height] of [[390, 844], [960, 640], [1440, 960]]) {
  homeTest(`首页跨行程补列两张同名票，键盘打开和返回 ${width}×${height}`, async ({ page, localApp, seedHome }) => {
    test.setTimeout(90_000)
    await page.setViewportSize({ width, height })
    const a = `杭州周末-${width}`, b = `北京周末-${width}`, old = `上次旅行-${width}`
    function prepare(data: WorkspaceData) {
      existingTicket(data, '2080-02-02')
      data.bookingActions![0]!.reminder = { enabled: true, amount: 7, unit: 'days', time: '20:00' }
    }
    await seedHome(data => {
      prepare(data)
      const original = data.bookingActions![0]!
      data.bookingActions!.push({ ...original, id: randomUUID(), name: '已订的夜场票', completedAt: '2080-01-20T01:00:00Z',
        visit: { ...original.visit!, time: '19:00' }, reminder: { ...original.reminder, enabled: false } },
      { ...original, id: randomUUID(), name: '当天开售票', reminder: { enabled: true, amount: 1, unit: 'hours' } })
    }, a)
    await seedHome(prepare, b)
    await seedHome(data => existingTicket(data, '2080-01-26'), `当日出发-${width}`)
    await seedHome(data => existingTicket(data, null), `日期未定-${width}`)
    await seedHome(data => existingTicket(data, '2080-01-25'), old)
    await setClock(localApp, '2080-01-26T11:59:59Z')
    await page.goto('/')
    const home = homeBookings(page)
    const group = (name: string) => home.getByRole('region', { name, exact: true })
    const target = (section: string, title: string) => group(section).getByRole('button', { name: new RegExp(title + ' · 博物馆 · 离线门票') })
    await expect(page.locator('.trip-title')).toHaveText(old)
    await expect(target('即将提醒', b)).toContainText('2080-01-26 20:00')
    await page.goto('about:blank')
    await localApp.restart()
    await setClock(localApp, '2080-01-26T12:00:00Z')
    const damaged = resolve(localApp.dataDir, 'conversations', randomUUID() + '.json')
    await writeFile(damaged, '{')
    try {
      await page.goto(localApp.url)
      await expect(page.locator('.trip-title')).toHaveText(old)
      await expect(home.getByRole('button', { name: '查看恢复选项' })).toBeVisible()
      const attention = '待协调与已到期'
      const ticket = target(attention, b)
      await expect(ticket).toHaveCount(1)
      await expect(ticket).toContainText('已到期 · 未读 · 2080-01-26 20:00')
      await expect(target(attention, a)).toHaveCount(1)
      await expect(group(attention).getByRole('button', { name: new RegExp(a + '.*已订的夜场票') })).toContainText('待协调 · 已订票')
      await expect(group('即将提醒').getByRole('button', { name: new RegExp(a + '.*当天开售票') })).toBeVisible()
      await expect(target('今天出发', `当日出发-${width}`)).toHaveCount(1)
      if (width > 760) await expect(target('今天出发', `当日出发-${width}`)).toBeInViewport()
      await expect(target('待补日期', `日期未定-${width}`)).toContainText('待补出发日期')
      await expect(home.getByRole('button', { name: new RegExp(old) })).toHaveCount(0)
      await expect(home).toBeInViewport()
      await expect(home.locator('[data-home-ticket]').first()).toBeInViewport()
      expect(await home.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      await expect(page.locator('.startup-intro')).toHaveCount(0)
      const composer = page.getByLabel('旅行对话输入')
      if (width <= 760) await page.getByRole('button', { name: '对话', exact: true }).press('Enter')
      await composer.fill('还在写这句话')
      const refreshed = page.waitForResponse(resp => resp.url().endsWith('/conversations/booking-reminders') && resp.ok())
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await refreshed
      await expect(composer).toBeFocused()
      await ticket.press('Enter')
      await page.getByRole('button', { name: '留在当前行程' }).press('Enter')
      await expect(composer).toHaveValue('还在写这句话')
      await expect(ticket).toBeFocused()
      await ticket.press('Enter')
      await page.getByRole('button', { name: '放弃输入并打开' }).press('Enter')
      const detail = page.getByRole('dialog', { name: b + ' · 预约提醒' })
      await expect(page.locator('.trip-title')).toHaveText(b)
      await expect(detail.getByRole('region', { name: '博物馆 · 离线门票' })).toHaveCount(1)
      await detail.getByRole('button', { name: '关闭窗口' }).press('Tab')
      await expect(detail.getByRole('button', { name: '知道了' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(detail.getByRole('button', { name: '标记完成' })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(ticket).toBeFocused()
      await expect(ticket).toBeInViewport()
      await expect(ticket).toContainText('已读 · 待订票')
      await expect(target(attention, a)).toContainText('已到期 · 未读')
      await page.reload()
      await expect(ticket).toHaveCount(1)
      await expect(ticket).toContainText('已读 · 待订票')
      await expect(page.locator('.startup-intro')).toHaveCount(0)
      await expect(ticket).toBeEnabled()
      await ticket.press('Enter')
      await expect(detail).toBeVisible()
      await detail.getByRole('button', { name: '标记完成' }).press('Enter')
      await expect(detail.getByText('已完成 1 张')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(home.getByRole('button', { name: new RegExp(b + ' ·') })).toHaveCount(0)
      await expect(home.locator('[data-home-ticket]').first()).toBeFocused()
      await expect(target(attention, a)).toHaveCount(1)
      expect((await localApp.request('/test-fixture/state')).route_calls).toHaveLength(0)
    } finally {
      await unlink(damaged)
    }
  })
}

homeTest('首页按北京时间跨过最后一秒，在前台重新分组，已出发的票仍可在行程内查', async ({ page, localApp, seedHome }) => {
  await seedHome(data => existingTicket(data, '2080-03-01'), '次日出发行程')
  await seedHome(data => existingTicket(data, '2080-02-29'), '闰日出发行程')
  const before = '2080-02-29T15:59:59Z'
  await setClock(localApp, before)
  await page.clock.install({ time: new Date('2080-02-29T15:59:00Z') })
  await page.clock.pauseAt(new Date(before))
  await page.goto('/')
  const home = homeBookings(page), today = home.getByRole('region', { name: '今天出发' })
  await expect(today.getByRole('button', { name: /闰日出发行程/ })).toHaveCount(1)
  await expect(home.getByRole('region', { name: '即将提醒' }).getByRole('button', { name: /次日出发行程/ })).toHaveCount(1)
  await setClock(localApp, '2080-02-29T16:00:00Z')
  await page.clock.runFor(1000)
  await expect(today.getByRole('button', { name: /次日出发行程/ })).toHaveCount(1)
  await expect(home.getByRole('button', { name: /闰日出发行程/ })).toHaveCount(0)
  await expect(page.locator('.trip-title')).toHaveText('闰日出发行程')
  await expect(overview(page)).toContainText('1 张到期未读')
})

homeTest('首页唤醒补列到期，读取失败后可重试，编辑器保留半截日期和焦点', async ({ page, localApp, seedHome }) => {
  const read = await seedHome(data => existingTicket(data, '2080-03-03'), '离线唤醒行程')
  await setClock(localApp, '2080-03-02T23:59:59Z')
  await page.goto('/')
  const home = page.locator('.home-bookings')
  const entry = home.getByRole('button', { name: /离线唤醒行程.*离线门票/ })
  await expect(entry).toContainText('尚未到期')
  // 等保存后的首页刷新拿到旧时钟下的结果，再模拟唤醒时的读取失败。
  const { id, revision } = await read()
  const refreshed = page.waitForResponse(async response => {
    if (!response.ok() || !response.url().endsWith('/conversations/booking-reminders')) return false
    const { groups }: HomeBookingList = await response.json()
    return groups.today.some(item => item.conversationId === id && item.revision > revision)
  })
  await openEditor(page)
  const date = page.locator('#departure-date')
  await date.fill('2080-')
  await expect(date).toBeFocused()
  await expect.poll(async () => (await read()).data.draft != null).toBe(true)
  await refreshed
  const saved = await read()
  await page.route('**/api/conversations/booking-reminders', route => route.fulfill({ status: 503, body: '{}' }))
  await setClock(localApp, '2080-03-03T00:00:00Z')
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(home.locator('[role=alert]')).toContainText('刷新失败')
  await expect(home.locator('[data-home-ticket]').filter({ hasText: '离线唤醒行程' })).toContainText('尚未到期')
  await page.unroute('**/api/conversations/booking-reminders')
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
  await expect(home.locator('[data-home-ticket]').filter({ hasText: '离线唤醒行程' })).toContainText('已到期 · 未读')
  await expect(date).toHaveValue('2080-')
  await expect(date).toBeFocused()
  await expect(home.locator('[role=alert]')).toHaveCount(0)
  expect((await read()).revision).toBe(saved.revision)
})
async function apply(page: Page) {
  const button = page.getByRole('button', { name: '应用修改', exact: true })
  await expect(button).toBeEnabled()
  await button.press('Enter')
}

test('自动保存尚未返回时按回车应用，等草稿落盘后核对预约', async ({ page, localApp }) => {
  const read = await seed(localApp, museumTickets)
  await page.goto('/')
  let entered!: () => void, release!: () => void
  const saving = new Promise<void>(resolve => { entered = resolve })
  const resume = new Promise<void>(resolve => { release = resolve })
  const path = '**/api/conversations/' + (await read()).id
  await page.route(path, async route => {
    const request = route.request()
    if (request.method() === 'PUT' && request.postDataJSON().data.draft?.[0].activities[0].time === '10:00') {
      entered(); await resume
    }
    await route.continue()
  })
  await openEditor(page)
  await row(page, 0).getByLabel('时间', { exact: true }).fill('10:00')
  await saving
  try {
    await row(page, 0).getByLabel('备注', { exact: true }).fill('改到十点入馆')
    await apply(page)
    await expect(page.getByRole('button', { name: '正在核查并应用…' })).toBeDisabled()
    expect((await read()).data.days[0]!.activities[0]!.time).toBe('09:00')
  } finally { release() }
  await expect(overview(page)).toContainText('2 张待协调')
  expect((await read()).data.days[0]!.activities[0]).toMatchObject({ time: '10:00', description: '改到十点入馆' })
})

for (const [width, height] of [[390, 844], [960, 640], [1440, 960]]) {
  homeTest(`全键盘从添加两张票到提醒、协调、完成和重开 ${width}×${height}`, async ({ page, context, localApp, seedHome }) => {
    test.setTimeout(90_000)
    await page.setViewportSize({ width, height })
    const title = '全键盘办票'
    const read = await seedHome(data => { data.trip!.departureDate = '2081-02-02' }, title)
    await setClock(localApp, '2081-01-26T11:59:59Z')
    await page.goto('/')
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    const editor = page.getByRole('button', { name: /^(编辑当天行程|继续编辑草稿)$/ })
    await activate(page, editor)
    const form = ticketForm(page)
    for (const name of ['全键盘入馆票', '全键盘特展票']) {
      await activate(page, add(page, 0))
      await typeText(page, form.getByLabel('票名'), name)
      const enabled = form.getByLabel('开启这张票的提醒')
      await tabTo(page, enabled)
      await expect(enabled).toBeChecked()
      await page.keyboard.press('Space')
      await expect(enabled).not.toBeChecked()
      await page.keyboard.press('Space')
      if (name === '全键盘入馆票') {
        await typeText(page, form.getByLabel('提前量', { exact: true }), '7')
        await typeText(page, form.getByLabel('提醒钟点'), '20:00')
      } else {
        await tabTo(page, form.getByLabel('提前单位'))
        await page.keyboard.press('End')
        await expect(form.getByLabel('提前单位')).toHaveValue('hours')
      }
      await activate(page, form.getByRole('button', { name: '存入草稿' }))
      await expect(add(page, 0)).toBeFocused()
    }
    const applyDraft = page.getByRole('button', { name: '应用修改', exact: true })
    await activate(page, applyDraft)
    const first = homeBookings(page).getByRole('button', { name: /全键盘办票.*全键盘入馆票/ })
    await expect(first).toContainText('尚未到期')
    await setClock(localApp, '2081-01-26T12:00:00Z')
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await expect(first).toContainText('已到期 · 未读')
    await activate(page, first)
    const detail = page.getByRole('dialog', { name: title + ' · 预约提醒' })
    await activate(page, detail.getByRole('button', { name: '知道了' }))
    await expect(detail.getByRole('button', { name: '标记完成' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(first).toBeFocused()
    await activate(page, editor)
    await typeText(page, row(page, 0).getByLabel('时间', { exact: true }), '10:00')
    await activate(page, applyDraft)
    await expect(first).toContainText('待协调')
    await activate(page, first)
    await expect(detail.getByText(/原预约.*09:00/)).toBeVisible()
    await expect(detail.getByText(/新安排.*10:00/)).toBeVisible()
    await activate(page, detail.locator('summary'))
    await activate(page, detail.getByRole('button', { name: '按新安排更新这张票' }))
    const complete = detail.getByRole('button', { name: '标记完成' })
    await expect(complete).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(detail.getByText('已完成 1 张')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(first).toHaveCount(0)
    const saved = await read()
    expect(saved.data.bookingActions).toMatchObject([{ name: '全键盘入馆票', visit: { time: '10:00' } }, { name: '全键盘特展票', visit: { time: '09:00' } }])
    await page.close()
    await localApp.restart()
    await setClock(localApp, '2081-01-26T12:00:00Z')
    const reopened = await context.newPage()
    await reopened.setViewportSize({ width, height })
    await reopened.goto(localApp.url)
    await expect(reopened.locator('.startup-intro')).toHaveCount(0)
    await expect(homeBookings(reopened).getByRole('button', { name: /全键盘办票.*全键盘特展票/ })).toContainText('待协调')
    await expect(homeBookings(reopened).getByRole('button', { name: /全键盘办票.*全键盘入馆票/ })).toHaveCount(0)
    await activate(reopened, overview(reopened))
    const archive = reminders(reopened).getByText('已完成 1 张')
    await activate(reopened, archive)
    await expect(reminders(reopened).getByText('博物馆 · 全键盘入馆票')).toBeVisible()
    await reopened.keyboard.press('Escape')
    await expect(overview(reopened)).toBeFocused()
    expect(await read()).toEqual(saved)
  })
}

for (const [width, height] of [[390, 844], [960, 640], [1440, 960]]) {
  test(`逐票协调、稍后处理、改回行程与恢复上一版 ${width}×${height}`, async ({ page, localApp }) => {
    test.setTimeout(90_000)
    const read = await seed(localApp, museumTickets)
    await setClock(localApp, '2027-02-01T00:30:00Z')
    await page.setViewportSize({ width, height })
    await page.goto('/')
    const preview = draftDifferences(page)
    await openEditor(page)
    const time = row(page, 0).getByLabel('时间', { exact: true })
    await time.fill('10:00')
    await expect(preview.getByRole('region', { name: '特展票' })).toContainText('已订票')
    await expect(row(page, 0).locator('.booking-tickets')).toContainText('特展票 · 已订票 · 待协调')
    await expect(preview).toContainText('2 张票待协调')
    expect((await read()).data.days[0]!.activities[0]!.time).toBe('09:00')
    await page.getByRole('button', { name: '放弃修改' }).press('Enter')
    await expect(overview(page)).not.toContainText('待协调')
    await openEditor(page)
    await time.fill('10:00')
    await expect(preview).toBeVisible()
    await apply(page)
    await expect(overview(page)).toContainText('2 张待协调')
    await expect(page.locator('.activity-booking', { hasText: '特展票' })).toContainText('已订票 · 待协调')
    await overview(page).press('Enter')
    const general = reminders(page).getByRole('region', { name: '博物馆 · 入馆票' })
    const paid = reminders(page).getByRole('region', { name: '博物馆 · 特展票' })
    await expect(general).toContainText('已到期 · 未读')
    await expect(general.getByText(/原预约.*09:00/)).toContainText('2027-02-01 09:00')
    await expect(paid.getByText(/新安排.*10:00/)).toContainText('2027-02-01 10:00')
    const choice = paid.locator('summary')
    await choice.press('Enter')
    await expect(paid.getByRole('button', { name: '我已办妥改签，确认新安排' })).toBeVisible()
    await paid.getByRole('button', { name: '稍后处理' }).press('Enter')
    await expect(choice).toBeFocused()
    const beforeRestart = await read()
    await page.goto('about:blank')
    await localApp.restart()
    await setClock(localApp, '2027-02-01T00:30:00Z')
    await page.goto(localApp.url)
    await expect(overview(page)).toContainText('2 张待协调')
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    await overview(page).press('Enter')
    expect((await read()).revision).toBe(beforeRestart.revision)
    expect(await reminders(page).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await general.locator('summary').press('Enter')
    await general.getByRole('button', { name: '按新安排更新这张票' }).press('Enter')
    await expect(general.getByRole('button', { name: '标记完成' })).toBeFocused()
    await expect(general).toContainText('尚未到期')
    await choice.press('Enter')
    await paid.getByRole('button', { name: '保留原预约，调整行程' }).press('Enter')
    await expect(time).toBeFocused()
    await time.fill('09:00')
    await expect(preview).toContainText('1 张票待协调')
    await expect(preview.getByRole('region', { name: '入馆票' })).toBeVisible()
    await expect(preview.getByRole('region', { name: '特展票' })).toHaveCount(0)
    await expect(row(page, 0).locator('.booking-tickets')).toContainText('特展票 · 已完成')
    await apply(page)
    await expect(page.getByRole('dialog', { name: '编辑当天行程' })).toHaveCount(0)
    await expect(overview(page)).toContainText('1 张待协调')
    const restore = page.getByRole('button', { name: '恢复上一版行程' })
    await expect(restore).toBeEnabled()
    await restore.press('Enter')
    await expect.poll(async () => (await read()).data.days[0]!.activities[0]!.time).toBe('10:00')
    await overview(page).press('Enter')
    await choice.press('Enter')
    await paid.getByRole('button', { name: '我已办妥改签，确认新安排' }).press('Enter')
    await expect(reminders(page).locator('summary', { hasText: '已完成 1 张' })).toBeVisible()
    await expect(page.locator('.activity-booking', { hasText: '特展票' })).toContainText('已完成')
    await page.keyboard.press('Escape')
    await expect(overview(page)).toBeFocused()
    await expect(overview(page)).not.toContainText('待协调')
    const tickets = (await read()).data.bookingActions!
    expect(tickets.map(item => item.visit?.time)).toEqual(['10:00', '10:00'])
    expect(tickets[1]!.completedAt).toBe(beforeRestart.data.bookingActions![1]!.completedAt)
  })
}

homeTest('已订票按实际参观日期核对，出发日和第几天可以同时变化', async ({ page, seedHome }) => {
  await seedHome(data => {
    museumTickets(data)
    Object.assign(data.bookingActions![1]!.visit!, { day: 2, departureDate: '2027-01-31' })
  }, '同一参观日')
  await page.goto('/')
  await expect(page.locator('.activity-booking', { hasText: '特展票' })).toContainText('已完成')
  await openEditor(page)
  await page.getByLabel('出发日期（北京时间，选填）').fill('2027-02-02')
  await expect(row(page, 0).locator('.booking-tickets')).toContainText('特展票 · 已订票 · 待协调')
})

test('规划和执行 Agent 的离线跨日改时先存草稿，应用后逐票提示', async ({ page, localApp }) => {
  test.setTimeout(70_000)
  const read = await seed(localApp, data => {
    museumTickets(data)
    data.days.push({ day: 2, title: '第二天', subtitle: '空出上午', activities: [] })
  })
  await localApp.request('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture-model', api_key: 'fixture-key-not-real' })
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await page.getByLabel('旅行对话输入').fill('调整固定行程，保持身份，跨日')
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续编辑草稿', exact: true })).toBeEnabled({ timeout: 20_000 })
  await openEditor(page)
  await expect(draftDifferences(page)).toContainText('2027-02-02 10:15')
  const drafted = await read()
  expect(drafted.data.days[0]!.activities[0]!.id).toBe('visit-0')
  expect(drafted.data.draft![1]!.activities[0]!.id).toBe('visit-0')
  expect((await localApp.request('/conversations/' + drafted.id + '/trip/bookings')).items.every((r: { change: unknown }) => r.change === null)).toBe(true)
  await apply(page)
  await expect(overview(page)).toContainText('2 张待协调')
  await overview(page).press('Enter')
  await expect(reminders(page).getByRole('region', { name: '博物馆 · 特展票' })).toContainText('待协调 · 已订票')
  expect((await read()).data.bookingActions).toEqual(drafted.data.bookingActions)
})

test('删除后逐票结束或补回原场馆，恢复后保留办理事实', async ({ page, localApp }) => {
  const read = await seed(localApp, data => {
    museumTickets(data)
    data.days[0]!.activities[0]!.place!.id = 'baidu:fixture-museum'
    data.days[0]!.activities[0]!.time = '11:05'
    data.days[0]!.activities[1]!.time = '14:00'
    for (const ticket of data.bookingActions!) Object.assign(ticket.visit!, { placeId: 'baidu:fixture-museum', time: '11:05' })
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await openEditor(page)
  await row(page, 0).getByRole('button', { name: '删除活动' }).press('Enter')
  const confirmDelete = page.getByRole('button', { name: '确认从草稿删除' })
  await expect(confirmDelete).toBeEnabled()
  await confirmDelete.press('Enter')
  await expect(draftDifferences(page)).toContainText('活动已从行程移除')
  await apply(page)
  await expect(overview(page)).toContainText('2 张待协调')
  await overview(page).press('Enter')
  const panel = reminders(page)
  const general = panel.getByRole('region', { name: '博物馆 · 入馆票' }), paid = panel.getByRole('region', { name: '博物馆 · 特展票' })
  await general.locator('summary').press('Enter')
  await general.getByRole('button', { name: '确认结束这张本地待办' }).press('Enter')
  await expect(panel.getByText('已结束 1 张')).toBeVisible()
  await paid.locator('summary').press('Enter')
  await paid.getByRole('button', { name: '保留原预约，调整行程' }).press('Enter')
  await draftDifferences(page).getByRole('region', { name: '特展票' }).getByRole('button', { name: '补回原活动' }).press('Enter')
  await expect(page.getByLabel('搜索地点')).toHaveValue('博物馆')
  const search = page.waitForRequest('**/trip/places/search')
  await page.getByLabel('搜索地点').press('Enter')
  expect((await search).postDataJSON().restore_booking_id).toBe((await read()).data.bookingActions![1]!.id)
  await page.getByRole('radio', { name: /固定测试博物馆/ }).check()
  await expect(page.getByLabel('开始时间')).toHaveValue('11:05')
  await page.getByRole('button', { name: '保存到草稿' }).press('Enter')
  await expect(row(page, 0).getByRole('button', { name: /特展票.*已完成/ })).toBeVisible()
  await expect(row(page, 0).getByRole('button', { name: /入馆票/ })).toHaveCount(0)
  const time = row(page, 0).getByLabel('时间', { exact: true })
  await time.fill('11:00')
  await expect(row(page, 0).locator('.booking-tickets')).toContainText('已订票 · 待协调')
  await time.fill('11:06')
  await expect(time).toHaveAttribute('aria-invalid', 'true')
  await time.fill('11:05')
  await expect(row(page, 0).locator('.booking-tickets')).toContainText('特展票 · 已完成')
  await apply(page)
  await expect(overview(page)).not.toContainText('待协调')
  const restored = await read()
  expect(restored.data.days[0]!.activities[0]!.id).toBe('visit-0')
  expect(restored.data.bookingActions![0]!.endedAt).toBeTruthy()
  expect(restored.data.bookingActions![1]!.completedAt).toBe('2027-01-23T01:00:00+00:00')
})

test('改签写失败和丢应答分别核对新时段，另一窗口保留半截日期', async ({ page, context, localApp }) => {
  const read = await seed(localApp, data => { museumTickets(data); data.days[0]!.activities[0]!.time = '10:00' })
  await page.goto('/')
  await openEditor(page)
  await expect.poll(async () => (await read()).data.draft).not.toBeNull()
  const date = page.getByLabel('出发日期（北京时间，选填）')
  await date.fill('2027-')
  const other = await context.newPage()
  await other.goto(localApp.url)
  await expect(overview(other)).toContainText('2 张待协调')
  await expect(other.locator('.startup-intro')).toHaveCount(0)
  await overview(other).press('Enter')
  const paid = reminders(other).getByRole('region', { name: '博物馆 · 特展票' })
  await paid.locator('summary').press('Enter')
  let attempts = 0
  await other.route('**/trip/bookings/*/rebook', async route => {
    if (++attempts === 2) await route.fetch()
    await route.fulfill({ status: 503, json: { detail: { message: '离线改签写入应答失败' } } })
  })
  const before = await read(), confirm = paid.getByRole('button', { name: '我已办妥改签，确认新安排' })
  await confirm.press('Enter')
  await expect(reminders(other).getByRole('alert')).toContainText('离线改签写入应答失败')
  expect((await read()).revision).toBe(before.revision)
  await confirm.press('Enter')
  await expect(reminders(other).getByText('已完成 1 张')).toBeVisible()
  await expect(reminders(other).getByRole('alert')).toHaveCount(0)
  const after = await read()
  expect(after.revision).toBe(before.revision + 1)
  expect(after.data.bookingActions![1]!.visit!.time).toBe('10:00')
  await page.bringToFront()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(date).toBeFocused()
  await expect(date).toHaveValue('2027-')
  await date.fill('2027-02-03')
  await apply(page)
  await expect(page.getByRole('button', { name: '重新读取会话', exact: true })).toBeVisible()
  expect((await read()).revision).toBe(after.revision)
})

test('同 ID 换场馆不会显示原票已订，移入候选的票可定位到对应活动', async ({ page, localApp }) => {
  await seed(localApp, data => {
    museumTickets(data)
    const day = data.days[0]!, museum = day.activities[0]!, park = day.activities.pop()!
    museum.title = '新场馆'
    museum.place = { ...museum.place!, id: 'baidu:new', name: '新场馆' }
    data.candidates = [{ id: park.id, title: park.title, destination: '杭州', description: park.description, duration: park.duration, place: park.place! }]
    data.bookingActions!.push({ ...data.bookingActions![0]!, id: '00000000-0000-4000-8000-000000000003',
      name: '公园日票', activityId: park.id, visit: { placeId: park.place!.id, placeName: park.title, day: 1, time: park.time, departureDate: '2027-02-01' } })
  })
  await page.goto('/')
  await expect(overview(page)).toContainText('3 张待协调')
  await expect(page.locator('.activity-booking')).toHaveCount(0)
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await overview(page).press('Enter')
  const paid = reminders(page).getByRole('region', { name: '博物馆 · 特展票' })
  await expect(paid).toContainText('新场馆 · 2027-02-01 09:00（已换场馆）')
  await paid.locator('summary').press('Enter')
  await expect(paid.getByRole('button', { name: /确认新安排/ })).toHaveCount(0)
  const parked = reminders(page).getByRole('region', { name: '公园 · 公园日票' })
  await expect(parked).toContainText('已移入候选')
  await parked.locator('summary').press('Enter')
  await parked.getByRole('button', { name: '保留原预约，调整行程' }).press('Enter')
  await expect(page.locator('#candidate-visit-1')).toBeFocused()
  await expect(page.getByRole('button', { name: '排入草稿' })).toBeEnabled()
})

test.describe('窄屏首页提醒', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })
  for (const view of ['对话', '地图']) {
    homeTest(`从${view}打开当前行程的票后能触控关闭并回到原视图`, async ({ page, seedHome }) => {
      await seedHome(data => existingTicket(data, null), '窄屏当前行程')
      await page.goto('/')
      await expect(page.locator('.startup-intro')).toHaveCount(0)
      const tab = page.getByRole('button', { name: view, exact: true })
      await tab.tap()
      const ticket = homeBookings(page).getByRole('button', { name: /窄屏当前行程.*离线门票/ })
      await ticket.tap()
      const dialog = page.getByRole('dialog', { name: '窄屏当前行程 · 预约提醒' })
      await expect(dialog).toBeInViewport()
      await dialog.getByRole('button', { name: '关闭窗口' }).tap()
      await expect(ticket).toBeFocused()
      await expect(tab).toHaveAttribute('aria-current', 'page')
      await page.getByRole('button', { name: '行程', exact: true }).tap()
      await expect(overview(page)).toBeVisible()
    })
  }
})

homeTest('跨行程打开提醒时取消，等当前草稿保存完再回到原提醒', async ({ page, seedHome }) => {
  await seedHome(data => existingTicket(data, null), '要打开的行程')
  const read = await seedHome(data => existingTicket(data, null), '正在修改的行程')
  await page.clock.install({ time: new Date('2081-03-01T00:59:00Z') })
  await page.goto('/')
  await expect(page.locator('.trip-title')).toHaveText('正在修改的行程')
  // 暂停自动保存，让跨行程打开提醒触发这次保存。
  await page.clock.pauseAt(new Date('2081-03-01T01:00:00Z'))
  await openEditor(page)
  await row(page, 0).getByLabel('备注', { exact: true }).fill('切换前的备注')
  await page.keyboard.press('Escape')
  const entry = homeBookings(page).getByRole('button', { name: /要打开的行程.*离线门票/ })
  const path = '/api/conversations/' + (await read()).id
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**' + path, async route => { await gate; await route.continue() }, { times: 1 })
  try {
    const saving = page.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith(path))
    await entry.press('Enter')
    await saving
    await page.keyboard.press('Escape')
    await expect(entry).toBeDisabled()
  } finally {
    release()
    await page.clock.resume()
  }
  await expect(entry).toBeFocused()
  await expect(entry).toBeInViewport()
  await expect(page.locator('.trip-title')).toHaveText('正在修改的行程')
  expect((await read()).data.draft?.[0].activities[0].description).toBe('切换前的备注')
})

homeTest('页面离开时取消首页提醒，返回页面后才恢复刷新', async ({ page, localApp, seedHome }) => {
  await seedHome(data => existingTicket(data, '2080-03-03'), '重新显示的行程')
  await page.addInitScript(() => Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', { value: undefined }))
  await setClock(localApp, '2080-03-02T23:59:59Z')
  await page.goto('/')
  const ticket = page.locator('.home-bookings button').filter({ hasText: '重新显示的行程' })
  await expect(ticket).toContainText('尚未到期')
  const observed = await page.evaluate(async () => {
    const original = window.fetch
    const signals: AbortSignal[] = []
    window.fetch = (url, init) => {
      if (String(url).endsWith('/booking-reminders') && init?.signal) signals.push(init.signal)
      return original(url, init)
    }
    try {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
      const started = signals.length
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      const stopped = signals[0]?.aborted
      // 离开页面后，尚未投递的焦点和可见性事件不应再发起请求。
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      // 再次离开时，本地服务地址尚未返回，也应阻止这次读取。
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      await Promise.resolve()
      return { started, stopped, extra: signals.length - started }
    } finally { window.fetch = original }
  })
  expect(observed).toEqual({ started: 1, stopped: true, extra: 0 })
  await setClock(localApp, '2080-03-03T00:00:00Z')
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await expect(ticket).toContainText('已到期 · 未读')
  await expect(page.locator('.home-bookings [role=alert]')).toHaveCount(0)
})
