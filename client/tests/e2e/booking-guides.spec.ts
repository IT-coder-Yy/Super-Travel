import type { Page } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createWorkspace, type Conversation, type GuideSource } from '../../src/types'
import { expect, test, type LocalApp } from '../fixtures/local-app'

test.use({ reducedMotion: 'reduce', timezoneId: 'America/Los_Angeles' })

const before = '2027-01-10T11:59:59Z'
const source = 'https://museum.example/notice'
const rule = `source_hosts = ["museum.example"]
[[guide]]
id = "fixture"
city = "杭州"
name = "固定测试博物馆"
version = 1
[guide.rule]
requirement = "必须预约"
scope = "虚构规则，仅测试日间门票"
channel = "模拟馆方窗口"
release = "提前七天 20:00"
release_days = 7
release_time = "20:00"
source_url = "${source}"
source_title = "固定测试公告"
checked_on = 2026-12-01
review_by = 2027-02-01
`
const clock = (app: LocalApp, utc: string) => app.request('/test-fixture/booking-clock', 'POST', { utc })
const catalog = (app: LocalApp, text: string) => writeFile(resolve(app.dataDir, 'fixture-guides.toml'), text)

async function seed(app: LocalApp, page: Page, departureDate: string | null = '2027-01-16', policy = rule, saved?: GuideSource) {
  await app.reset()
  await clock(app, before)
  await page.clock.setFixedTime(new Date(before))
  await catalog(app, policy)
  const doc: Conversation = await app.request('/conversations', 'POST', { title: '本地预约演算',
    data: { schema: 1, days: [], draft: null, selectedDay: 2, messages: [], favorites: [] } })
  doc.data.trip = { destination: '杭州', summary: '两天各参观一次', generatedAt: '2026-12-01T00:00:00Z', departureDate }
  if (saved) doc.data.bookingGuides = { 'visit-2': saved }
  const name = '固定测试博物馆'
  doc.data.days = [1, 2].map(day => ({ day, title: '第' + day + '天', subtitle: '测试', activities: [
    { id: 'visit-' + day, title: name, time: '13:00', duration: '约 60 分钟', description: '模拟行程', x: 0, y: 0,
      place: { id: 'baidu:fixture-museum', name, address: '模拟地点', latitude: 30.25, longitude: 120.1, coordinateSystem: 'wgs84', provider: 'baidu' } },
  ] }))
  await writeFile(resolve(app.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc))
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  return () => app.request('/conversations/' + doc.id) as Promise<Conversation>
}

const entry = (page: Page) => page.getByRole('button', { name: '查看固定测试博物馆的预约攻略' })
const guide = (page: Page) => page.getByRole('region', { name: '预约攻略' })
const form = (page: Page) => page.getByRole('dialog', { name: '添加订票待办' })

const pinned = {
  query: { name: '固定测试博物馆', place_id: 'baidu:fixture-museum', visit_date: '2027-01-17' },
  id: 'fixture', version: 1, checked_on: '2026-12-01', source_title: '固定测试公告', source_url: source,
}

test('放弃已改期且仍在编辑的草稿，立即恢复正式行程的历史依据', async ({ page, localApp }) => {
  const read = await seed(localApp, page, undefined, rule.replace('version = 1', 'version = 2').replaceAll('20:00', '16:30'), pinned)
  await page.getByRole('button', { name: '编辑当天行程' }).click()
  await page.locator('#departure-date').fill('2027-01-18')
  await expect.poll(async () => (await read()).data.draftBookingGuides?.['visit-2']?.version).toBe(2)
  await page.locator('#time-visit-2').fill('14:00')
  await page.getByRole('button', { name: '放弃修改' }).click()
  await entry(page).click()
  await expect(guide(page)).toContainText('历史依据 · 待复核')
  await expect(guide(page)).not.toContainText('16:30')
  await expect(guide(page).getByRole('button', { name: '添加订票提醒' })).toHaveCount(0)
  const { data } = await read()
  expect(data.draftBookingGuides).toBeUndefined()
  expect(data.bookingGuides?.['visit-2']).toEqual(pinned)
})

