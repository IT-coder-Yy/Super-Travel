import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

export function Dialog({ title, children, onClose, wide = false, busy = false, className = '', closeLabel, action, suspended }: {
  title: string; closeLabel?: string; children: ReactNode; onClose: () => void; wide?: boolean; busy?: boolean; className?: string
  action?: ReactNode; suspended?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const origin = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (suspended) return
    const dialog = ref.current!
    // 查看地图时仅关闭原生弹窗，保留详情内容。重开前先还原浏览器要回焦的活动卡。
    if (suspended === false) {
      if (origin.current) origin.current.focus({ preventScroll: true })
      else if (document.activeElement instanceof HTMLElement) origin.current = document.activeElement
    }
    dialog.showModal()
    return () => {
      dialog.close()
      if (document.activeElement === origin.current) origin.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [suspended])
  return <dialog ref={ref} aria-label={title} className={`dialog ${wide ? 'dialog--wide' : ''} ${className}`} onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy) onClose() }} onClick={event => { if (!busy && event.target === event.currentTarget) onClose() }}
    onKeyDownCapture={event => {
      if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) {
        event.preventDefault(); event.stopPropagation()
      }
    }}>
    <div className="dialog-header"><h2>{title}</h2>{action}<button className="icon-button" onClick={onClose} disabled={busy} aria-label={closeLabel ?? "关闭窗口"}>{closeLabel}<X size={21} /></button></div>
    {children}
  </dialog>
}
