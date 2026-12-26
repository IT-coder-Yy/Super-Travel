import type { Page, Route } from '@playwright/test'
import { test, expect } from '../fixtures/local-app'
import { createExample } from '../../src/types'

// Explicit front-end fixture: no writes, real POI claims or external tile traffic.
const fixture = {
  id: '8ea0c02e-a9c8-435e-a26e-371ae68573e8', title: '地图界面固定测试', revision: 1, updated_at: '2026-10-27T00:00:00Z',
  data: {
    schema: 1, selectedDay: 1, favorites: [], messages: [], draft: null,
    trip: { destination: '杭州', summary: '固定坐标只验证地图交互。', generatedAt: '2026-10-27T00:00:00Z' },
    days: [{ day: 1, title: '地图固定测试', subtitle: '非真实查询', activities: [
      { id: 'first', title: '地点 <b>固定测试</b>', time: '09:00', duration: '约 1 小时', description: '离线测试地点一。', x: 0, y: 0,
        place: { id: 'fixture:first', name: '地点 <b>固定测试</b>', address: '固定地址一', latitude: 30.257, longitude: 120.148, coordinateSystem: 'wgs84', provider: 'baidu' } },
      { id: 'second', title: '固定测试地点二', time: '11:00', duration: '约 1 小时', description: '离线测试地点二。', x: 0, y: 0,
        place: { id: 'fixture:second', name: '固定测试地点二', address: '固定地址二', latitude: 30.241, longitude: 120.129, coordinateSystem: 'wgs84', provider: 'baidu' } },
    ] }],
  },
}
const transparentTile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7R8AAAAASUVORK5CYII=', 'base64')

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ contentType: 'image/png', body: transparentTile }))
  await page.route('**/api/conversations', route => route.fulfill({ json: [fixture] }))
  await page.route(`**/api/conversations/${fixture.id}`, route => route.fulfill({ json: fixture }))
  await page.route('**/api/conversations/recovery', route => route.fulfill({ json: [] }))
  await page.route('**/api/conversations/booking-reminders', route => route.fulfill({
    json: { groups: { attention: [], today: [], upcoming: [], undated: [] }, unavailable: 0 },
  }))
})

const shanghai = { latitude: 31.230416, longitude: 121.473701 }

async function delayLocation(page: Page) {
  await page.addInitScript(coords => {
    Object.defineProperty(navigator, 'geolocation', { value: {
      getCurrentPosition(success: PositionCallback) {
        window.addEventListener('location-ready', () => success({ coords } as GeolocationPosition), { once: true })
      },
    } })
  }, shanghai)
}

const planet = 'https://tiles.openfreemap.org/planet'
// 自制的最小 MVT，只有一个覆盖整块的 water 多边形。
const water = Buffer.from('1a2078020a05776174657212121803220e0900001a804000008040ff3f000f288020', 'hex')

async function vectorTiles(page: Page, respond: (route: Route) => Promise<void>) {
  await page.route(planet, route => route.fulfill({ json: { tiles: [planet + '/fixture/{z}/{x}/{y}.pbf'] } }))
  await page.route(planet + '/fixture/**', respond)
}
const drawWater = (route: Route) => route.fulfill({ contentType: 'application/vnd.mapbox-vector-tile', body: water })

test('空白首页拒绝定位后显示北京，允许后显示设备位置', async ({ page, context }) => {
  await page.route('**/api/conversations', route => route.fulfill({ json: [] }))
  await context.grantPermissions([])
  await page.goto('/')
  await expect(page.locator('.location-line')).toHaveText('北京 · 默认视角')
  await expect(page.locator('.device-position')).toHaveCount(0)
  await expect(page.locator('img.leaflet-tile-loaded[src$="/15/26978/12415.png"]')).toHaveCount(1)
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation(shanghai)
  await page.reload()
  await expect(page.locator('.location-line')).toHaveText('我的位置')
  await expect(page.locator('.device-position')).toBeInViewport()
  await expect(page.getByRole('button', { name: '查看行程', exact: true })).toHaveCount(0)
})

