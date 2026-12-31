import type { Page, Route } from '@playwright/test'
import { copyFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { beginTripDraft, createWorkspace, type Conversation, type PhotoPlace } from '../../src/types'
import { expect, test, type LocalApp } from '../fixtures/local-app'

test.use({ reducedMotion: 'reduce' })

const cottage = ['杜甫草堂', 'B001C8SBM0']
const temple = ['灵隐寺', 'B023B02842']
const bridge = ['拱宸桥', 'B023B1BGM6']
const photos = (page: Page) => page.getByRole('region', { name: '实景照片' })
const guide = (page: Page) => page.getByRole('region', { name: '预约攻略' })
const open = (page: Page) => page.getByRole('button', { name: /的预约攻略与实景$/ })
const preview = '**/api/place-photos/preview'
const search = '**/api/place-photos/search'

test.beforeEach(({ page }) => page.route(search, route => route.fulfill({ json: null })))

function hold<T = void>() {
  let release!: (value: T) => void
  const gate = new Promise<T>(resolve => { release = resolve })
  return { gate, release }
}

async function seed(app: LocalApp, page: Page, city: string, stops: string[][], sameDay = false) {
  await app.reset()
  const utc = '2026-12-26T12:00:00Z'
  await app.request('/test-fixture/booking-clock', 'POST', { utc })
  await page.clock.setFixedTime(new Date(utc))
  await copyFile(new URL('../../../server/src/booking_guides.toml', import.meta.url), resolve(app.dataDir, 'fixture-guides.toml'))
  const doc: Conversation = await app.request('/conversations', 'POST', { title: city + '实景测试', data: createWorkspace() })
  doc.data.trip = { destination: city, summary: '模拟行程', generatedAt: utc, departureDate: '2027-01-17' }
  doc.data.days = stops.map(([name, uid], i) => ({ day: i + 1, title: name, subtitle: '模拟地点', activities: [
    { id: 'stop-' + i, title: name, time: '13:00', duration: '约 60 分钟', description: '固定测试', x: 0, y: 0,
      place: { id: 'amap:' + uid, name, address: '模拟坐标', provider: 'amap', coordinateSystem: 'wgs84', latitude: 30, longitude: 120 } },
  ] }))
  if (sameDay) {
    const activities = doc.data.days.map(({ activities }, i) => ({ ...activities[0], time: `${10 + 2 * i}:00` }))
    doc.data.days = [{ ...doc.data.days[0], activities }]
  }
  await writeFile(resolve(app.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc))
  const calls: string[] = []
  const searches: PhotoPlace[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname === '/api/place-photos/search') searches.push(request.postDataJSON())
    if (/wikimedia\.org|wikipedia\.org|creativecommons\.org/.test(url.hostname) || /booking-guides|place-photos|\/messages$/.test(url.pathname))
      calls.push(url.pathname)
  })
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  const read = () => app.request('/conversations/' + doc.id)
  async function replaceStop(destination: string, name: string, uid: string, draft = false) {
    const updated = await read()
    if (draft) updated.data = beginTripDraft(updated.data)
    const stop = (updated.data.draft ?? updated.data.days)[0].activities[0]
    const trip = updated.data.draftTrip ?? updated.data.trip
    trip.destination = destination
    stop.title = stop.place.name = name
    stop.place.id = 'amap:' + uid
    updated.revision++
    await writeFile(resolve(app.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(updated))
    await page.getByRole('button', { name: '历史旅行' }).press('Enter')
    await page.getByRole('dialog', { name: '历史旅行' }).getByText(doc.title, { exact: true }).first().click()
    await expect(page.locator('.activity-heading')).toContainText(name)
  }
  return { calls, read, replaceStop, searches }
}

// Generate a test surface in the browser. The product never receives test URLs or test images.
function fixture(page: Page, height = 600) {
  return page.evaluate(height => {
    const canvas = document.createElement('canvas')
    canvas.width = 960
    canvas.height = height
    return canvas.toDataURL('image/jpeg')
  }, height)
}

