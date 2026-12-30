import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import type { Conversation, HomeBooking } from '../../src/types'
import { expect, test, type LocalApp } from '../fixtures/local-app'

test.use({ reducedMotion: 'reduce', hasTouch: true })

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const navigation = (page: Page) => page.getByRole('navigation', { name: '主要视图' })
const entry = (page: Page) => button(page, '查看灵隐寺的预约攻略与实景')

async function start(page: Page, app: LocalApp) {
  await app.reset()
  const utc = '2027-01-08T03:00:00Z'
  await app.request('/test-fixture/booking-clock', 'POST', { utc })
  await page.clock.setFixedTime(new Date(utc))
  await copyFile(new URL('../../../server/src/booking_guides.toml', import.meta.url), resolve(app.dataDir, 'fixture-guides.toml'))
  const photo = await readFile(new URL('../fixtures/west-lake-sunset.jpg', import.meta.url))
  await page.route('**/api/place-photos/preview', route => route.fulfill({ json: 'data:image/jpeg;base64,' + photo.toString('base64') }))
  const doc: Conversation = await app.request('/conversations', 'POST', {
    title: '杭州 · 离线往返', data: { schema: 1, days: [], draft: null, selectedDay: 2, favorites: [], messages: [] },
  })
  doc.data.trip = { destination: '杭州', generatedAt: utc, departureDate: '2027-01-16', summary: '离线模拟坐标' }
  doc.data.days = [[], ['同名门店', '拱宸桥', '同名门店', '灵隐寺', '晚餐']].map((names, day) => ({
    day: day + 1, title: '杭州', subtitle: '离线演示', activities: names.map((name, i) => ({
      id: 'visit-' + i, title: name, time: ['08', '10', '12', '14', '17'][i] + ':00', duration: '约 60 分钟',
      description: '模拟行程，仅用于界面验收。', x: 0, y: 0,
      place: { id: 'amap:' + (i === 3 ? 'B023B02842' : i === 1 ? 'B023B1BGM6' : 'fixture-' + i), name,
        provider: 'amap', coordinateSystem: 'wgs84', address: '模拟地点 ' + i, latitude: 30.2 + i / 100, longitude: 120.1 + i / 100 },
    })),
  }))
  await writeFile(resolve(app.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc))
  await page.goto('/')
  await expect(entry(page)).toBeEnabled()
  // 页面挂载前遮罩数量也为零，等工作区出现后再确认开场结束。
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  return () => app.request('/conversations/' + doc.id) as Promise<Conversation>
}

// 部分移动浏览器只缩小视觉视口，键盘出现时布局高度和媒体查询不变。
async function visibleArea(page: Page, height: number, offsetTop = 0, scale = 1) {
  await page.evaluate(({ height, offsetTop, scale }) => {
    const viewport = window.visualViewport!
    for (const [name, value] of Object.entries({ height, offsetTop, scale })) {
      Object.defineProperty(viewport, name, { configurable: true, value })
    }
    viewport.dispatchEvent(new Event('resize'))
    viewport.dispatchEvent(new Event('scroll'))
  }, { height, offsetTop, scale })
}

async function unobstructed(element: Locator) {
  await expect.poll(() => element.evaluate(node => {
    const viewport = window.visualViewport!
    const rect = node.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return rect.top >= viewport.offsetTop && rect.bottom <= viewport.offsetTop + viewport.height && node.contains(hit)
  }), { timeout: 3000 }).toBe(true)
}

async function startWithReminders(page: Page, localApp: LocalApp) {
  // 其他行程的到期提醒会占满首页上方空间。确保用例单跑时同样覆盖它。
  const attention = ['入馆票', '特展票'].map((name, i): HomeBooking => ({
    id: String(i), name, conversationId: 'other', title: '另一趟旅行', revision: 1, conflict: false,
    departureDate: '2027-01-09', state: 'due', dueTime: '2027-01-08 09:00',
    visit: { day: 1, time: '09:00', placeId: 'museum', placeName: '博物馆', departureDate: '2027-01-09' },
  }))
  await page.route('**/api/conversations/booking-reminders', route => route.fulfill({
    json: { groups: { attention, today: [], upcoming: [], undated: [] }, unavailable: 0 },
  }))
  await start(page, localApp)
  const reminders = page.locator('.home-bookings')
  await expect(reminders.getByRole('button')).toHaveCount(2)
  return reminders
}

