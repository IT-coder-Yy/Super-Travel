import { test, expect } from '../fixtures/local-app'

test('开场三秒后开放真实工作区，遮罩期间键盘不会进入底层', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto('/')
  const intro = page.getByRole('dialog', { name: 'SuperTravel 开场动画' })
  await expect(intro).toBeVisible()
  await expect(intro).toBeFocused()
  await expect(intro.getByRole('button')).toHaveCount(0)
  await expect(page.locator('#root > div').first()).toHaveAttribute('inert', '')
  await expect(intro).toHaveCount(0, { timeout: 4000 })
  await expect(page.getByRole('button', { name: '返回地图首页' })).toBeFocused()
  await page.getByRole('button', { name: '设置与更新' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  expect(errors).toEqual([])
})

test('开场末帧先结束、计时回调晚到时仍把焦点交给首页', async ({ page }) => {
  await page.addInitScript(() => {
    const browser: Window = window
    const schedule = browser.setTimeout.bind(browser)
    browser.setTimeout = (handler, delay, ...args) => {
      const overlay = document.querySelector('.startup-intro')
      if (delay !== 3000 || typeof handler !== 'function' || !overlay) return schedule(handler, delay, ...args)
      // 在末帧移除遮罩后，投递已排队的兜底回调。
      const removed = new MutationObserver(() => {
        if (overlay.isConnected) return
        removed.disconnect()
        handler(...args)
        document.documentElement.dataset.lateIntroTimer = 'done'
      })
      removed.observe(overlay.parentElement!, { childList: true })
      return 0
    }
  })
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('data-late-intro-timer', 'done')
  await expect(page.getByRole('button', { name: '返回地图首页' })).toBeFocused()
})

test('开场消失后已经聚焦的输入框能接住第一行文字', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    const ready = new MutationObserver(() => {
      const input = document.querySelector<HTMLInputElement>('[aria-label="旅行对话输入"]')
      if (!input || input.closest('[inert]') || document.querySelector('.startup-intro')) return
      ready.disconnect()
      input.focus()
      requestAnimationFrame(() => { document.body.dataset.firstInput = 'ready' })
    })
    ready.observe(document, { childList: true, subtree: true })
  })
  await page.goto('/')
  await expect(page.locator('body')).toHaveAttribute('data-first-input', 'ready')
  const input = page.getByLabel('旅行对话输入')
  await expect(input).toBeFocused()
  await page.keyboard.insertText('先别发送')
  await expect(input).toHaveValue('先别发送')
})

test('字母与功能键均可跳过，按键不进入底层工作区', async ({ page }) => {
  for (const key of ['x', 'Space', 'Tab', 'Escape']) {
    await page.goto('/')
    await expect(page.locator('.startup-intro')).toBeFocused()
    await page.evaluate(() => document.addEventListener('keydown', () => { document.body.dataset.keyReachedWorkspace = 'yes' }))
    await page.keyboard.press(key)
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    await expect(page.getByLabel('旅行对话输入')).toHaveValue('')
    await expect(page.locator('body')).not.toHaveAttribute('data-key-reached-workspace', 'yes')
  }
})

test('减少动态效果或 Canvas 不可用时不会等待完整开场', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  await expect(page.locator('.startup-intro')).toHaveCount(0, { timeout: 1000 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => { HTMLCanvasElement.prototype.getContext = () => null })
  await page.reload()
  await expect(page.locator('.startup-intro')).toHaveCount(0, { timeout: 1000 })
  await expect(page.getByRole('button', { name: '设置与更新' })).toBeVisible()
})
