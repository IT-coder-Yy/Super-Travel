import { useLayoutEffect } from 'react'

// 某些触屏浏览器弹出键盘时只改变 visualViewport，100dvh 仍包含被挡住的区域。
export function useKeyboardViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const root = document.documentElement
    let frame = 0
    let beforeInput: { width: number; height: number } | null = null
    function reset() {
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
        const restoredHeight = rotated ? width * 0.75 : height
        beforeInput = { width: window.innerWidth, height: root.dataset.keyboard ? restoredHeight : window.innerHeight }
      }
      const layoutHeight = Math.max(window.innerHeight, beforeInput?.height ?? 0)
      // 用户缩放页面时不接管取景。点按保存时即使输入框先失焦，也要等键盘收起后再恢复布局。
      if (viewport.scale !== 1 || viewport.height >= layoutHeight - 1) {
        if (beforeInput && viewport.scale === 1) beforeInput.height = window.innerHeight
        if (!root.dataset.keyboard) return
        reset()
      } else {
        if (!editing && !root.dataset.keyboard) return
        root.dataset.keyboard = 'open'
        root.style.setProperty('--keyboard-top', viewport.offsetTop + 'px')
        root.style.setProperty('--keyboard-height', viewport.height + 'px')
      }
      // 恢复首页提醒后，仍聚焦的输入框也需要留在可见范围。
      if (editing && viewport.scale === 1) input?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    function schedule(event: Event) {
      if (event.type === 'focusin' && !root.dataset.keyboard && matchMedia('(any-pointer:coarse)').matches) {
        beforeInput = { width: window.innerWidth, height: window.innerHeight }
      }
      if (!frame) frame = requestAnimationFrame(update)
    }
    viewport.addEventListener('resize', schedule)
    viewport.addEventListener('scroll', schedule)
    document.addEventListener('focusin', schedule)
    return () => {
      cancelAnimationFrame(frame)
      viewport.removeEventListener('resize', schedule)
      viewport.removeEventListener('scroll', schedule)
      document.removeEventListener('focusin', schedule)
      reset()
    }
  }, [])
}