for (const [width, height, visible, mode] of [
  [960, 640, 260, 'viewport'], [375, 667, 300, 'window'], [844, 390, 180, 'window'], [375, 667, 300, 'rotate'],
] as const) {
  test(`触屏键盘弹出且有首页提醒时能直接发送消息 ${width}×${height}${mode === 'rotate' ? ' 转横屏' : ''}`, async ({ page, localApp }) => {
    await page.setViewportSize({ width, height })
    const reminders = await startWithReminders(page, localApp)
    await localApp.request('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture', api_key: 'fixture' })
    if (width <= 760) await button(page, '对话').tap()
    const input = page.getByLabel('旅行对话输入')
    const send = button(page, '发送消息')
    await input.fill('你好')
    if (mode === 'viewport') await visibleArea(page, visible, 15)
    else await page.setViewportSize({ width, height: visible })
    await expect(reminders).toBeHidden()
    if (mode === 'rotate') {
      await page.setViewportSize({ width: 844, height: 180 })
      await expect(input).toHaveValue('你好')
      await expect(reminders).toBeHidden()
      await unobstructed(send)
      // 转屏后键盘工具栏收起一部分，输入还在继续。
      await page.setViewportSize({ width: 844, height: 200 })
      await expect(page.locator('.app-shell')).toHaveCSS('height', '200px')
      await expect(reminders).toBeHidden()
    }
    await unobstructed(input)
    await unobstructed(send)
    await send.tap()
    await expect(input).toHaveValue('')
    if (mode === 'viewport') await visibleArea(page, height)
    else await page.setViewportSize(mode === 'rotate' ? { width: 844, height: 390 } : { width, height })
    await expect(reminders).toBeVisible()
    await expect(page.locator('.message--user p')).toHaveText('你好')
  })
}

for (const [width, height, open, restored, blurFirst] of [
  [390, 844, 360, 800, false], [960, 640, 260, 600, true],
] as const) {
  test(`收起键盘后浏览器栏仍占高度时恢复首页提醒 ${width}×${height}`, async ({ page, localApp }) => {
    await page.setViewportSize({ width, height })
    const reminders = await startWithReminders(page, localApp)
    if (width <= 760) await button(page, '对话').tap()
    const input = page.getByLabel('旅行对话输入')
    await input.fill('先不发送')
    await page.setViewportSize({ width, height: open })
    await expect(reminders).toBeHidden()
    if (blurFirst) {
      await input.blur()
      // 视觉视口先恢复，窗口只回升了一点，发送按钮仍需可点。
      await visibleArea(page, restored)
      await page.setViewportSize({ width, height: open + 20 })
      await expect(page.locator('.app-shell')).toHaveCSS('height', `${open + 20}px`)
      await expect(reminders).toBeHidden()
      await unobstructed(button(page, '发送消息'))
    }
    await page.setViewportSize({ width, height: restored })
    await expect(page.locator('.app-shell')).toHaveCSS('height', `${restored}px`)
    if (!blurFirst) await input.blur()
    await expect(reminders).toBeVisible()
    await expect(input).toHaveValue('先不发送')
  })
}

for (const [width, height, open, restored] of [[430, 932, 360, 789], [375, 667, 300, 576]]) {
  test(`仅视觉视口回升时，恢复提醒后仍可点击发送 ${width}×${height}`, async ({ page, localApp }) => {
    await page.setViewportSize({ width, height })
    const reminders = await startWithReminders(page, localApp)
    await localApp.request('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture', api_key: 'fixture' })
    await button(page, '对话').tap()
    const input = page.getByLabel('旅行对话输入')
    const send = button(page, '发送消息')
    await input.fill('你好')
    await visibleArea(page, open)
    await expect(reminders).toBeHidden()
    await input.blur()
    await visibleArea(page, restored - 1)
    await expect(page.locator('.app-shell')).toHaveCSS('height', `${restored - 1}px`)
    await expect(reminders).toBeHidden()
    await visibleArea(page, restored)
    await expect(reminders).toBeVisible()
    await unobstructed(input)
    await unobstructed(send)
    await send.tap()
    await expect(page.locator('.message--user p')).toHaveText('你好')
    await visibleArea(page, height)
    await expect(page.locator('.app-shell')).toHaveCSS('height', `${height}px`)
  })
}