test('首次存票后攻略更新，无需刷新就能看见历史依据', async ({ page, localApp }) => {
  const read = await seed(localApp, page)
  await entry(page).click()
  await guide(page).getByRole('button', { name: '添加订票提醒' }).click()
  await form(page).getByRole('button', { name: '存入草稿' }).click()
  await expect(form(page)).toHaveCount(0)
  expect((await read()).data.draftBookingGuides?.['visit-2']).toEqual(pinned)
  await page.keyboard.press('Escape')
  await catalog(localApp, rule.replace('version = 1', 'version = 2').replaceAll('20:00', '21:00'))
  await entry(page).click()
  await expect(guide(page)).toContainText('历史依据 · 待复核')
  await expect(guide(page)).not.toContainText('21:00')
  await expect(guide(page).getByRole('button', { name: '添加订票提醒' })).toHaveCount(0)
})

test('未核实的学生票不展示普通票攻略或推荐放票时间', async ({ page, localApp }) => {
  const policy = rule.replace('[guide.rule]', 'default_ticket = "普通散客"\n[guide.rule]')
  await seed(localApp, page, undefined, policy, { query: { ...pinned.query, ticket: '学生票' } })
  await entry(page).click()
  await expect(guide(page)).toContainText('学生票 · 预约待核实')
  await expect(guide(page)).toContainText('本地暂未收录这个票种的预约规则')
  await expect(guide(page)).not.toContainText('20:00')
  await expect(guide(page).getByRole('link')).toHaveCount(0)
  await expect(guide(page).getByRole('button', { name: '手填订票提醒' })).toBeEnabled()
})

test('按同一次到访保存的馆区和票种核对攻略，不沿用到另一日', async ({ page, localApp }) => {
  const policy = rule.replace('[guide.rule]', 'branch = "东馆"\nticket = "普通票"\n[guide.rule]')
  await seed(localApp, page, undefined, policy, { ...pinned, query: { ...pinned.query, branch: '东馆', ticket: '普通票' } })
  await entry(page).click()
  await expect(guide(page)).toContainText('2027-01-10 20:00')
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: '第 1 天' }).click()
  await entry(page).click()
  await expect(guide(page)).toContainText('请核对场馆、馆区或票种')
})

for (const [width, height] of [[1440, 960], [960, 640], [390, 844]]) {
  test(`仅确认后写入第二天的提醒，来源与键盘回焦 ${width}×${height}`, async ({ page, localApp }, info) => {
    await page.setViewportSize({ width, height })
    const outbound: string[] = []
    page.on('request', request => { if (request.url().startsWith(source)) outbound.push(request.url()) })
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (url: string) => { document.body.dataset.copied = url } },
    }))
    const read = await seed(localApp, page)
    const original = await read()
    await entry(page).press('Enter')
    const card = guide(page)
    await expect(card).toContainText('2027-01-10 20:00（北京时间）')
    await expect(card).toContainText('核查于 2026-12-01')
    const link = card.getByRole('link', { name: '固定测试公告' })
    await expect(link).toHaveAttribute('href', source)
    await expect(link).toHaveAttribute('rel', /noreferrer/)
    await card.getByRole('button', { name: '复制出处' }).press('Shift+Tab')
    await expect(link).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(card.getByRole('button', { name: '复制出处' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.locator('body')).toHaveAttribute('data-copied', source)
    const add = card.getByRole('button', { name: '添加订票提醒' })
    await page.keyboard.press('Tab')
    await expect(add).toBeFocused()
    await expect.poll(() => card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('guide.png') })
    await add.press('Enter')
    const editor = form(page)
    await expect(editor.getByLabel('票名')).toHaveValue('固定测试博物馆门票')
    await expect(editor.getByLabel('提前量', { exact: true })).toHaveValue('7')
    await expect(editor.getByLabel('提醒钟点')).toHaveValue('20:00')
    await editor.getByLabel('票名').fill('取消这张票')
    await editor.getByRole('button', { name: '取消' }).press('Enter')
    await expect(add).toBeFocused()
    expect(await read()).toEqual(original)
    await add.press('Enter')
    const changed = width === 960
    if (changed) {
      await editor.getByLabel('票名').fill('入馆')
      await editor.getByLabel('提前量', { exact: true }).fill('5')
      await editor.getByLabel('提醒钟点').fill('09:15')
    }
    await editor.getByRole('button', { name: '存入草稿' }).press('Enter')
    await expect(add).toBeFocused()
    const draft = await read()
    const ticket = draft.data.draftBookingActions![0]
    expect(ticket.visit).toMatchObject({ day: 2, time: '13:00', placeId: 'baidu:fixture-museum' })
    expect(ticket.activityId).toBe('visit-2')
    expect(ticket.reminder).toMatchObject({ amount: changed ? 5 : 7, time: changed ? '09:15' : '20:00' })
    const reminders = async () => (await localApp.request('/conversations/' + draft.id + '/trip/bookings')).items
    expect(await reminders()).toEqual([])
    expect(JSON.stringify(await localApp.request('/conversations/booking-reminders'))).not.toContain(ticket.id)
    await page.keyboard.press('Escape')
    await expect(entry(page)).toBeFocused()
    await page.getByRole('button', { name: '继续编辑草稿', exact: true }).press('Enter')
    await page.getByRole('button', { name: '应用修改', exact: true }).press('Enter')
    await expect.poll(async () => (await read()).data.bookingActions).toEqual([ticket])
    const time = changed ? '2027-01-12 09:15' : '2027-01-10 20:00'
    expect(await reminders()).toEqual([expect.objectContaining({ state: 'upcoming', dueTime: time })])
    await clock(localApp, changed ? '2027-01-12T01:15:00Z' : '2027-01-10T12:00:00Z')
    expect(await reminders()).toEqual([expect.objectContaining({ state: 'due', dueTime: time })])
    expect(JSON.stringify(await localApp.request('/conversations/booking-reminders')).split(ticket.id)).toHaveLength(2)
    expect(outbound).toEqual([])
  })
}