function online(src: string, caption: string) {
  return { src, photo: { caption, digest: caption, author: '模拟作者', retrieved_on: '2026-12-26',
    source_url: 'https://commons.wikimedia.org/wiki/File:Fixture.jpg',
    license: 'CC BY-SA 4.0', license_url: 'https://creativecommons.org/licenses/by-sa/4.0/deed.en' } }
}

test('规划完成自动给景点配图，搜图不阻塞行程，跨天重复地点只查一次', async ({ page, localApp }) => {
  await localApp.reset()
  await localApp.request('/model/configure', 'POST', { base_url: 'https://fixture.invalid/v1', model: 'fixture', api_key: 'fixture' })
  const doc = await localApp.request('/conversations', 'POST', { title: '自动配图', data: createWorkspace() })
  const requests: string[] = []
  const { gate, release } = hold()
  const result = online(await fixture(page), '固定测试公园实景')
  await page.route(search, async route => {
    const { name } = route.request().postDataJSON()
    requests.push(name)
    await gate
    await route.fulfill({ json: name === '固定测试公园' ? result : null })
  })
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  expect(requests).toEqual([])
  await page.getByLabel('旅行对话输入').fill('生成固定行程，杭州两天')
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  const stops = page.locator('.activity')
  await expect(stops).toHaveCount(2)
  await expect.poll(() => requests.length).toBe(2)
  const read = () => localApp.request('/conversations/' + doc.id)
  const before = await read()
  expect(before.data.agent.status).toBe('completed')
  release()
  await expect(stops.first().locator('img')).toBeVisible()
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await expect(page.locator('.place-card .place-photo img')).toBeVisible()
  await page.getByRole('tab', { name: '第 2 天' }).click()
  await expect(stops.first().locator('img')).toBeVisible()
  await expect(stops.last().locator('img')).toHaveCount(0)
  expect(requests.sort()).toEqual(['固定测试公园', '固定测试博物馆'])
  expect((await read()).data.days).toEqual(before.data.days)
})

test('切换目的地后只显示新景点的图，迟到的旧图不会覆盖', async ({ page, localApp }) => {
  const src = await fixture(page, 800)
  const { gate, release } = hold<Route>()
  await page.route(search, route => route.request().postDataJSON().city === '西安'
    ? release(route) : route.fulfill({ json: online(src, '故宫博物院实景') }))
  const { replaceStop, searches } = await seed(localApp, page, '西安', [['大雁塔', 'pagoda']])
  const first = await gate
  const cancelled = page.waitForEvent('requestfailed', request => request === first.request())
  await replaceStop('北京', '故宫博物院', 'palace')
  await expect(page.locator('.activity img')).toBeVisible()
  await first.fulfill({ json: online(await fixture(page), '大雁塔实景') })
  await cancelled
  await open(page).press('Enter')
  const image = photos(page).getByRole('img')
  await expect(image).toHaveAttribute('alt', '故宫博物院实景')
  await expect(image).toHaveJSProperty('naturalHeight', 800)
  const common = { provider: 'amap', latitude: 30, longitude: 120, coordinateSystem: 'wgs84' }
  expect(searches).toEqual([{ ...common, city: '西安', name: '大雁塔', place_id: 'amap:pagoda' },
    { ...common, city: '北京', name: '故宫博物院', place_id: 'amap:palace' }])
})

