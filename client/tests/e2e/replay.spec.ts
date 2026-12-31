import type { Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { examples, readExamples } from '../../src/replay'
import type { Conversation } from '../../src/types'
import { expect, mockDesktopClose, test, type DesktopWindow, type LocalApp } from '../fixtures/local-app'

test.use({ reducedMotion: 'reduce' })

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const player = (page: Page) => page.getByRole('dialog', { name: '行程示例' })
const before = '2027-01-10T11:59:30Z'
const due = '2027-01-10T12:00:30Z'
const clock = (app: LocalApp, utc: string) => app.request('/test-fixture/booking-clock', 'POST', { utc })

async function start(page: Page) {
  await page.clock.install({ time: new Date('2027-01-10T11:58:00Z') })
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await expect(page.locator('.storage-indicator .online')).toHaveCount(1)
  await page.clock.pauseAt(new Date(before))
}

test('只接收版本、连续步骤、唯一终态和结果完整的展示包', () => {
  const [a, b] = examples
  expect(examples).toHaveLength(2)
  expect(readExamples(null)).toEqual([])
  expect(readExamples([])).toEqual([])
  const [first, second] = a.steps, last = a.steps.at(-1)!
  const broken = [{ version: 2 }, { id: '' }, { recorded: '' }, { steps: [] }, { steps: [first, first, last] },
    { steps: [second, first, last] }, { steps: [first, second] }, { steps: [{ ...first, done: true }, ...a.steps.slice(1)] },
    { result: [] }, { result: null }, { result: [{ ...a.result[0], stops: [] }] }, { notes: null }]
  for (const change of broken) expect(readExamples([null, { ...a, ...change }, b, b])).toEqual([b])
})

test('首步前跳转、暂停、变速和正常结束的结果一致，换例和退出清除旧进度', async ({ page, localApp }) => {
  await localApp.reset()
  await start(page)
  const entry = button(page, '看示例'), dialog = player(page)
  const progress = dialog.getByRole('progressbar'), status = dialog.locator('.replay-controls').getByRole('status')
  const result = dialog.getByRole('region', { name: '行程结果' })
  await entry.press('Enter')
  await expect(status).toHaveText('播放中 · 0/6')
  await button(page, '跳到结果').press('Enter')
  await expect(result).toContainText('杭州灵隐飞来峰')
  const expected = await result.innerText()
  await button(page, '重播').click()
  await page.clock.runFor(2300)
  await button(page, '暂停').click()
  await expect(status).toHaveText('已暂停 · 1/6')
  const value = await progress.getAttribute('value')
  await page.clock.fastForward(9000)
  await button(page, '2×').click()
  await expect(progress).toHaveAttribute('value', value!)
  await button(page, '继续').click()
  await page.clock.runFor(1200)
  await expect(status).toHaveText('播放中 · 2/6')
  await button(page, '1×').click()
  await page.clock.runFor(8800)
  await expect(status).toHaveText('已完成 · 6/6')
  expect(await result.innerText()).toEqual(expected)
  await button(page, '重播').click()
  await button(page, '暂停').click()
  await button(page, '跳到结果').click()
  await page.clock.fastForward(9000)
  expect(await result.innerText()).toEqual(expected)
  await expect(dialog.locator('.replay-stop')).toHaveCount(12)
  for (const item of [...examples, ...examples]) {
    await button(page, item.title).click()
    await button(page, '重播').click()
    await page.clock.runFor(500)
  }
  await button(page, '暂停').click()
  await page.clock.fastForward(8000)
  await expect(status).toHaveText('已暂停 · 0/6')
  await button(page, '继续').click()
  await page.clock.runFor(13200)
  await expect(result).toContainText('金沙遗址博物馆全馆暂停开放')
  await expect(result.locator('.replay-stop')).toHaveCount(15)
  await expect(result).not.toContainText('灵隐寺')
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  await entry.press('Enter')
  await expect(status).toHaveText('播放中 · 0/6')
  await button(page, '退出示例').press('Enter')
  await page.clock.fastForward(8000)
  await expect(dialog).toHaveCount(0)
  await expect(entry).toBeFocused()
})

for (const [width, height] of [[1440, 960], [960, 640], [390, 844], [740, 360]]) {
  test(`只读示例布局和键盘 ${width}×${height}`, async ({ page, localApp }, info) => {
    await localApp.reset()
    await page.setViewportSize({ width, height })
    await page.goto('/')
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    await expect(page.locator('.storage-indicator .online')).toHaveCount(1)
    const entry = button(page, '看示例'), dialog = player(page)
    await entry.press('Enter')
    await expect(button(page, '退出示例')).toBeFocused()
    await button(page, '暂停').press('Space')
    await expect(dialog).toContainText('只读 · 2026-10-05 录制')
    await page.screenshot({ path: info.outputPath('paused.png') })
    await dialog.locator('.replay-content').evaluate(el => { el.scrollTop = el.scrollHeight })
    await button(page, '跳到结果').press('Enter')
    await expect(dialog).toContainText('预约攻略 · 整理时补充')
    await expect(dialog.getByText('楼外楼(杭州西湖风景名胜区店)')).toBeInViewport()
    await expect(button(page, '跳到结果')).toBeFocused()
    await expect(button(page, '跳到结果')).toBeDisabled()
    await expect(dialog.locator('input,textarea,a,[contenteditable=true]')).toHaveCount(0)
    for (const item of [dialog, dialog.locator('.replay-content'), dialog.locator('.replay-controls')]) {
      expect(await item.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    }
    await expect(button(page, '退出示例')).toBeInViewport()
    await expect(button(page, '重播')).toBeInViewport()
    await page.screenshot({ path: info.outputPath('result.png') })
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab')
      await expect(page.locator('.app-shell :focus')).toHaveCount(0)
    }
    await page.keyboard.press('Escape')
    await expect(entry).toBeFocused()
  })
}

async function seed(app: LocalApp) {
  await app.reset()
  await clock(app, before)
  const doc: Conversation = await app.request('/conversations', 'POST', { title: '回放隔离验收',
    data: { schema: 1, days: [], draft: null, selectedDay: 1, messages: [], favorites: [] } })
  doc.data.trip = { destination: '杭州', summary: '两日漫游', generatedAt: '2026-12-26T12:00:00Z', departureDate: '2027-01-16' }
  doc.data.days = [1, 2].map(day => ({ day, title: '第' + day + '天', subtitle: '模拟参观', activities: [
    { id: 'visit-' + day, title: '模拟展馆' + day, time: '13:00', duration: '约 60 分钟', description: '正式行程', x: 0, y: 0,
      place: { id: 'baidu:fixture-' + day, name: '模拟展馆' + day, address: '测试地址', latitude: 30.25, longitude: 120.1, coordinateSystem: 'wgs84', provider: 'baidu' } },
  ] }))
  doc.data.messages = Array.from({ length: 24 }, (_, i) => ({ id: 'msg-' + i, role: 'user', content: '保留历史消息 ' + i }))
  await writeFile(resolve(app.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc))
  const path = '/conversations/' + doc.id
  const ticket = { id: randomUUID(), activityId: 'visit-2', name: '正式门票', reminder: { enabled: true, amount: 7, unit: 'days', time: '20:00' } }
  const save = (base: Conversation, name: string) => app.request(path, 'PUT', {
    expected_revision: base.revision, title: base.title,
    data: { ...base.data, draft: base.data.days, draftBookingActions: [{ ...ticket, name }] },
  })
  const draft = await save(doc, ticket.name)
  const applied = await app.request(path + '/trip/apply', 'POST', { expected_revision: draft.revision })
  const current: Conversation = await save(applied, '待确认的修改')
  return { current, path, read: () => app.request(path) as Promise<Conversation> }
}

async function snapshot(dir: string) {
  const files: Record<string, { mtimeMs: number; sha256: string }> = {}
  for (const file of await readdir(dir, { recursive: true })) {
    if (file === '.backend.lock' || file.startsWith('frontend')) continue
    const name = resolve(dir, file), meta = await stat(name)
    if (meta.isFile()) files[file] = { mtimeMs: meta.mtimeMs, sha256: createHash('sha256').update(await readFile(name)).digest('hex') }
  }
  return files
}

test('跨过保存和整分刷新时刻，播放中无请求或落盘，退出后只提醒一次并恢复工作台', async ({ page, localApp }, info) => {
  const { current, read } = await seed(localApp)
  const { preferences, revision } = await localApp.request('/travel-preferences')
  await localApp.request('/travel-preferences', 'PUT', { preferences: { ...preferences, enabled: true, pace: 'relaxed' }, expected_revision: revision })
  const requests: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.protocol.startsWith('http')) requests.push(request.method() + ' ' + (url.hostname === '127.0.0.1' ? url.pathname : url.hostname))
  })
  await page.addInitScript(() => {
    navigator.geolocation.getCurrentPosition = () => { document.body.dataset.located = String(Number(document.body.dataset.located || 0) + 1) }
  })
  await start(page)
  const overview = page.locator('.booking-overview')
  await expect(overview).toContainText('1 张待办')
  const day = page.getByRole('tab', { name: '第 2 天' }), entry = button(page, '看示例')
  await day.click()
  await page.locator('.activity').first().click()
  const input = page.getByLabel('旅行对话输入')
  await input.fill('这条尚未发送')
  const history = page.locator('.chat-messages')
  await page.clock.runFor(350)
  await history.evaluate(el => { el.scrollTop = 37 })
  const files = await snapshot(localApp.dataDir)
  expect(Object.keys(files)).toContain('travel-profile.json')
  const pre = requests.splice(0)
  await entry.click()
  await button(page, '暂停').click()
  await expect(page.locator('.app-shell')).toBeHidden()
  await clock(localApp, due)
  await page.clock.fastForward(65_000)
  await page.evaluate(() => {
    for (const event of ['focus', 'pageshow', 'resize']) window.dispatchEvent(new Event(event))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await button(page, '跳到结果').click()
  await page.clock.runFor(1500)
  await expect(player(page)).not.toContainText('正式门票')
  await expect(page.locator('body')).toHaveAttribute('data-located', '1')
  const inPlayback = await snapshot(localApp.dataDir)
  expect(inPlayback).toEqual(files)
  const during = requests.splice(0)
  expect(during).toEqual([])
  await expect(player(page).locator('img')).toHaveCount(0)
  await button(page, '退出示例').click()
  await expect(entry).toBeFocused()
  await expect(day).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.activity.selected')).toContainText('模拟展馆2')
  await expect(page.locator('.activity.selected')).toContainText('待确认的修改')
  await expect(input).toHaveValue('这条尚未发送')
  expect(await history.evaluate(el => el.scrollTop)).toBe(37)
  await expect(overview).toContainText('1 张到期未读')
  await expect(page.locator('[data-home-ticket]').filter({ hasText: current.title })).toHaveCount(1)
  await page.clock.runFor(1100)
  await expect.poll(async () => (await read()).revision).toBe(current.revision + 1)
  const saved = await read()
  expect(saved.data.selectedDay).toBe(2)
  expect(saved.data.bookingActions).toEqual(current.data.bookingActions)
  expect(saved.data.draftBookingActions).toEqual(current.data.draftBookingActions)
  expect(saved.data.draft).toEqual(current.data.draft)
  expect(saved.data.messages).toEqual(current.data.messages)
  await overview.click()
  await expect(page.getByRole('dialog', { name: '本行程预约提醒' }).getByText(/已到期 · 未读/)).toHaveCount(1)
  expect((await localApp.request('/conversations/' + current.id + '/trip/bookings')).items).toHaveLength(1)
  const after = await snapshot(localApp.dataDir)
  expect(requests.filter(req => req.startsWith('PUT '))).toHaveLength(1)
  expect(after['travel-profile.json']).toEqual(files['travel-profile.json'])
  await writeFile(info.outputPath('isolation.json'), JSON.stringify({ pre, during, post: requests,
    files: { before: files, during: inPlayback, after } }, null, 2))
})

