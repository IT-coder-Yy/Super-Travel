import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, readFile, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Page } from '@playwright/test'
import { createWorkspace, type Conversation, type HomeBookingList, type Place, type TripExportSnapshot } from '../../src/types'
import { expect, test as base, type LocalApp } from '../fixtures/local-app'

const utc = '2027-01-10T11:59:00Z'
const clock = (app: LocalApp) => app.request('/test-fixture/booking-clock', 'POST', { utc })
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const cost = (amountFen: number) => ({ amountFen, currency: 'CNY', source: 'user' } as const)
const place = (name: string, index: number): Place => ({ id: 'baidu:journey-' + index, name,
  provider: 'baidu', coordinateSystem: 'wgs84', latitude: 30, longitude: 110 + index / 100, address: '模拟地址' })

const test = base.extend<{ doc: Conversation }>({
  doc: async ({ localApp, page }, use) => {
    await localApp.reset()
    await clock(localApp)
    await page.clock.setFixedTime(new Date(utc))
    await localApp.request('/test-fixture/routes', 'POST', { profile: 'verified' })
    const doc: Conversation = await localApp.request('/conversations', 'POST', { title: '三日行程联测', data: createWorkspace() })
    try { await use(doc) }
    finally {
      await page.close()
      await localApp.reset()
      for (const folder of ['conversations', 'backups']) {
        const path = resolve(localApp.dataDir, folder, doc.id + '.json')
        if (existsSync(path)) await expect(() => unlink(path)).toPass({ timeout: 3000 })
      }
    }
  },
})
test.use({ reducedMotion: 'reduce', timezoneId: 'America/Los_Angeles' })

// 只写入初始行程样本。车次、清单、票和后续版本全部使用正式接口。
async function seed(app: LocalApp, doc: Conversation, city: '杭州' | '成都') {
  const path = '/conversations/' + doc.id
  const stops = city === '杭州' ? ['灵隐寺', '西溪国家湿地公园', '良渚博物院'] : ['成都大熊猫繁育研究基地', '成都博物馆', '武侯祠']
  doc.data.trip = { destination: city, summary: city + '三日游', generatedAt: utc,
    departureDate: city === '杭州' ? '2099-01-16' : '2027-01-16',
    lodging: { place: place('模拟住处', 4), nightlyCost: cost(9800) } }
  doc.data.days = stops.map((title, i) => ({ day: i + 1, title, subtitle: '模拟行程', activities: [
    { id: 'visit-' + i, title, time: '10:00', duration: '约 60 分钟', description: '原行程备注', x: 0, y: 0,
      place: place(title, i), cost: [cost(1250), cost(0)][i] },
  ] }))
  doc.data.candidates = [{ id: 'reserve', destination: city, title: '备用景点', place: place('备用景点', 5),
    duration: '约 60 分钟', description: '候选独有备注', cost: cost(5600) }]
  await writeFile(resolve(app.dataDir, 'conversations', doc.id + '.json'), JSON.stringify(doc))
  const reminder = { enabled: true, amount: 1, unit: 'days', time: '20:00' }
  const ticket = { id: randomUUID(), name: '已办入场票', activityId: 'visit-0', reminder }
  const preparations = [{ name: '查天气' }, { name: '第二天带伞', day: 2 },
    { name: '带入场凭证', activityId: 'visit-0' }, { name: '备用安排', activityId: 'reserve' }]
    .map(item => ({ ...item, id: randomUUID(), completed: false,
      reminder: item.activityId ? { enabled: true, amount: 2, unit: 'hours' } : reminder }))
  let staged = await app.request(path, 'PUT', { title: doc.title, expected_revision: doc.revision,
    data: { ...doc.data, draft: doc.data.days, draftBookingActions: [ticket], draftPreparations: preparations } })
  const post = (action: string, revision: number, fields = {}) =>
    app.request(path + '/trip/' + action, 'POST', { expected_revision: revision, ...fields })
  if (city === '杭州') {
    const trains = await post('trains/search', staged.revision, { origin: '南京' })
    staged = await post('trains/select', staged.revision, {
      outbound_id: trains.outbound.options[0].option_id, inbound_id: trains.inbound.options[0].option_id,
    })
  }
  const applied = await post('apply', staged.revision)
  await post('bookings/' + ticket.id + '/complete', applied.revision)
  return { read: () => app.request(path) as Promise<Conversation>,
    pdf: (revision: number) => post('export', revision, { format: 'pdf' }) as Promise<TripExportSnapshot> }
}

function formal({ data }: Conversation) {
  const { days, trip, candidates, bookingActions, preparations } = data
  return { days, trip, candidates, bookingActions, preparations }
}