test('键盘仅缩小视觉视口时仍可写对话，切换和缩放不改变未发内容', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const reminders = await startWithReminders(page, localApp)
  await button(page, '对话').tap()
  const input = page.getByLabel('旅行对话输入')
  await input.fill('周末出发，先不发送')
  const shell = page.locator('.app-shell')
  const height = () => shell.evaluate(el => el.clientHeight)
  const original = await height()
  await visibleArea(page, 372, 51)
  await unobstructed(input)
  await unobstructed(button(page, '发送消息'))
  await expect(input).toBeFocused()
  await visibleArea(page, 340, 120)
  await unobstructed(input)
  await unobstructed(button(page, '发送消息'))
  await visibleArea(page, 370, 120, 1.5)
  await expect.poll(height).toBe(original)
  await visibleArea(page, 844)
  await expect(reminders).toBeVisible()
  await expect(reminders.getByRole('button')).toHaveCount(2)
  await button(page, '行程').tap()
  await button(page, '对话').tap()
  await expect(input).toHaveValue('周末出发，先不发送')
  await unobstructed(input)
})

test('键盘覆盖订票表单时可改时间、选词和保存，关闭后返回原详情', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const read = await start(page, localApp)
  await entry(page).tap()
  await button(page, '添加订票提醒').tap()
  const form = page.getByRole('dialog', { name: '添加订票待办' })
  const time = form.getByLabel('提醒钟点')
  await time.fill('11:45')
  await visibleArea(page, 354, 40)
  await unobstructed(time)
  await unobstructed(button(page, '存入草稿'))
  const name = form.getByLabel('票名')
  await name.fill('周末入场券')
  await unobstructed(name)
  expect(await name.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', isComposing: true, bubbles: true, cancelable: true,
  })))).toBe(false)
  await expect(form).toBeVisible()
  await expect(time).toHaveValue('11:45')
  await visibleArea(page, 844)
  await button(page, '存入草稿').tap()
  await expect(form).toHaveCount(0)
  await expect(button(page, '添加订票提醒')).toBeFocused()
  expect((await read()).data.draftBookingActions).toMatchObject([{ name: '周末入场券', reminder: { time: '11:45' } }])
})

for (const [width, height] of [[360, 800], [390, 844], [430, 932]]) {
  test(`触控切换保留输入、日期、攻略、实景和滚动位置 ${width}`, async ({ page, localApp }, info) => {
    await page.setViewportSize({ width, height })
    // 明确模拟备用底图返回错误，避免各浏览器对中止图片请求的超时行为不同。
    await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ status: 503 }))
    const calls: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() !== 'GET' || /booking-guides|place-photos/.test(path)) calls.push(path)
    })
    const read = await start(page, localApp)
    const doc = await read()
    const nav = navigation(page)
    await expect(nav.locator('[aria-current]')).toHaveText('行程')
    const boxes = await nav.locator('button').evaluateAll(nodes => nodes.map(el => [el.clientWidth, el.clientHeight]))
    expect(boxes).toHaveLength(3)
    expect(boxes.flat().every(n => n >= 40)).toBe(true)
    await button(page, '对话').tap()
    const input = page.getByLabel('旅行对话输入')
    await input.fill('这句还没发送')
    await page.screenshot({ path: info.outputPath('chat.png') })
    await button(page, '行程').tap()
    const list = page.locator('.activities')
    await entry(page).scrollIntoViewIfNeeded()
    const top = await list.evaluate(el => el.scrollTop)
    expect(top).toBeGreaterThan(0)
    await page.screenshot({ path: info.outputPath('trip.png') })
    await entry(page).tap()
    const detail = page.getByRole('dialog', { name: '灵隐寺' }).locator('.detail-content')
    await button(page, '查看实景').tap()
    await expect(button(page, '放大实景照片')).toBeVisible()
    const add = button(page, '添加订票提醒')
    await add.scrollIntoViewIfNeeded()
    const offset = await detail.evaluate(el => el.scrollTop)
    expect(offset).toBeGreaterThan(0)
    const before = [...calls]
    await button(page, '在地图查看').tap()
    await expect(nav.locator('[aria-current]')).toHaveText('地图')
    const back = button(page, '返回详情')
    await expect(back).toBeFocused()
    expect(await back.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44)
    await expect(page.locator('.real-map-marker.is-selected')).toHaveAttribute('title', '灵隐寺')
    await expect(button(page, '重试地图')).toBeVisible()
    await page.locator('.real-map-marker.is-selected').click({ trial: true, timeout: 3000 })
    await page.screenshot({ path: info.outputPath('map.png') })
    await back.tap()
    await expect(button(page, '在地图查看')).toBeFocused()
    await expect(add).toBeInViewport()
    expect(await detail.evaluate(el => el.scrollTop)).toBe(offset)
    await expect(button(page, '收起实景')).toBeVisible()
    await page.screenshot({ path: info.outputPath('returned.png') })
    await page.keyboard.press('Escape')
    await expect(entry(page)).toBeFocused()
    await expect(entry(page)).toBeInViewport()
    await expect(page.getByRole('tab', { selected: true })).toHaveText('第 2 天')
    expect(await list.evaluate(el => el.scrollTop)).toBe(top)
    await button(page, '对话').tap()
    await expect(input).toHaveValue('这句还没发送')
    expect(calls).toEqual(before)
    expect(await read()).toEqual(doc)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