test('正在写入时等待，取消等待或保存失败均不进入，成功后才播放', async ({ page, localApp }) => {
  const { current, read } = await seed(localApp)
  await start(page)
  const entry = button(page, '看示例')
  for (const mode of ['cancel', 'fail', 'success']) {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/conversations/' + current.id, async route => {
      await pending
      return mode === 'fail' ? route.fulfill({ status: 422, json: { detail: '本次保存失败' } }) : route.continue()
    }, { times: 1 })
    await button(page, '保存行程').click()
    await entry.click()
    await expect(page.getByRole('dialog', { name: '正在等待行程保存' })).toBeVisible()
    await expect(player(page)).toHaveCount(0)
    if (mode === 'cancel') await page.keyboard.press('Escape')
    release()
    if (mode === 'success') await expect(player(page)).toBeVisible()
    else {
      await expect(button(page, '保存行程')).toBeEnabled()
      if (mode === 'fail') await expect(page.getByText('本次保存失败', { exact: true })).toBeVisible()
      await expect(player(page)).toHaveCount(0)
    }
  }
  expect((await read()).revision).toBe(current.revision + 2)
})

test('发送消息时说明暂缓原因，不取消任务或丢弃输入', async ({ page, localApp }) => {
  await seed(localApp)
  await start(page)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/conversations/*/messages', async route => {
    await pending
    await route.fulfill({ status: 503, body: '{}' })
  })
  const input = page.getByLabel('旅行对话输入')
  await input.fill('保留这条消息')
  await button(page, '发送消息').click()
  await button(page, '看示例').click()
  await expect(page.getByText(/正在生成行程，请等任务结束/)).toBeVisible()
  await expect(player(page)).toHaveCount(0)
  release()
  await expect(input).toBeEditable()
  await expect(input).toHaveValue('保留这条消息')
})

test('其他窗口更新后，先确认再重读，取消时本地修改保留且不覆盖新版本', async ({ page, localApp }) => {
  const { current, path, read } = await seed(localApp)
  await start(page)
  const day = page.getByRole('tab', { name: '第 2 天' })
  await day.click()
  await page.getByLabel('旅行对话输入').fill('留在当前窗口')
  await button(page, '看示例').click()
  await expect(player(page)).toBeVisible()
  const other = await localApp.request(path, 'PUT', { expected_revision: current.revision, title: '来自另一个窗口', data: current.data })
  await page.keyboard.press('Escape')
  const dialog = page.getByRole('dialog', { name: '核对行程版本' })
  await expect(dialog).toContainText('其他窗口修改')
  await button(page, '重新读取会话').click()
  await button(page, '保留本地输入').click()
  await page.keyboard.press('Escape')
  await expect(day).toHaveAttribute('aria-selected', 'true')
  await page.clock.fastForward(3000)
  expect(await read()).toEqual(other)
  await button(page, '看示例').click()
  await expect(dialog).toBeVisible()
  await button(page, '重新读取会话').click()
  await button(page, '确认重新读取会话').click()
  await expect(page.locator('.trip-title')).toHaveText(other.title)
  await expect(day).toHaveAttribute('aria-selected', 'false')
  await expect(page.getByLabel('旅行对话输入')).toHaveValue('留在当前窗口')
  expect(await read()).toEqual(other)
})

test('回放时仍保护未保存内容，桌面关窗保存失败可重试', async ({ page, localApp }) => {
  const { current, read } = await seed(localApp)
  await mockDesktopClose(page, localApp.connection)
  await start(page)
  let photos = 0, releasePhotos!: () => void
  const pendingPhotos = new Promise<void>(resolve => { releasePhotos = resolve })
  await page.route('**/api/place-photos/search', async route => {
    if (route.request().postDataJSON().name === '模拟展馆2') {
      photos++
      await pendingPhotos
    }
    await route.fulfill({ json: null })
  })
  await page.getByRole('tab', { name: '第 2 天' }).click()
  await expect.poll(() => photos).toBe(1)
  await button(page, '看示例').click()
  await expect(player(page)).toBeVisible()
  expect(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(false)
  await page.route('**/api/conversations/' + current.id, route => route.fulfill({ status: 422, body: '{}' }), { times: 1 })
  const close = () => page.evaluate(() => (window as DesktopWindow).requestClose())
  await close()
  await expect(page.locator('body')).toHaveAttribute('data-destroyed', '0')
  await expect(page.getByText(/保存失败，窗口仍保持打开/)).toBeVisible()
  expect((await read()).revision).toBe(current.revision)
  // 播放中止了未完成的查图。保存失败返回工作台后才允许重试。
  await expect.poll(() => photos).toBe(2)
  await button(page, '看示例').click()
  let writes = 0, release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/conversations/' + current.id, async route => {
    if (route.request().method() === 'PUT') { writes++; await pending }
    await route.continue()
  })
  const closing = close()
  await expect.poll(() => writes).toBe(1)
  await page.clock.runFor(2500)
  const searchesDuringSave = photos
  releasePhotos()
  release()
  await closing
  expect(searchesDuringSave).toBe(2)
  await expect(page.locator('body')).toHaveAttribute('data-destroyed', '1')
  await expect(button(page, '保存行程')).toBeEnabled()
  expect(writes).toBe(1)
  expect((await read()).data.selectedDay).toBe(2)
})