for (const outcome of ['取消等待', '保存失败', '正常退出', '版本冲突']) {
  test('示例回放暂停排队，' + outcome + '后只补缺图', async ({ page, localApp }) => {
    const src = await fixture(page)
    const photosReady = hold()
    await page.route(search, async route => {
      await photosReady.gate
      await route.fulfill({ json: online(src, route.request().postDataJSON().name + '实景') })
    })
    const stops = [temple, bridge, ['良渚博物院', 'museum']]
    const { read, searches } = await seed(localApp, page, '杭州', stops, true)
    await expect.poll(() => searches.length).toBe(2)
    const conversation = '/conversations/' + (await read()).id
    const save = hold<Route>()
    await page.route('**/api' + conversation, save.release, { times: 1 })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('保存行程').click()
    const write = await save.gate
    await button('看示例').click()
    await expect(page.getByRole('dialog', { name: '正在等待行程保存' })).toBeVisible()
    photosReady.release()
    const images = page.locator('.activity img')
    await expect(images).toHaveCount(2)
    expect(searches).toHaveLength(2)
    if (outcome === '取消等待') await page.keyboard.press('Escape')
    if (outcome === '保存失败') await write.fulfill({ status: 422, json: { detail: '本次保存失败' } })
    else await write.continue()

    if (outcome === '正常退出' || outcome === '版本冲突') {
      await expect(page.getByRole('dialog', { name: '行程示例' })).toBeVisible()
      expect(searches).toHaveLength(2)
      if (outcome === '版本冲突') {
        const saved = await read()
        await localApp.request(conversation, 'PUT', { expected_revision: saved.revision, title: '另一窗口', data: saved.data })
      }
      const checking = hold<Route>()
      await page.route('**/api' + conversation, checking.release, { times: 1 })
      await button('退出示例').click()
      const request = await checking.gate
      await expect(page.getByText('正在核对行程版本…')).toBeVisible()
      expect(searches).toHaveLength(2)
      await request.continue()
      if (outcome === '版本冲突') {
        await expect(page.getByRole('dialog', { name: '核对行程版本' })).toBeVisible()
        expect(searches).toHaveLength(2)
        await button('重新读取会话').click()
        await expect(page.locator('.trip-title')).toHaveText('另一窗口')
      }
    }
    await expect(button('保存行程')).toBeEnabled()
    await expect(images).toHaveCount(3)
    expect(searches.map(s => s.name).sort()).toEqual(stops.map(([name]) => name).sort())
  })
}