test('重开旧行程停留在设备位置，选日期后才切换，返回位置不会写入行程', async ({ page, context }) => {
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation(shanghai)
  const writes: string[] = []
  page.on('request', request => {
    if (request.method() !== 'GET' && request.url().includes('/api/conversations')) writes.push(request.postData() ?? '')
  })
  await page.goto('/')
  await expect(page.locator('.map-disclaimer')).toContainText('我的位置')
  await expect(page.locator('.device-position')).toBeInViewport()
  await expect(page.locator('.real-map-marker')).toHaveCount(0)
  await page.getByRole('tab', { name: '第 1 天', exact: true }).click()
  await expect(page.locator('.real-map-marker').last()).toBeInViewport()
  await expect(page.locator('.device-position')).toHaveCount(0)
  await page.getByRole('button', { name: '返回位置视角', exact: true }).click()
  await expect(page.locator('.device-position')).toBeInViewport()
  await expect(page.locator('.real-map-marker')).toHaveCount(0)
  expect(writes.join('')).not.toMatch(/31\.230416|121\.473701/)
})

test('同一位置的末站和住宿可以分别点击', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 })
  const day = fixture.data.days[0]
  const place = day.activities[1].place
  const data = { ...fixture.data, days: [day, { ...day, day: 2, activities: [] }],
    trip: { ...fixture.data.trip, lodging: { place } } }
  await page.route(`**/api/conversations/${fixture.id}`, route => route.fulfill({ json: { ...fixture, data } }))
  await page.goto('/')
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  const last = page.getByRole('button', { name: '查看' + place.name, exact: true })
  await last.click()
  await expect(last).toHaveClass(/is-selected/)
  await page.getByRole('button', { name: '查看住宿' + place.name }).click()
  const popup = page.locator('.leaflet-popup-content')
  await expect(popup).toContainText(place.address)
  await popup.click({ position: { x: 4, y: 8 }, trial: true })
  await page.locator('.leaflet-popup-close-button').click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '查看住宿' + place.name }).click()
  await expect(popup).toBeInViewport({ ratio: 1 })
})

test('小窗查看行程时收起旅伴对话，保留输入且每个地点都可点击', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 })
  const agent = { status: 'completed', preference_summary: '每天步行两公里以内，下午留出休息时间。', plan: ['查询地点'] }
  const messages = [{ id: '1', role: 'user', content: '请安排杭州两日游。' }, { id: '2', role: 'assistant', content: '第一天安排两处景点。' }]
  await page.route(`**/api/conversations/${fixture.id}`, route => route.fulfill({ json: { ...fixture, data: { ...fixture.data, messages, agent } } }))
  await page.goto('/')
  await page.getByRole('button', { name: /^旅伴对话 · 1/ }).click()
  const input = page.getByLabel('旅行对话输入')
  await input.fill('保留这段草稿')
  await expect(page.locator('.chat-history')).toBeVisible()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.chat-history')).toBeHidden()
  await expect(input).toHaveValue('保留这段草稿')
  const markers = page.locator('.real-map-marker')
  await expect(markers).toHaveCount(2)
  for (const marker of await markers.all()) await marker.click({ trial: true })
})