// 换掉示例使用的所有资料，确认只有主动发送后才按新地点和日期查本机规则。
const freshGuide = `source_hosts = ["museum.example"]
[[guide]]
id = "new-museum"
city = "杭州"
name = "固定测试博物馆"
version = 9
[guide.rule]
requirement = "无需预约"
scope = "只适用于固定模型选出的新馆"
source_url = "https://museum.example/new"
source_title = "新馆测试公告"
checked_on = 2027-01-10
review_by = 2027-02-01
`

for (const sample of examples) {
  test(`${sample.city}预填可取消，确认只创建一次，发送后按新场馆和日期匹配`, async ({ page, localApp }, info) => {
    const { current, read } = await seed(localApp)
    await writeFile(resolve(localApp.dataDir, 'fixture-guides.toml'), freshGuide)
    await localApp.request('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture', api_key: 'fixture' })
    await page.clock.setFixedTime(new Date(before))
    await page.goto('/')
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    await expect(page.locator('.booking-overview')).toContainText('1 张待办')
    const input = page.getByLabel('旅行对话输入')
    await input.fill('原会话未发送')
    const files = await snapshot(localApp.dataDir)
    const history = await localApp.request('/conversations')
    const requests: string[] = []
    page.on('request', req => {
      const path = new URL(req.url()).pathname
      if (path.startsWith('/api/')) requests.push(req.method() + ' ' + path)
    })
    const create = button(page, '以此创建行程'), confirm = button(page, '确认创建')
    const preview = page.getByRole('dialog', { name: '以此创建行程' })
    const demand = preview.getByLabel('旅行需求')
    await button(page, '看示例').click()
    await button(page, sample.title).click()
    await button(page, '跳到结果').click()
    const result = player(page).locator('.replay-result')
    await expect(result).not.toContainText('新馆测试公告')
    await expect(result).toContainText(sample.city === '杭州' ? '杭州灵隐飞来峰' : '成都大熊猫繁育研究基地《票务信息》')
    await expect(result.locator('.replay-stop')).toHaveCount(sample.city === '杭州' ? 12 : 15)
    await create.press('Enter')
    const initial = await demand.inputValue()
    expect(initial).toBe(`我想去${sample.city}玩 3 天，喜欢${sample.theme}。`)
    await demand.fill('  ')
    await expect(confirm).toBeDisabled()
    await button(page, '取消').click()
    await expect(create).toBeFocused()
    expect(await snapshot(localApp.dataDir)).toEqual(files)
    expect(requests).toEqual([])
    await create.click()
    await expect(demand).toHaveValue(initial)
    const request = '2027 年 1 月 18 日去杭州玩两天，固定行程，想去固定测试博物馆'
    const title = '新行程 · ' + sample.city
    await preview.getByLabel('会话名称').fill(title)
    await demand.fill(request)
    await page.screenshot({ path: info.outputPath('prefill.png') })
    expect(requests).toEqual([])
    await confirm.press('Enter')
    await expect(input).toHaveValue(request)
    await expect(input).toBeFocused()
    const next = await localApp.request('/conversations')
    expect(next).toHaveLength(history.length + 1)
    expect(next[0].title).toBe(title)
    const readNew = () => localApp.request('/conversations/' + next[0].id) as Promise<Conversation>
    const blank = await readNew()
    expect(blank.data).toEqual({ schema: 1, selectedDay: 1, favorites: [], messages: [], draft: null, candidates: [], draftCandidates: null, days: [] })
    expect(requests.filter(r => !r.startsWith('GET '))).toEqual(['POST /api/conversations'])
    const beforeSend = requests.splice(0)
    await page.screenshot({ path: info.outputPath('before-send.png') })
    await button(page, '发送消息').click()
    await expect.poll(async () => (await readNew()).data.agent?.status).toBe('completed')
    const generated = (await readNew()).data
    expect(generated.trip?.departureDate).toBe('2027-01-18')
    expect(generated.messages[0].content).toBe(request)
    expect(generated.agent?.guide_calls).toBeGreaterThan(0)
    const guides = Object.values(generated.bookingGuides ?? {})
    expect(guides).toHaveLength(2)
    expect(guides.map(row => row.query.visit_date).sort()).toEqual(['2027-01-18', '2027-01-19'])
    for (const row of guides) expect(row).toMatchObject({ id: 'new-museum', version: 9, query: { name: '固定测试博物馆' } })
    expect(generated.bookingActions ?? []).toEqual([])
    expect(generated.draftBookingActions ?? []).toEqual([])
    await writeFile(info.outputPath('create.json'), JSON.stringify({ initial, beforeSend, afterSend: requests, blank: blank.data, guides }, null, 2))
    await button(page, '历史旅行').click()
    await page.locator('.history-item').filter({ hasText: current.title }).first().click()
    await expect(input).toHaveValue('原会话未发送')
    await expect(page.locator('.booking-overview')).toContainText('1 张待办')
    expect(await read()).toEqual(current)
    await input.fill('仍能编辑')
    await expect(input).toHaveValue('仍能编辑')
  })
}