test('本地咨询给出出处，不改行程，不写预约', async ({ page, localApp }) => {
  const read = await seed(localApp, page)
  const beforeChat = await read()
  const directory = async () => (await localApp.request('/test-fixture/state')).calls.directory ?? 0
  const beforeLookup = await directory()
  await localApp.request('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture', api_key: 'fixture' })
  await page.getByLabel('旅行对话输入').fill('固定测试博物馆怎么预约')
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  const reply = page.locator('.guide-reply')
  await expect(reply).toContainText('模拟馆方窗口')
  await expect(reply).toContainText('提前七天 20:00')
  await expect(reply.getByRole('link')).toHaveAttribute('href', source)
  const { data } = await read()
  expect(await directory()).toBe(beforeLookup)
  expect(data.days).toEqual(beforeChat.data.days)
  expect(data.agent).toMatchObject({ status: 'completed', external_calls: 0, guide_calls: 1 })
  expect(data.draft).toBeNull()
  expect(data.bookingActions).toBeUndefined()
})

for (const [scenario, date, policy, display] of [
  ['无出发日', null, rule, '待补出发日期'],
  ['限期公告缺日期', null, rule + 'valid_through = 2027-01-31\n', '请补充到访日期'],
  ['跨月', '2027-01-31', rule, '2027-01-25 20:00'],
  ['已过期', '2027-01-15', rule, '已过放票时刻'],
  ['当天放票', '2027-01-16', rule.replace('days = 7', 'days = 0'), '无法用整天提前量表示'],
  ['不定期', '2027-01-16', rule.replace(/release.*\n/g, ''), '没有可用的固定放票时刻'],
  ['免预约', '2027-01-16', rule.replace('必须预约', '无需预约'), '无需预约'],
] as const) {
  test('提醒适用边界 · ' + scenario, async ({ page, localApp }) => {
    const read = await seed(localApp, page, date, policy)
    const original = await read()
    await entry(page).click()
    await expect(guide(page)).toContainText(display)
    if (scenario === '免预约') {
      await expect(guide(page).getByRole('button', { name: /订票提醒/ })).toHaveCount(0)
    } else {
      await guide(page).getByRole('button', { name: /订票提醒/ }).click()
      const planned = scenario === '无出发日' || scenario === '跨月'
      await expect(form(page).getByLabel('提前量', { exact: true })).toHaveValue(planned ? '7' : '')
      await expect(form(page).getByLabel('提醒钟点')).toHaveValue(planned ? '20:00' : '')
    }
    expect(await read()).toEqual(original)
  })
}