for (const reminder of [false, true]) test(`小窗${reminder ? '有' : '无'}预约提醒时展开长计划，地点能点击且返回位置可见蓝点`, async ({ page, context }) => {
  await page.setViewportSize({ width: 960, height: 640 })
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation(shanghai)
  const agent = {
    status: 'completed', preference_summary: '每天步行两公里以内，下午留出休息时间。',
    plan: ['了解目的地', '核对偏好', '查询地点', '查询图片', '安排交通', '估算预算', '整理行程'],
  }
  await page.route(`**/api/conversations/${fixture.id}`, route => route.fulfill({ json: { ...fixture, data: { ...fixture.data, agent } } }))
  const src = await page.evaluate(() => document.createElement('canvas').toDataURL('image/jpeg'))
  await page.route('**/api/place-photos/search', route => route.fulfill({
    json: { src, photo: { caption: '测试实景', author: '模拟作者', license: 'CC0 1.0' } },
  }))
  if (reminder) await page.route('**/api/conversations/booking-reminders', route => route.fulfill({
    json: { groups: { attention: [], today: [], undated: [], upcoming: [{
      id: 'ticket', conversationId: fixture.id, title: fixture.title, name: '参观门票', state: 'upcoming',
      visit: { placeName: '固定测试地点二', day: 1, time: '11:00' },
    }] }, unavailable: 0 },
  }))
  await page.goto('/')
  await expect(page.locator('.home-bookings')).toHaveCount(reminder ? 1 : 0)
  const plan = page.getByText(/查看计划/)
  const markers = page.locator('.real-map-marker')
  // 直接点中心，避免定位器自动滚动把被遮挡的标记挪到面板外。
  async function selectSecond() {
    await expect(markers).toHaveCount(2)
    const { x, y, width, height } = (await markers.last().boundingBox())!
    await page.mouse.click(x + width / 2, y + height / 2)
    await expect(markers.last()).toHaveClass(/is-selected/)
  }
  await plan.click()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await selectSecond()
  await plan.click()
  await markers.first().click()
  await expect(markers.first()).toHaveClass(/is-selected/)
  await plan.click()
  const lastStep = page.getByText('整理行程')
  await lastStep.scrollIntoViewIfNeeded()
  await expect(lastStep).toBeInViewport()
  await selectSecond()
  await page.getByRole('button', { name: '返回位置视角' }).click()
  const dot = page.locator('.device-position')
  await expect(dot).toBeInViewport()
  await expect.poll(() => dot.evaluate(node => node.getBoundingClientRect().bottom <=
    document.querySelector('.companion-area')!.getBoundingClientRect().top)).toBe(true)

  await page.setViewportSize({ width: 1280, height: 720 })
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.place-photo img')).toBeVisible()
  const zoomOut = page.getByRole('button', { name: '缩小地图' })
  await zoomOut.click()
  await expect(zoomOut).toBeDisabled()
  const { x, y, width, height } = (await page.getByRole('button', { name: '重置地图视角' }).boundingBox())!
  await page.mouse.click(x + width / 2, y + height / 2)
  await expect(page.locator('.favorite-button')).toHaveAttribute('aria-pressed', 'false')
  await expect(zoomOut).toBeEnabled()
})

test('杭州行程的空白日期不显示别日标记，也不跳回上海', async ({ page, context }) => {
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation(shanghai)
  const days = [...fixture.data.days, { day: 2, title: '预留', subtitle: '无安排', activities: [] }]
  await page.route(`**/api/conversations/${fixture.id}`, route => route.fulfill({ json: { ...fixture, data: { ...fixture.data, days } } }))
  await page.goto('/')
  await expect(page.locator('.device-position')).toBeInViewport()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.real-map-marker')).toHaveCount(2)
  const hangzhou = page.locator('img.leaflet-tile-loaded[src$="/15/27319/13493.png"]')
  await expect(hangzhou).toBeInViewport()
  await page.getByRole('tab', { name: '第 2 天', exact: true }).click()
  await expect(page.locator('.real-map-marker, .device-position')).toHaveCount(0)
  await expect(page.locator('.real-map-status')).toHaveCount(0)
  await expect(hangzhou).toBeInViewport()
  await page.getByRole('button', { name: '返回位置视角' }).click()
  await expect(page.locator('.device-position')).toBeInViewport()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(hangzhou).toBeInViewport()
})

test('恢复其他会话后先显示设备位置，用户选择后才显示恢复的行程', async ({ page, context }) => {
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation(shanghai)
  const backup = { ...fixture, id: '7ea0c02e-a9c8-435e-a26e-371ae68573e8', title: '备份行程' }
  await page.route('**/api/conversations/recovery', route => route.fulfill({ json: [{ ...backup, backup_updated_at: backup.updated_at, token: 'fixture' }] }))
  await page.route(`**/api/conversations/${backup.id}/recover`, route => route.fulfill({ json: backup }))
  await page.goto('/')
  await expect(page.locator('.device-position')).toBeInViewport()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.real-map-marker')).toHaveCount(2)
  await page.getByRole('button', { name: '设置与更新' }).click()
  await page.locator('.recovery-item summary').click()
  await page.getByRole('button', { name: '确认恢复备份' }).click()
  await expect(page.locator('.trip-title')).toHaveText(backup.title)
  await expect(page.locator('.device-position')).toBeInViewport()
  await expect(page.locator('.real-map-marker')).toHaveCount(0)
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.real-map-marker')).toHaveCount(2)
})