test('两份示例离线展示攻略及来源，过期按北京时间提示', async ({ page, localApp }) => {
  await localApp.reset()
  await page.clock.setFixedTime(new Date('2027-03-22T16:00:00Z'))
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await expect(page.locator('.storage-indicator .online')).toHaveCount(1)
  await button(page, '看示例').click()
  await button(page, '跳到结果').click()
  const dialog = player(page)
  await expect(dialog.locator('img')).toHaveCount(0)
  await expect(dialog).toContainText('杭州灵隐飞来峰')
  await expect(dialog).toContainText('历史信息，出行前请复核')
  await expect(dialog.locator('.replay-stop')).toHaveCount(12)
  await button(page, examples[1].title).click()
  await button(page, '跳到结果').click()
  await expect(dialog.locator('img')).toHaveCount(0)
  await expect(dialog).toContainText('成都大熊猫繁育研究基地《票务信息》')
  await expect(dialog.getByText('历史信息，出行前请复核')).toHaveCount(1)
  await expect(dialog.locator('.replay-stop')).toHaveCount(15)
})

test('窄屏用示例预填后直接回到新对话，输入不依赖下一帧且不自动发送', async ({ page, localApp }) => {
  await localApp.reset()
  await page.setViewportSize({ width: 390, height: 844 })
  await start(page)
  await button(page, '看示例').press('Enter')
  await button(page, '跳到结果').press('Enter')
  await button(page, '以此创建行程').press('Enter')
  const preview = page.getByRole('dialog', { name: '以此创建行程' })
  await preview.getByLabel('旅行需求').fill('先看看杭州的行程')
  await button(page, '确认创建').press('Enter')
  const input = page.getByLabel('旅行对话输入')
  await expect(input).toHaveValue('先看看杭州的行程')
  await expect(input).toBeFocused()
  await expect(input).toBeInViewport()
  await page.keyboard.press('End')
  await page.keyboard.insertText('再决定')
  await expect(input).toHaveValue('先看看杭州的行程再决定')
  const [created] = await localApp.request('/conversations')
  expect((await localApp.request('/conversations/' + created.id)).data.messages).toEqual([])
})