test('断点和横屏往返不重置手填提醒，草稿不提前生效', async ({ page, localApp }, info) => {
  const read = await start(page, localApp)
  await entry(page).press('Enter')
  await button(page, '添加订票提醒').press('Enter')
  const form = page.getByRole('dialog', { name: '添加订票待办' })
  const name = form.getByLabel('票名')
  await name.fill('改过的票名')
  await form.getByLabel('提醒钟点').fill('09:15')
  for (const [width, height] of [[760, 844], [761, 844], [844, 390], [390, 415], [960, 640], [1440, 960]]) {
    await page.setViewportSize({ width, height })
    await expect(name).toHaveValue('改过的票名')
    await expect(form.getByLabel('提醒钟点')).toHaveValue('09:15')
    await form.getByRole('button', { name: '存入草稿' }).click({ trial: true })
    expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('edit-' + width + '.png') })
  }
  await button(page, '存入草稿').press('Enter')
  await expect(button(page, '添加订票提醒')).toBeFocused()
  await button(page, '在地图查看').press('Enter')
  await page.setViewportSize({ width: 390, height: 844 })
  await button(page, '返回详情').press('Enter')
  await expect(page.getByRole('dialog')).toContainText('改过的票名')
  await page.keyboard.press('Escape')
  await expect(entry(page)).toBeFocused()
  const saved = await read()
  expect(saved.data.draftBookingActions).toMatchObject([{ activityId: 'visit-3', name: '改过的票名', reminder: { time: '09:15' } }])
  expect(saved.data.bookingActions ?? []).toEqual([])
})

test('同名活动按编号选中，跨日移动跟随新日，放弃后返回原日', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const read = await start(page, localApp)
  const tabs = page.getByRole('tab', { selected: true })
  await button(page, '地图').tap()
  await button(page, '查看同名门店').last().tap()
  await button(page, '查看详情').tap()
  await expect(page.getByRole('dialog')).toContainText('模拟地点 2')
  await page.keyboard.press('Escape')
  await button(page, '行程').tap()
  await page.locator('.activity.selected').tap()
  await expect(page.getByRole('dialog')).toContainText('模拟地点 2')
  await page.keyboard.press('Escape')
  await button(page, '编辑当天行程').tap()
  await page.locator('#move-trip-activity-visit-2').tap()
  await page.locator('#move-target-day').selectOption('1')
  await button(page, '移动到草稿').tap()
  await expect(page.locator('#move-trip-activity-visit-2')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(tabs).toHaveText('第 1 天')
  await expect(page.locator('.activity.selected')).toContainText('同名门店')
  await button(page, '继续编辑草稿').press('Enter')
  await button(page, '放弃修改').press('Enter')
  await expect.poll(async () => (await read()).data.draft).toBeNull()
  await expect(tabs).toHaveText('第 2 天')
  await expect(page.locator('.activity.selected')).toContainText('12:00')
})

test('选中的活动从草稿删除后，回到当日有效活动，空日无别日标记', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const read = await start(page, localApp)
  await entry(page).tap()
  await page.keyboard.press('Escape')
  await button(page, '编辑当天行程').tap()
  await page.locator('#delete-trip-activity-visit-3').tap()
  await button(page, '确认从草稿删除').tap()
  await expect(page.locator('#time-visit-0')).toBeVisible()
  await expect(page.locator('#delete-trip-activity-visit-3')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('.activity.selected')).toContainText('08:00')
  await expect(page.locator('.activity.selected')).toBeFocused()
  await expect(page.locator('.activity.selected')).toBeInViewport()
  await button(page, '地图').tap()
  await expect(page.locator('.real-map-marker')).toHaveCount(4)
  await page.getByRole('tab', { name: '第 1 天' }).tap()
  await expect(page.locator('.real-map-marker')).toHaveCount(0)
  await expect(page.locator('.map-detail')).toHaveCount(0)
  await expect(page.locator('.map-disclaimer')).toHaveText('当天自由安排')
  await button(page, '行程').tap()
  await expect(page.locator('.empty-day')).toContainText('这一天还没有活动')
  expect((await read()).data.days[1]!.activities).toHaveLength(5)
})