test('杭州三日，已办票的活动移入候选再排入，草稿、导出、重启和恢复共用同一版本', async ({ page, localApp, doc }) => {
  const { read, pdf } = await seed(localApp, doc, '杭州')
  const original = formal(await read())
  async function reminders() {
    const { groups }: HomeBookingList = await localApp.request('/conversations/booking-reminders')
    return Object.fromEntries(groups.upcoming.filter(row => row.conversationId === doc.id).map(row => [row.name, row.dueTime]))
  }
  const initial = await reminders()
  expect(initial).toEqual({ 查天气: '2099-01-15 20:00', 第二天带伞: '2099-01-16 20:00', 带入场凭证: '2099-01-16 08:00' })
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  await button(page, '编辑当天行程').click()
  await page.getByLabel('备注', { exact: true }).fill('新安排备注')
  await page.getByLabel('活动费用（元）', { exact: true }).fill('25.00')
  await page.locator('#park-trip-activity-visit-0').click()
  await expect(page.locator('#park-trip-activity-visit-0')).toHaveCount(0)
  await page.getByRole('dialog').getByRole('button', { name: /^准备清单/ }).click()
  const list = page.getByRole('dialog', { name: '准备清单' })
  await expect(list.getByRole('region', { name: '带入场凭证' })).toContainText('提醒暂停')
  await list.getByRole('region', { name: '查天气' }).getByRole('button', { name: '标记完成' }).click()
  await expect(list.getByRole('region', { name: '查天气' })).toContainText('已完成')
  await list.getByRole('button', { name: '关闭窗口' }).click()
  await button(page, '关闭窗口').click()
  await button(page, '候选').click()
  await page.locator('#insert-trip-candidate-visit-0').click()
  await page.getByLabel('目标日期', { exact: true }).selectOption('1')
  await button(page, '检查可用时段').click()
  await page.getByRole('radio').first().check()
  await page.getByLabel('开始时间', { exact: true }).fill('11:00')
  await button(page, '排入草稿').click()
  await expect(page.getByRole('dialog', { name: '候选池' })).toBeVisible()
  await button(page, '关闭窗口').click()
  const draft = await read()
  expect(formal(draft)).toEqual(original)
  expect(await reminders()).toEqual(initial)
  expect(draft.data.draft?.[0].activities[0]).toMatchObject({ id: 'visit-0', time: '11:00', description: '新安排备注', cost: cost(2500) })
  await button(page, '导出行程').click()
  await button(page, '导出已保存正式版').click()
  const preview = page.getByLabel('Markdown 预览', { exact: true })
  await expect(preview).toContainText('已知费用小计（人民币，用户填写）：¥12.50')
  await expect(preview).not.toContainText('新安排备注')
  await page.keyboard.press('Escape')
  await button(page, '继续编辑草稿').click()
  await button(page, '应用修改').click()
  await expect(page.locator('.booking-overview')).toContainText('1 张待协调')
  const applied = await read()
  expect(applied.data.draft).toBeNull()
  expect(applied.data.preparations).toEqual(draft.data.draftPreparations)
  expect(applied.data.bookingActions).toEqual(original.bookingActions)
  expect(applied.data.candidates).toEqual(original.candidates)
  await page.goto('about:blank')
  await localApp.restart()
  await clock(localApp)
  await page.goto(localApp.url)
  await expect(page.locator('.activity-booking')).toContainText('已订票 · 待协调')
  expect(await read()).toEqual(applied)
  expect(await reminders()).toEqual({ 第二天带伞: '2099-01-16 20:00', 带入场凭证: '2099-01-16 09:00' })
  const exported = await pdf(applied.revision)
  expect(exported.revision).toBe(applied.revision)
  expect(exported.pdfBase64).toMatch(/^JVBER/)
  for (const text of [exported.markdown, exported.previewText]) {
    for (const term of ['新安排备注', 'G101', 'G102', '每晚 ¥98.00，合计 ¥196.00', '免费，用户填写',
      '已知费用小计（人民币，用户填写）：¥25.00', '费用未知项：1 项']) expect(text).toContain(term)
    expect(text).not.toContain('备用景点')
  }
  await button(page, '恢复上一版行程').click()
  await expect(page.locator('.booking-overview')).toContainText('已完成 1 张')
  expect(formal(await read())).toEqual(original)
  expect(await reminders()).toEqual(initial)
})

test('成都三日，票种和停开规则分别查询，改时草稿和未发输入跨两城回放，放弃后保留原票', async ({ page, localApp, doc }) => {
  const { read } = await seed(localApp, doc, '成都')
  const original = formal(await read())
  const catalog = resolve(localApp.dataDir, 'fixture-guides.toml')
  const previous = existsSync(catalog) ? await readFile(catalog) : undefined
  try {
    await copyFile(new URL('../../../server/src/booking_guides.toml', import.meta.url), catalog)
    const { results } = await localApp.request('/booking-guides/query', 'POST', { city: '成都', venues: [
      { name: '武侯祠', ticket: '学生集体免费参观' }, { name: '成都大熊猫繁育研究基地', ticket: '普通日票' },
      { name: '金沙遗址博物馆', visit_date: '2027-01-16' },
    ] })
    expect(results.map((item: { requirement: string }) => item.requirement)).toEqual(['必须预约', '部分需要', '暂停开放'])
  } finally {
    if (previous) await writeFile(catalog, previous)
    else if (existsSync(catalog)) await unlink(catalog)
  }
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0)
  const input = page.getByLabel('旅行对话输入')
  await input.fill('帮我改成下午去，暂未发送')
  await button(page, '编辑当天行程').click()
  await page.getByLabel('时间', { exact: true }).fill('11:15')
  await expect(page.getByRole('region', { name: '草稿中的预约差异' })).toContainText('已订票')
  await button(page, '关闭窗口').click()
  await expect.poll(async () => (await read()).data.draft?.[0].activities[0].time).toBe('11:15')
  const draft = await read()
  await button(page, '看示例').click()
  for (const title of ['杭州三日人文慢游', '成都三日美食漫游']) {
    await button(page, title).click()
    await button(page, '跳到结果').click()
    await expect(page.locator('.replay-result')).toContainText(title.startsWith('杭州') ? '杭州灵隐飞来峰' : '金沙遗址博物馆全馆暂停开放')
  }
  await button(page, '退出示例').click()
  await expect(input).toHaveValue('帮我改成下午去，暂未发送')
  await expect(page.locator('.activity')).toContainText('11:15')
  expect(await read()).toEqual(draft)
  await button(page, '继续编辑草稿').click()
  await button(page, '放弃修改').click()
  await expect(page.locator('.activity')).toContainText('10:00')
  const saved = await read()
  expect(saved.data.draft).toBeNull()
  expect(formal(saved)).toEqual(original)
})
