import { useLayoutEffect } from 'react'

// 某些触屏浏览器弹出键盘时只改变 visualViewport，100dvh 仍包含被挡住的区域。
export function useKeyboardViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const root = document.documentElement
    let frame = 0
    function reset() {
      delete root.dataset.keyboard
      root.style.removeProperty('--keyboard-top')
      root.style.removeProperty('--keyboard-height')
    }
    const update = () => {
      frame = 0
      const input = document.activeElement
      const editing = input?.matches('input:not([type=checkbox],[type=radio]), textarea')
      // 用户缩放页面时不接管取景。点按保存时即使输入框先失焦，也要等键盘收起后再恢复布局。
      if (viewport.scale !== 1 || viewport.height >= window.innerHeight - 1) {
        if (root.dataset.keyboard) reset()
        return
      }
      if (!editing && !root.dataset.keyboard) return
      root.dataset.keyboard = 'open'
      root.style.setProperty('--keyboard-top', viewport.offsetTop + 'px')
      root.style.setProperty('--keyboard-height', viewport.height + 'px')
      if (editing) input?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    function schedule() {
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