test('地图从竖屏切到横屏，图块失败时切换底图，聊天框不盖住选中点', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const planet = 'https://tiles.openfreemap.org/planet'
  await page.route(planet, route => route.fulfill({ json: { tiles: [planet + '/fixture/{z}/{x}/{y}.pbf'] } }))
  await page.route(planet + '/fixture/**', route => route.fulfill({ status: 404 }))
  let fallback = false
  await page.route('https://tile.openstreetmap.org/**', route => { fallback = true; return route.abort() })
  await start(page, localApp)
  await button(page, '对话').tap()
  await page.getByLabel('旅行对话输入').fill('调整完尺寸继续写')
  await button(page, '行程').tap()
  await entry(page).tap()
  await button(page, '在地图查看').tap()
  await expect.poll(() => fallback).toBe(true)
  for (const [width, height] of [[760, 844], [761, 844], [844, 390], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await expect(navigation(page)).toHaveCount(width <= 760 ? 1 : 0)
    await page.locator('.real-map-marker.is-selected').click({ trial: true, timeout: 3000 })
  }
  await button(page, '返回详情').tap()
  await page.keyboard.press('Escape')
  await button(page, '对话').tap()
  await expect(page.getByLabel('旅行对话输入')).toHaveValue('调整完尺寸继续写')
})

test('地图详情跨越桌面和窄屏布局，关闭后回到当前可见入口', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await start(page, localApp)
  await button(page, '地图').tap()
  const show = button(page, '查看详情')
  for (const width of [1440, 390]) {
    await show.press('Enter')
    await expect(button(page, '在地图查看')).toBeVisible()
    await page.setViewportSize({ width, height: 844 })
    await expect(navigation(page)).toHaveCount(width <= 760 ? 1 : 0)
    await page.keyboard.press('Escape')
    await expect(show).toBeFocused()
    await expect(show).toBeInViewport()
  }
})

test('剪贴板不可用时，照片和攻略分别显示自己的出处供手动复制', async ({ page, localApp }) => {
  await start(page, localApp)
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
  await entry(page).tap()
  await button(page, '查看实景').tap()
  for (const [name, selector] of [['复制照片出处', '.photo-credit'], ['复制出处', '.guide-source']]) {
    const section = page.locator(selector)
    await button(page, name).tap()
    const url = await section.getByRole('link').first().getAttribute('href')
    await expect(section.getByRole('status')).toHaveText('请手动复制 ' + url)
  }
})

test('放大到上限后切到对话再返回，地图比例和缩放按钮一致', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await start(page, localApp)
  await button(page, '地图').tap()
  const markers = page.locator('.real-map-marker')
  await expect(markers).toHaveCount(5)
  const spacing = () => markers.evaluateAll(pins => pins[1].getBoundingClientRect().x - pins[0].getBoundingClientRect().x)
  const initial = await spacing()
  const zoom = button(page, '放大地图')
  for (let i = 0; i < 4; i++) await zoom.tap()
  await expect(zoom).toBeDisabled()
  const enlarged = await spacing()
  expect(enlarged).toBeGreaterThan(initial * 2)
  await button(page, '对话').tap()
  await button(page, '地图').tap()
  await expect(markers).toHaveCount(5)
  await expect(zoom).toBeDisabled()
  expect(await spacing()).toBeCloseTo(enlarged, 0)
  await button(page, '缩小地图').tap()
  await expect(zoom).toBeEnabled()
  expect(await spacing()).toBeLessThan(enlarged)
  await button(page, '行程').tap()
  await page.getByRole('tab', { name: '第 1 天' }).tap()
  await page.getByRole('tab', { name: '第 2 天' }).tap()
  await button(page, '地图').tap()
  await expect(markers).toHaveCount(5)
  expect(await spacing()).toBeCloseTo(initial, 0)
})
