import { useLayoutEffect } from 'react'

// 某些触屏浏览器弹出键盘时只改变 visualViewport，100dvh 仍包含被挡住的区域。
export function useKeyboardViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const root = document.documentElement
    let frame = 0
    let maxOcclusion = 0
    let composer: Element | null = null
    let beforeInput: { width: number; height: number } | null = null
    function reset() {
      maxOcclusion = 0
      delete root.dataset.keyboard
      root.style.removeProperty('--keyboard-top')
      root.style.removeProperty('--keyboard-height')
    }
    const update = () => {
      frame = 0
      const input = document.activeElement
      const editing = input?.matches('input:not([type=checkbox],[type=radio]), textarea')
      if (beforeInput && beforeInput.width !== window.innerWidth) {
        const { width, height } = beforeInput
        // 转屏前的宽度接近转屏后的完整高度。给浏览器栏留出余量，不把键盘的小幅回弹当作收起。
        const rotated = Math.abs(window.innerWidth - height) < Math.abs(window.innerWidth - width)
        if (rotated) maxOcclusion = 0
        const restoredHeight = rotated ? width * 0.75 : height
        beforeInput = { width: window.innerWidth, height: root.dataset.keyboard ? restoredHeight : window.innerHeight }
      }
      const layoutHeight = Math.max(window.innerHeight, beforeInput?.height ?? 0)
      // 窗口和视觉视口可能分两帧缩小，先按两者都能显示的高度排版。
      const visibleHeight = Math.min(window.innerHeight, viewport.height)
      const occlusion = layoutHeight - visibleHeight
      // 失焦和回升的先后顺序不固定。收回至少四分之三的遮挡后，允许浏览器栏仍占部分高度。
      const restored = !editing && occlusion <= maxOcclusion / 4
      // 小屏恢复提醒和概览时会把发送栏挤出视口。只在收起时滚动一次，不重新聚焦。
      if (editing) composer = input?.closest('.chat-composer') ?? null
      const target = editing ? input : restored && root.dataset.keyboard === 'open' && composer
      // 提醒可以先恢复。只要视觉视口仍小于窗口，就继续按可见高度布局。
      if (viewport.scale !== 1 || occlusion <= 1 || (restored && window.innerHeight - visibleHeight <= 1)) {
        if (beforeInput && viewport.scale === 1) beforeInput.height = window.innerHeight
        if (!root.dataset.keyboard) return
        reset()
      } else {
        if (!editing && !root.dataset.keyboard) return
        maxOcclusion = Math.max(maxOcclusion, occlusion)
        root.dataset.keyboard = restored ? 'restored' : 'open'
        root.style.setProperty('--keyboard-top', viewport.offsetTop + 'px')
        root.style.setProperty('--keyboard-height', visibleHeight + 'px')
      }
      if (target && viewport.scale === 1) target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    function schedule(event: Event) {
      if (event.type === 'focusin' && !root.dataset.keyboard && matchMedia('(any-pointer:coarse)').matches) {
        beforeInput = { width: window.innerWidth, height: window.innerHeight }
      }
      if (!frame) frame = requestAnimationFrame(update)
    }
    window.addEventListener('resize', schedule)
    viewport.addEventListener('resize', schedule)
    viewport.addEventListener('scroll', schedule)
    document.addEventListener('focusin', schedule)
    document.addEventListener('focusout', schedule)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', schedule)
      viewport.removeEventListener('resize', schedule)
      viewport.removeEventListener('scroll', schedule)
      document.removeEventListener('focusin', schedule)
      document.removeEventListener('focusout', schedule)
      reset()
    }
  }, [])
}