test('无图与网络异常可重试，窄屏看图、放大、地图往返和重开都复用同一张', async ({ page, localApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const result = online(await fixture(page), '大雁塔实景')
  const { calls, read } = await seed(localApp, page, '西安', [['大雁塔', 'pagoda']])
  const before = await read()
  await open(page).press('Enter')
  const panel = photos(page)
  const retry = panel.getByRole('button', { name: /重试/ })
  await expect(panel).toContainText('未找到可靠的实景照片')
  await page.route(search, route => route.fulfill({ status: 502 }), { times: 1 })
  await retry.press('Enter')
  await expect(panel).toContainText('在线查找暂时不可用')
  await page.route(search, route => route.fulfill({ json: result }))
  await retry.press('Enter')
  async function checkPhoto() {
    await expect(panel.getByRole('img')).toHaveAttribute('alt', result.photo.caption)
    await expect(panel).toContainText('在线参考图 · 检索于 2026-12-26')
    await expect(panel).toContainText('模拟作者')
    await expect(panel.getByRole('link', { name: '原作品' })).toHaveAttribute('href', result.photo.source_url)
    await expect(panel.getByRole('link', { name: result.photo.license })).toHaveAttribute('href', result.photo.license_url)
  }
  await checkPhoto()
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await panel.getByRole('button', { name: '放大实景照片' }).press('Enter')
  await expect(page.getByRole('dialog', { name: result.photo.caption })).toBeVisible()
  await page.keyboard.press('Escape')
  await panel.getByRole('button', { name: '收起实景' }).press('Enter')
  await panel.getByRole('button', { name: '查看实景' }).press('Enter')
  const map = page.getByRole('button', { name: '在地图查看' })
  await map.press('Enter')
  const back = page.getByRole('button', { name: '返回详情' })
  await expect(back).toBeFocused()
  await back.press('Enter')
  await expect(map).toBeFocused()
  await checkPhoto()
  await page.keyboard.press('Escape')
  await open(page).press('Enter')
  await checkPhoto()
  expect(calls.filter(p => !p.endsWith('/query'))).toEqual(Array(3).fill('/api/place-photos/search'))
  expect(await read()).toEqual(before)
})

test('目的地含门牌号时本机拒绝检索，不误报网络异常或反复重试', async ({ page, localApp }) => {
  await page.unroute(search)
  await seed(localApp, page, '杭州市测试路123号', [['良渚博物院', 'museum']])
  await open(page).press('Enter')
  await expect(photos(page)).toContainText('城市或地点信息不适合在线查找')
  await expect(photos(page).getByRole('button', { name: /重试/ })).toHaveCount(0)
})

test('自动检索失败后，手动查看成功会恢复列表和地点卡片', async ({ page, localApp }) => {
  const src = await fixture(page)
  await page.route(search, route => route.fulfill({ status: 502 }))
  await page.route(preview, route => route.fulfill({ json: src }))
  const { calls } = await seed(localApp, page, '杭州', [temple])
  await page.getByRole('button', { name: '查看行程', exact: true }).click()
  await open(page).press('Enter')
  const panel = photos(page)
  await expect(panel).toContainText('在线查找暂时不可用')
  await panel.getByRole('button', { name: '查看实景' }).press('Enter')
  await expect(panel.getByRole('img')).toHaveJSProperty('naturalWidth', 960)
  await expect(panel.locator('.photo-search-status')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('.activity img')).toHaveAttribute('src', src)
  await expect(page.locator('.place-card .place-photo img')).toHaveAttribute('src', src)
  expect(calls.filter(p => !p.endsWith('/query'))).toEqual(['/api/place-photos/search', '/api/place-photos/preview'])
})

test('没有 AbortSignal.any 也能自动配图、打开详情和切图，切回已核首图无需重新下载', async ({ page, localApp }) => {
  await page.addInitScript(() => Object.defineProperty(AbortSignal, 'any', { value: undefined }))
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const [first, second] = await localApp.request('/place-photos/query', 'POST',
    { city: '成都', provider: 'amap', name: cottage[0], place_id: 'amap:' + cottage[1] })
  const src = await fixture(page)
  await page.route(search, route => route.fulfill({ json: { photo: first, src } }))
  await page.route(preview, route => route.fulfill({ json: src }))
  const { calls } = await seed(localApp, page, '成都', [cottage])
  await expect(page.locator('.activity img')).toBeVisible()
  await open(page).press('Enter')
  const panel = photos(page)
  await expect(panel).toContainText('1 / 2')
  await expect(panel).toContainText('核查于 2026-12-22')
  await panel.getByRole('button', { name: '下一张实景' }).press('Enter')
  await expect(panel.getByRole('img')).toHaveAttribute('alt', second.caption)
  await panel.getByRole('button', { name: '上一张实景' }).press('Enter')
  await expect(panel.getByRole('img')).toHaveAttribute('alt', first.caption)
  expect(calls.filter(p => !p.endsWith('/query'))).toEqual(['/api/place-photos/search', '/api/place-photos/preview'])
  expect(errors).toEqual([])
})

for (const [width, height] of [[1440, 960], [960, 640], [390, 844]]) {
  test('按需看图、署名、放大及键盘回焦 ' + width, async ({ page, localApp }) => {
    await page.setViewportSize({ width, height })
    const requests: string[] = []
    await page.route(preview, async route => {
      requests.push(route.request().postDataJSON().digest)
      await route.fulfill({ json: await fixture(page) })
    })
    const { calls, read } = await seed(localApp, page, '成都', [cottage, cottage])
    const original = await read()
    await open(page).press('Enter')
    const panel = photos(page)
    await panel.getByText('照片出处与许可').press('Enter')
    await page.keyboard.press('Tab')
    const source = panel.getByRole('link', { name: '原作品' }).first()
    await expect(source).toBeFocused()
    await expect(source).toHaveAttribute('href', /commons\.wikimedia\.org\/wiki\/File:Entry_-_Du_Fu/)
    await expect(source).toHaveAttribute('rel', /noreferrer/)
    await expect(panel.getByRole('link', { name: 'CC0 1.0' })).toHaveCount(2)
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('link', { name: 'CC0 1.0' }).first()).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(source).toBeFocused()
    await expect(panel).toContainText('Daderot')
    await expect(panel).toContainText('核查于 2026-12-22')
    await expect(guide(page)).toContainText('请核对场馆、馆区或票种')
    expect(requests).toEqual([])
    const before = calls.slice()
    await panel.getByRole('button', { name: '查看实景' }).press('Enter')
    const image = panel.getByRole('img')
    await expect(image).toHaveAttribute('alt', '杜甫草堂入口与石狮')
    await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(960)
    expect(requests).toHaveLength(1)
    await panel.getByRole('button', { name: '下一张实景' }).press('Enter')
    await expect(image).toHaveAttribute('alt', '杜甫草堂园内的茅屋')
    await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(960)
    const enlarge = panel.getByRole('button', { name: '放大实景照片' })
    await enlarge.press('Enter')
    const large = page.getByRole('dialog', { name: '杜甫草堂园内的茅屋' })
    await expect(large).toBeVisible()
    expect(await large.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(enlarge).toBeFocused()
    await panel.getByRole('button', { name: '上一张实景' }).press('Enter')
    await expect(image).toHaveAttribute('alt', '杜甫草堂入口与石狮')
    expect(requests).toHaveLength(2)
    expect(new Set(requests).size).toBe(2)
    expect(calls.filter(path => !path.endsWith('/preview'))).toEqual(before)
    expect(await read()).toEqual(original)
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(open(page)).toBeFocused()
    await page.getByRole('tab', { name: '第 2 天' }).press('Enter')
    await open(page).press('Enter')
    await expect(image).toBeVisible()
    expect(requests).toHaveLength(2)
  })
}

test('有图无攻略、仅攻略和两者皆无时各查一次，导出不取图', async ({ page, localApp }) => {
  await page.route(preview, route => route.abort())
  const { calls } = await seed(localApp, page, '杭州', [bridge, ['良渚博物院', 'test-museum'], ['四灶儿·地道杭帮菜(湖墅南路店)', 'B0I67ANJ5X']])
  await open(page).press('Enter')
  await expect(photos(page)).toContainText('查看实景')
  await expect(guide(page)).toContainText('本地暂未收录')
  await page.keyboard.press('Escape')
  for (const day of [2, 3]) {
    await page.getByRole('tab', { name: '第 ' + day + ' 天' }).press('Enter')
    await open(page).press('Enter')
    const detail = page.getByRole('dialog')
    await expect(detail).toContainText('未找到可靠的实景照片')
    await expect(detail.locator('img')).toHaveCount(0)
    await expect(guide(page)).toContainText(day === 2 ? '部分需要' : '本地暂未收录')
    await page.keyboard.press('Escape')
  }
  await page.getByRole('button', { name: '导出行程', exact: true }).click()
  await page.getByRole('button', { name: '预览正式行程', exact: true }).click()
  const markdown = page.getByLabel('Markdown 预览', { exact: true })
  await expect(markdown).toContainText('拱宸桥')
  await expect(markdown).not.toContainText('wikimedia.org')
  expect(calls.filter(p => !p.endsWith('/query'))).toEqual(Array(3).fill('/api/place-photos/search'))
})

for (const mode of ['断网', '拒绝', '超时', '坏图片']) {
  test(mode + '仍能查看图片和预约出处，保留提醒预填、用户输入和行程', async ({ page, localApp }) => {
    const { gate, release } = hold()
    await page.route(preview, async route => {
      await gate
      if (mode === '断网') return route.abort('internetdisconnected')
      if (mode === '坏图片') return route.fulfill({ json: 'data:image/jpeg;base64,AAAA' })
      return route.fulfill({ status: mode === '超时' ? 504 : 403 })
    })
    const { calls, read } = await seed(localApp, page, '杭州', [temple])
    const before = await read()
    const input = page.getByLabel('旅行对话输入')
    await input.fill('接下来想去哪里')
    await open(page).press('Enter')
    const panel = photos(page)
    const add = guide(page).getByRole('button', { name: '添加订票提醒' })
    await add.press('Enter')
    await expect(page.getByLabel('提醒钟点')).toHaveValue('08:00')
    await page.getByRole('button', { name: '取消', exact: true }).press('Enter')
    expect(calls.some(path => path.endsWith('/preview'))).toBe(false)
    const lookups = calls.filter(p => p.includes('booking-guides')).length
    await panel.getByRole('button', { name: '查看实景' }).press('Enter')
    await add.press('Enter')
    await page.getByLabel('票名').fill('我的手填票')
    release()
    await expect(page.locator('.photo-status')).toContainText('无法加载')
    await expect(page.getByLabel('票名')).toHaveValue('我的手填票')
    await page.getByRole('button', { name: '取消', exact: true }).press('Enter')
    await expect(guide(page).getByRole('link')).toHaveAttribute('href', /hzzx\.gov\.cn/)
    expect(calls.filter(p => p.includes('booking-guides'))).toHaveLength(lookups)
    await expect(panel.getByRole('link', { name: '原作品' })).toHaveAttribute('href', /File:Lingyin_Temple/)
    await page.keyboard.press('Escape')
    await expect(input).toHaveValue('接下来想去哪里')
    expect(calls.filter(p => !p.endsWith('/query'))).toEqual(['/api/place-photos/search', '/api/place-photos/preview'])
    expect(await read()).toEqual(before)
  })
}

test('切图后迟到的第一张不会覆盖第二张', async ({ page, localApp }) => {
  await seed(localApp, page, '成都', [cottage])
  const data = await fixture(page)
  const { gate, release } = hold()
  let requests = 0
  await page.route(preview, async route => {
    const first = ++requests === 1
    if (first) await gate
    await route.fulfill({ json: first ? 'invalid' : data })
  })
  await open(page).press('Enter')
  await photos(page).getByRole('button', { name: '查看实景' }).press('Enter')
  await expect.poll(() => requests).toBe(1)
  await photos(page).getByRole('button', { name: '下一张实景' }).press('Enter')
  const image = photos(page).getByRole('img', { name: '杜甫草堂园内的茅屋' })
  await expect(image).toBeVisible()
  release()
  await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(960)
  expect(requests).toBe(2)
})

for (const draft of [false, true]) test((draft ? '草稿' : '正式行程') + '给同一活动换分店，关闭详情后旧照片不能回填', async ({ page, localApp }) => {
  const other = '四灶儿·地道杭帮菜(西湖景区·吴山广场店)'
  const first = '四灶儿·地道杭帮菜(湖墅南路店)'
  const { replaceStop, searches } = await seed(localApp, page, '杭州', [[first, 'B0I67ANJ5X']])
  // This fixture maps only the first branch. Neither shop has a published photograph.
  await page.route('**/api/place-photos/query', route => route.request().postDataJSON().place_id === 'amap:B0I67ANJ5X'
    ? route.fulfill({ json: [{ digest: 'fixture', caption: '模拟门店照片', author: '测试', license: 'CC0 1.0',
      source_url: 'https://example.invalid/work', license_url: 'https://example.invalid/license', checked_on: '2026-12-22' }] })
    : route.continue())
  const data = await fixture(page)
  const { gate, release } = hold()
  await page.route(preview, async route => { await gate; await route.fulfill({ json: data }) })
  const sent = page.waitForRequest(preview)
  await open(page).press('Enter')
  await photos(page).getByRole('button', { name: '查看实景' }).press('Enter')
  await sent
  await page.keyboard.press('Escape')
  await replaceStop('杭州', other, 'B0G0AZTG34', draft)
  await page.getByRole('button', { name: '查看' + other + '的预约攻略与实景' }).press('Enter')
  await expect(page.getByRole('dialog')).toContainText('未找到可靠的实景照片')
  expect(searches.map(place => place.name)).toEqual([first, other])
  release()
  await expect(page.getByRole('dialog')).not.toContainText('模拟门店照片')
  await expect(page.getByRole('dialog').locator('img')).toHaveCount(0)
})