test('迟到的攻略和另一窗口的修改都不覆盖手填内容', async ({ page, context, localApp }) => {
  const read = await seed(localApp, page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/booking-guides/query', async route => { await gate; await route.continue() })
  await entry(page).press('Enter')
  await guide(page).getByRole('button', { name: '手填订票提醒' }).press('Enter')
  const editor = form(page)
  await editor.getByLabel('票名').fill('手填票')
  await editor.getByLabel('提前量', { exact: true }).fill('3')
  await editor.getByLabel('提醒钟点').fill('08:35')
  release()
  await expect(page.locator('.guide-release')).toContainText('2027-01-10 20:00')
  const other = await context.newPage()
  await other.goto(localApp.url)
  await expect(other.locator('.startup-intro')).toHaveCount(0)
  await entry(other).press('Enter')
  await guide(other).getByRole('button', { name: '添加订票提醒' }).press('Enter')
  await form(other).getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(form(other)).toHaveCount(0)
  const saved = await read()
  await editor.getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(editor.getByRole('alert')).toContainText('会话已被更新')
  await editor.getByRole('button', { name: '重新读取会话' }).press('Enter')
  await editor.getByRole('button', { name: '确认重新读取会话' }).press('Enter')
  await expect(editor.getByRole('status')).toContainText('已读取最新行程')
  await expect(editor.getByLabel('票名')).toHaveValue('手填票')
  await expect(editor.getByLabel('提醒钟点')).toHaveValue('08:35')
  await expect(editor.getByLabel('提前量', { exact: true })).toHaveValue('3')
  expect(await read()).toEqual(saved)
  await editor.getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(editor).toHaveCount(0)
  expect((await read()).data.draftBookingActions?.map(item => item.name)).toEqual(['固定测试博物馆门票', '手填票'])
})

test('写入后丢失回执只存一次，重启后旧依据不冒充最新规则', async ({ page, localApp }) => {
  const read = await seed(localApp, page)
  const original = await read()
  let writes = 0
  await page.route('**/api/conversations/' + original.id, async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    writes++
    const stored = await route.fetch()
    expect(stored.ok()).toBe(true)
    await route.abort('failed')
  })
  await entry(page).press('Enter')
  await guide(page).getByRole('button', { name: '添加订票提醒' }).press('Enter')
  await form(page).getByRole('button', { name: '存入草稿' }).press('Enter')
  await expect(form(page)).toHaveCount(0)
  const saved = await read()
  expect(saved.revision).toBe(original.revision + 1)
  expect(writes).toBe(1)
  expect(saved.data.draftBookingGuides?.['visit-2'].version).toBe(1)
  await page.goto('about:blank')
  await localApp.restart()
  await clock(localApp, before)
  for (const policy of [rule.replace('version = 1', 'version = 2').replaceAll('20:00', '16:30'),
    rule.replace('2027-02-01', '2027-01-09'), '']) {
    await catalog(localApp, policy)
    await page.goto(localApp.url)
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    await entry(page).press('Enter')
    await expect(guide(page)).toContainText('历史依据 · 待复核')
    await expect(guide(page).getByRole('link')).toHaveAttribute('href', source)
    await expect(guide(page)).not.toContainText('16:30')
    await expect(guide(page).getByRole('button', { name: '添加订票提醒' })).toHaveCount(0)
    await expect(page.getByRole('dialog')).toContainText('提前 7 天 · 20:00')
    expect(await read()).toEqual(saved)
  }
})

