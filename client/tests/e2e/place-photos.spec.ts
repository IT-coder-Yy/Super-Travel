import type { Page } from '@playwright/test'
import { copyFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Conversation } from '../../src/types'
import { expect, test, type LocalApp } from '../fixtures/local-app'

test.use({ reducedMotion: 'reduce' })

const cottage = ['杜甫草堂', 'B001C8SBM0']
const temple = ['灵隐寺', 'B023B02842']
const bridge = ['拱宸桥', 'B023B1BGM6']
const photos = (page: Page) => page.getByRole('region', { name: '实景照片' })
const guide = (page: Page) => page.getByRole('region', { name: '预约攻略' })
const open = (page: Page) => page.getByRole('button', { name: /的预约攻略与实景$/ })
const preview = '**/api/place-photos/preview'

async function seed(app: LocalApp, page: Page, city: string, stops: string[][]) {
  await app.reset()
  const utc = '2026-12-26T12:00:00Z'
  await app.request('/test-fixture/booking-clock', 'POST', { utc })
  await page.clock.setFixedTime(new Date(utc))
  await copyFile(new URL('../../../server/src/booking_guides.toml', import.meta.url), resolve(app.dataDir, 'fixture-guides.toml'))
  const doc: Conversation = await app.request('/conversations', 'POST', { title: city + '实景测试',
    data: { schema: 1, days: [], draft: null, selectedDay: 1, messages: [], favorites: [] } })
  doc.data.trip = { destination: city, summary: '模拟行程', generatedAt: utc, departureDate: '2027-01-17' }
  doc.data.days = stops.map(([name, uid], i) => ({ day: i + 1, title: name, subtitle: '模拟地点', activities: [
    { id: 'stop-' + i, title: name, time: '13:00', duration: '约 60 分钟', description: '固定测试', x: 0, y: 0,
      place: { id: 'amap:' + uid, name, address: '模拟坐标', provider: 'amap', coordinateSystem: 'wgs84', latitude: 30, longitude: 120 } },
  ] }))
  await writeFile(resolve(app.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc))
  const calls: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (/wikimedia\.org|creativecommons\.org/.test(url.hostname) || /booking-guides|place-photos|\/messages$/.test(url.pathname))
      calls.push(url.pathname)
  })
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  return { calls, read: () => app.request('/conversations/' + doc.id) }
}

// Generate a test surface in the browser. The product never receives test URLs or test images.
function fixture(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 960
    canvas.height = 600
    return canvas.toDataURL('image/jpeg')
  })
}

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
    await panel.getByRole('button', { name: '查看实景' }).press('Enter')
    await expect(image).toBeVisible()
    expect(requests).toHaveLength(2)
  })
}

test('有图无攻略、仅攻略和两者皆无，行程浏览与导出均不取图', async ({ page, localApp }) => {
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
    await expect(detail).toContainText('暂无已核实的实景照片')
    await expect(detail.locator('img')).toHaveCount(0)
    await expect(guide(page)).toContainText(day === 2 ? '部分需要' : '本地暂未收录')
    await page.keyboard.press('Escape')
  }
  await page.getByRole('button', { name: '导出行程', exact: true }).click()
  await page.getByRole('button', { name: '预览正式行程', exact: true }).click()
  const markdown = page.getByLabel('Markdown 预览', { exact: true })
  await expect(markdown).toContainText('拱宸桥')
  await expect(markdown).not.toContainText('wikimedia.org')
  expect(calls.filter(p => !p.endsWith('/query'))).toEqual([])
})

for (const mode of ['断网', '拒绝', '超时', '坏图片']) {
  test(mode + '不影响预约出处、提醒预填或用户输入', async ({ page, localApp }) => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route(preview, async route => {
      await gate
      if (mode === '断网') return route.abort('internetdisconnected')
      if (mode === '坏图片') return route.fulfill({ json: 'data:image/jpeg;base64,AAAA' })
      return route.fulfill({ status: mode === '超时' ? 504 : 403 })
    })
    const { calls, read } = await seed(localApp, page, '杭州', [temple])
    const before = await read()
    await open(page).press('Enter')
    const add = guide(page).getByRole('button', { name: '添加订票提醒' })
    await add.press('Enter')
    await expect(page.getByLabel('提醒钟点')).toHaveValue('08:00')
    await page.getByRole('button', { name: '取消', exact: true }).press('Enter')
    expect(calls.some(path => path.endsWith('/preview'))).toBe(false)
    const lookups = calls.filter(p => p.includes('booking-guides')).length
    await photos(page).getByRole('button', { name: '查看实景' }).press('Enter')
    await add.press('Enter')
    await page.getByLabel('票名').fill('我的手填票')
    release()
    await expect(page.locator('.photo-status')).toContainText('无法加载')
    await expect(page.getByLabel('票名')).toHaveValue('我的手填票')
    await page.getByRole('button', { name: '取消', exact: true }).press('Enter')
    await expect(guide(page).getByRole('link')).toHaveAttribute('href', /hzzx\.gov\.cn/)
    expect(calls.filter(p => p.includes('booking-guides'))).toHaveLength(lookups)
    expect(calls.filter(p => !p.endsWith('/query'))).toEqual(['/api/place-photos/preview'])
    expect(await read()).toEqual(before)
  })
}

test('切图后迟到的第一张不会覆盖第二张', async ({ page, localApp }) => {
  await seed(localApp, page, '成都', [cottage])
  const data = await fixture(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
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

test('同一活动编号换分店，关闭详情后旧照片不能回填', async ({ page, localApp }) => {
  const other = '四灶儿·地道杭帮菜(西湖景区·吴山广场店)'
  const { read } = await seed(localApp, page, '杭州', [['四灶儿·地道杭帮菜(湖墅南路店)', 'B0I67ANJ5X']])
  // This fixture maps only the first branch. Neither shop has a published photograph.
  await page.route('**/api/place-photos/query', route => route.request().postDataJSON().place_id === 'amap:B0I67ANJ5X'
    ? route.fulfill({ json: [{ digest: 'fixture', caption: '模拟门店照片', author: '测试', license: 'CC0 1.0',
      source_url: 'https://example.invalid/work', license_url: 'https://example.invalid/license', checked_on: '2026-12-22' }] })
    : route.continue())
  const data = await fixture(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(preview, async route => { await gate; await route.fulfill({ json: data }) })
  const sent = page.waitForRequest(preview)
  await open(page).press('Enter')
  await photos(page).getByRole('button', { name: '查看实景' }).press('Enter')
  await sent
  await page.keyboard.press('Escape')
  const doc = await read()
  const stop = doc.data.days[0].activities[0]
  stop.title = stop.place.name = other
  stop.place.id = 'amap:B0G0AZTG34'
  doc.revision++
  await writeFile(resolve(localApp.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc))
  await page.getByRole('button', { name: '历史旅行' }).press('Enter')
  await page.getByRole('dialog', { name: '历史旅行' }).getByText('杭州实景测试', { exact: true }).first().click()
  await page.getByRole('button', { name: '查看' + other + '的预约攻略与实景' }).press('Enter')
  await expect(page.getByRole('dialog')).toContainText('暂无已核实')
  release()
  await expect(page.getByRole('dialog')).not.toContainText('模拟门店照片')
  await expect(page.getByRole('dialog').locator('img')).toHaveCount(0)
})