test('定位晚于用户操作时保留拖动和选中的地点', async ({ page }) => {
  await delayLocation(page)
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await expect(page.locator('.map-switch')).toBeVisible()
  await page.mouse.move(960, 410)
  await page.mouse.down()
  await page.mouse.move(1050, 440, { steps: 6 })
  await page.mouse.up()
  await page.evaluate(() => window.dispatchEvent(new Event('location-ready')))
  await expect(page.locator('.map-disclaimer')).toContainText('我的位置')
  await expect(page.locator('.device-position')).not.toBeInViewport()
  await page.getByRole('button', { name: '放大地图', exact: true }).click()
  await page.getByRole('button', { name: '缩小地图', exact: true }).click()
  await expect(page.locator('.device-position')).not.toBeInViewport()
  await page.getByRole('button', { name: '重置地图视角', exact: true }).click()
  await expect(page.locator('.device-position')).toBeInViewport()
  await page.reload()
  await page.locator('.activity').last().click()
  await expect(page.locator('.real-map-marker.is-selected')).toBeInViewport()
  await page.evaluate(() => window.dispatchEvent(new Event('location-ready')))
  await expect(page.locator('.real-map-marker.is-selected')).toBeInViewport()
  await page.getByRole('button', { name: '返回位置视角', exact: true }).click()
  await expect(page.locator('.device-position')).toBeInViewport()
})

test('已显示上海时，北京旧请求失败不能替换当前矢量底图', async ({ page }) => {
  await delayLocation(page)
  const delayed = Promise.withResolvers<Route>()
  await vectorTiles(page, async route => {
    if (route.request().url().endsWith('/14/13488/6207.pbf')) delayed.resolve(route)
    else await drawWater(route)
  })
  await page.goto('/')
  const old = await delayed.promise
  await page.evaluate(() => window.dispatchEvent(new Event('location-ready')))
  await expect(page.locator('.device-position')).toBeInViewport()
  await expect(page.locator('canvas.leaflet-tile-loaded').first()).toBeVisible()
  await expect(page.locator('.real-map-status')).toHaveCount(0)
  const failed = page.waitForEvent('requestfailed', request => request === old.request())
  await old.abort()
  await failed
  await page.getByRole('button', { name: '放大地图', exact: true }).click()
  await expect(page.locator('.real-map-status')).toHaveCount(0)
  await expect(page.locator('.leaflet-control-attribution')).toContainText('OpenFreeMap')
  await expect(page.locator('img.leaflet-tile')).toHaveCount(0)
})

test('首页和行程使用同一暖色矢量底图，断网回退保留视角与行程点', async ({ page }) => {
  let fail = false
  await vectorTiles(page, route => fail ? route.abort() : drawWater(route))
  await page.goto('/')
  const credit = page.locator('.leaflet-control-attribution')
  const checkWater = async () => {
    await expect(credit).toContainText('OpenFreeMap')
    await expect(page.locator('.real-map-status')).toHaveCount(0)
    const pixel = await page.locator('canvas.leaflet-tile-loaded').first().evaluate(canvas =>
      Array.from((canvas as HTMLCanvasElement).getContext('2d')!.getImageData(60, 60, 1, 1).data))
    expect(pixel).toEqual([154, 218, 214, 255])
  }
  await checkWater()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.real-map-marker').first()).toBeInViewport()
  await checkWater()
  for (const [width, height] of [[960, 640], [390, 844], [1440, 960]]) {
    await page.setViewportSize({ width, height })
    await expect.poll(() => credit.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    })).toBe(true)
  }
  // 重新打开，避免前面不同窗口尺寸的缓存让缩放跳过请求。
  await page.reload()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await checkWater()
  fail = true
  await page.getByRole('button', { name: '缩小地图', exact: true }).click()
  await expect(page.locator('img.leaflet-tile-loaded').first()).toBeVisible()
  await expect(credit).not.toContainText('OpenFreeMap')
  await expect(credit).toContainText('OpenStreetMap')
  await expect(page.locator('.real-map-status')).toHaveCount(0)
  await expect(page.locator('.real-map-marker').first()).toBeInViewport()
})