test('自动匹配的预约随草稿确认，地图和示例往返后仍能改时、恢复并保留手选公交', async ({ page, localApp }) => {
  test.setTimeout(90_000)
  const api = localApp.request
  const preferences = '/travel-preferences'
  const initial = await api(preferences)
  const profile = await api(preferences, 'PUT', { expected_revision: initial.revision, preferences: {
    ...initial.preferences, enabled: true, budgetAmountFen: 300000, interests: ['自然风光', '博物馆'], preferredTransport: 'transit',
  } })
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const day = (n: number) => page.getByRole('tab', { name: '第 ' + n + ' 天' }).press('Enter')
  const input = page.getByLabel('旅行对话输入')
  const send = async (message: string) => {
    await input.fill(message)
    await click('发送消息')
    await expect(input).toHaveValue('')
  }
  try {
    await localApp.reset()
    await api('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture', api_key: 'fixture' })
    await clock(localApp, before)
    await page.clock.setFixedTime(new Date(before))
    await catalog(localApp, rule.replace('固定测试博物馆', '固定测试湖滨'))
    await api('/test-fixture/routes', 'POST', { profile: 'options' })
    const { id } = await api('/conversations', 'POST', { title: '杭州预约联测', data: createWorkspace() })
    const read = () => api('/conversations/' + id) as Promise<Conversation>
    const tickets = async () => (await api('/conversations/' + id + '/trip/bookings')).items
    await page.goto('/')
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    await send('从上海出发，2027 年 1 月 16 日去杭州玩两天，预算 5000 元，不去博物馆')
    await expect(page.getByLabel('Agent 任务进度')).toContainText('任务已完成')
    const { data } = await read()
    const lake = data.days[1].activities[0]
    expect(data.bookingGuides).toEqual({ [lake.id]: expect.objectContaining({ id: 'fixture' }) })
    expect(data.agent).toMatchObject({ guide_calls: 1, external_calls: 2 })
    await day(2)
    const detail = '查看固定测试湖滨的预约攻略与实景'
    await click(detail)
    await expect(guide(page)).toContainText('2027-01-10 20:00')
    await click('添加订票提醒')
    await click('存入草稿')
    await expect(guide(page).getByRole('button', { name: '添加订票提醒' })).toBeFocused()
    await page.keyboard.press('Escape')
    expect(await tickets()).toEqual([])
    await day(1)
    await click('继续编辑草稿')
    await click('比较公交方案')
    await click('查询公交方案')
    await page.getByRole('radio', { name: /方案 2/ }).check()
    await click('保存方案到草稿')
    await click('应用修改')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(await tickets()).toMatchObject([{ state: 'upcoming', booked: false }])
    const due = '2027-01-10T12:00:00Z'
    await clock(localApp, due)
    await page.clock.setFixedTime(new Date(due))
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await expect(page.locator('.booking-overview')).toContainText('1 张到期未读')
    await page.locator('.booking-overview').click()
    await click('标记完成')
    await expect(page.getByText('已完成 1 张', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')

    await day(2)
    await send('只把第二天最后一站推迟 15 分钟')
    await expect(page.locator('.draft-label')).toBeVisible()
    await input.fill('未发出的补充')
    await page.setViewportSize({ width: 390, height: 844 })
    await click('行程')
    await click(detail)
    await click('在地图查看')
    await expect(page.locator('.real-map-marker.is-selected')).toHaveAttribute('title', lake.title)
    await click('返回详情')
    await expect(guide(page)).toContainText('固定测试公告')
    await page.keyboard.press('Escape')
    const draft = await read()
    expect(draft.data.days[0].activities[1].incomingRoute?.selection).toBe('user')
    expect(draft.data.days[1].activities[0].time).toBe('09:00')
    expect(draft.data.draft?.[1].activities[0].time).toBe('09:15')
    const calls = async () => (await api('/test-fixture/state')).calls
    const baseline = await calls()
    await click('看示例')
    await click('跳到结果')
    await expect(page.locator('.replay-result')).toContainText('杭州灵隐飞来峰')
    expect(await calls()).toEqual(baseline)
    await click('退出示例')
    await click('对话')
    await expect(input).toHaveValue('未发出的补充')
    expect(await read()).toEqual(draft)
    await click('行程')
    await click('继续编辑草稿')
    await click('应用修改')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(await tickets()).toMatchObject([{ booked: true, change: { kind: 'rescheduled', current: { time: '09:15' } } }])
    await click('恢复上一版行程')
    await expect.poll(async () => (await read()).data.days).toEqual(draft.data.days)
    expect((await read()).data.bookingGuides).toEqual(draft.data.bookingGuides)
    expect(await tickets()).toMatchObject([{ booked: true, change: null }])
    expect(await api(preferences)).toEqual(profile)
  } finally {
    await api('/test-fixture/booking-clock', 'POST', {})
    await api('/test-fixture/routes', 'POST', { profile: null })
    await api(preferences, 'PUT', { expected_revision: profile.revision, preferences: initial.preferences })
  }
})