test('真实地图组件按坐标显示并支持选择、键盘、标注和缩放（固定测试数据）', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto('/')
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  const markers = page.locator('.real-map-marker')
  await expect(markers).toHaveCount(2)
  await expect(page.locator('.real-map-status')).toHaveCount(0)
  await expect(page.locator('.leaflet-control-attribution')).toContainText('OpenStreetMap')
  await expect(page.locator('.real-map-marker-label').first()).toHaveText('地点 <b>固定测试</b>')
  await expect(page.locator('.real-map-marker-label b')).toHaveCount(0)
  await page.getByRole('button', { name: '查看固定测试地点二', exact: true }).click()
  await expect(page.getByRole('region', { name: '选中地点' }).getByRole('heading')).toHaveText('固定测试地点二')
  const first = page.getByRole('button', { name: '查看地点 <b>固定测试</b>', exact: true })
  await first.focus()
  await page.keyboard.press('Space')
  await expect(page.getByRole('region', { name: '选中地点' }).getByRole('heading')).toHaveText('地点 <b>固定测试</b>')
  await page.getByRole('button', { name: '切换地图图层', exact: true }).click()
  await expect(page.locator('.real-map-marker-label')).toHaveCount(0)
  await page.getByRole('button', { name: '放大地图', exact: true }).click()
  await expect(markers).toHaveCount(2)
  await page.getByRole('button', { name: '重置地图视角', exact: true }).click()
  await expect(first).toBeVisible()
  const pane = page.locator('.leaflet-map-pane')
  const beforeDrag = await pane.getAttribute('style')
  await page.mouse.move(1060, 430)
  await page.mouse.down()
  await page.mouse.move(1120, 450, { steps: 5 })
  await page.mouse.up()
  await expect(pane).not.toHaveAttribute('style', beforeDrag!)
  await page.reload()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(markers).toHaveCount(2)
  await page.setViewportSize({ width: 1024, height: 960 })
  const tools = await page.locator('.map-tools').boundingBox()
  for (const label of await page.locator('.real-map-marker-label').all()) {
    const box = await label.boundingBox()
    expect(box!.x + box!.width).toBeLessThan(tools!.x)
  }
  expect(errors).toEqual([])
})

test('底图失败明确提示且保留已定位地点，允许重试（固定测试数据）', async ({ page }) => {
  let failing = true
  await page.route('https://tile.openstreetmap.org/**', route => failing
    ? route.fulfill({ status: 503, body: 'fixture tile unavailable' })
    : route.fulfill({ contentType: 'image/png', body: transparentTile }))
  await page.goto('/')
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.real-map-status')).toContainText('底图暂时无法完整加载')
  await expect(page.locator('.real-map-marker')).toHaveCount(2)
  await expect(page.locator('.map-art')).toHaveCount(0)
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  failing = false
  await page.getByRole('button', { name: '重试地图', exact: true }).click()
  await expect(page.locator('.real-map-status')).toHaveCount(0)
  await expect(page.locator('.real-map-marker')).toHaveCount(2)
})

test('从旧示例切入已保存真实行程时地图可首次带地点挂载（固定测试数据）', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const example = { ...fixture, id: 'e1b0c02e-a9c8-435e-a26e-371ae68573e8', title: '旧示例', data: createExample() }
  await page.route('**/api/conversations', route => route.fulfill({ json: [example, fixture] }))
  await page.route(`**/api/conversations/${example.id}`, route => route.fulfill({ json: example }))
  await page.goto('/')
  await expect(page.locator('.real-map')).toHaveCount(1)
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.map-art')).toHaveCount(1)
  await page.getByRole('button', { name: '历史旅行', exact: true }).click()
  await page.getByRole('button', { name: /地图界面固定测试/ }).click()
  await expect(page.locator('.real-map-marker')).toHaveCount(2)
  await expect(page.locator('.map-art')).toHaveCount(0)
  expect(errors).toEqual([])
})
