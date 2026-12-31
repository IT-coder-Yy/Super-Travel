import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ApiError, markBooking, readBookingReminders, readConversation } from '../api'
import type { BookingAction, BookingReminder, BookingReminderList, Conversation, ConversationSummary } from '../types'
import { BookingDifference, visitLabel, visitTimeLabel } from './BookingDifference'
import { Dialog } from './Dialog'

export const bookingLabels: Record<BookingReminder['state'], string> = {
  due: '已到期 · 未读', read: '已读 · 待订票', upcoming: '尚未到期', needs_date: '待补出发日期',
  needs_visit: '待确认参观日期', off: '提醒已关闭', completed: '已完成', ended: '已结束',
}

export function watchReminderClock(refresh: (signal: AbortSignal) => void) {
  let timer: number
  let active: AbortController | undefined
  let paused = false
  function stop() {
    window.clearTimeout(timer)
    active?.abort()
  }
  function check() {
    stop()
    if (paused || document.hidden) return
    active = new AbortController()
    refresh(active.signal)
    timer = window.setTimeout(check, 60_000 - Date.now() % 60_000)
  }
  function hide() { paused = true; stop() }
  function show() { paused = false; check() }
  check()
  window.addEventListener('focus', check)
  window.addEventListener('pagehide', hide)
  window.addEventListener('pageshow', show)
  document.addEventListener('visibilitychange', check)
  return () => {
    stop()
    window.removeEventListener('focus', check)
    window.removeEventListener('pagehide', hide)
    window.removeEventListener('pageshow', show)
    document.removeEventListener('visibilitychange', check)
  }
}

type Props = { current: ConversationSummary; blocked: boolean; ticketId?: string; onReturn?: () => void; onSaved: (document: Conversation, previousRevision: number) => void; onAdjust: (item: BookingReminder, revision: number) => void }

function actionConfirmed(action: BookingAction, item: BookingReminder, observed: BookingReminder | undefined) {
  if (!observed || observed.activityId !== item.activityId) return false
  if (action === 'end' || action === 'read' || action === 'complete' || action === 'reopen') {
    if (observed.visit.placeId !== item.visit.placeId || observed.visit.day !== item.visit.day ||
      observed.visit.time !== item.visit.time || observed.visit.departureDate !== item.visit.departureDate) return false
    if (action === 'end') return observed.state === 'ended'
    if (action === 'complete') return observed.state === 'completed'
    if (action === 'reopen') return observed.state !== 'completed' && observed.state !== 'ended'
    return observed.state === 'read' && observed.dueTime === item.dueTime
  }
  const target = item.change?.current
  return target && observed.state !== 'ended' && (action !== 'rebook' || observed.state === 'completed') &&
    observed.visit.placeId === target.placeId && observed.visit.day === target.day &&
    observed.visit.time === target.time && observed.visit.departureDate === target.departureDate
}

export function BookingReminders({ current, blocked, ticketId, onReturn, onSaved, onAdjust }: Props) {
  const { id, revision } = current
  const [snapshot, setSnapshot] = useState<BookingReminderList | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [readError, setReadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [retry, setRetry] = useState(0)
  const generation = useRef(0)
  const writing = useRef(false)
  const mounted = useRef(false)
  const list = useRef<HTMLDivElement>(null)
  const returnToTicket = useRef<{ id: string; action: BookingAction } | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => watchReminderClock(async signal => {
    if (writing.current) return
    const request = ++generation.current
    try {
      const fresh = await readBookingReminders(id, signal)
      if (!signal.aborted && request === generation.current) {
        setSnapshot(old => old && old.revision > fresh.revision ? old : fresh); setReadError('')
      }
    } catch {
      if (!signal.aborted && request === generation.current) setReadError('暂时无法读取预约提醒。')
    }
  }), [id, revision, open, retry, ticketId])

  useEffect(() => {
    if (busy || !returnToTicket.current || !list.current) return
    const { id, action } = returnToTicket.current
    const target = list.current.querySelector<HTMLElement>(`[data-${action}="${id}"]`)
      ?? list.current.querySelector<HTMLElement>(`[data-coordinate="${id}"]`)
      ?? list.current.querySelector<HTMLElement>(`[data-complete="${id}"]`)
      ?? list.current.querySelector<HTMLElement>('summary, [data-complete]')
      ?? list.current.closest('dialog')?.querySelector('button')
    target?.focus(); returnToTicket.current = null
  }, [busy, snapshot])

  async function mark(item: BookingReminder, action: BookingAction) {
    if (!snapshot || writing.current || blocked || readError) return
    const expected = snapshot.revision
    writing.current = true; generation.current++; setBusy(true); setActionError('')
    try {
      const result = await markBooking(id, item.id, action, expected)
      if (!mounted.current) return
      setSnapshot({ revision: result.conversation.revision, items: result.items }); setReadError('')
      onSaved(result.conversation, expected)
    } catch (cause) {
      const fresh = await readBookingReminders(id).catch(() => null)
      if (!mounted.current) return
      if (fresh) { setSnapshot(fresh); setReadError('') }
      else setReadError('暂时无法读取预约提醒。')
      const observed = fresh?.items.find(other => other.id === item.id)
      if (!(cause instanceof ApiError && cause.status < 500) && fresh?.revision === expected + 1 && actionConfirmed(action, item, observed)) {
        const saved = await readConversation(id).catch(() => null)
        if (mounted.current && saved?.revision === fresh.revision) onSaved(saved, expected)
      } else setActionError(cause instanceof Error ? cause.message : '处理失败，请重试。')
    } finally {
      writing.current = false
      if (mounted.current) { returnToTicket.current = { id: item.id, action }; setBusy(false) }
    }
  }

  const all = snapshot?.items ?? []
  if (!all.length && !readError && !open && !ticketId) return null
  const items = ticketId ? all.filter(item => item.id === ticketId) : all
  const unread = all.filter(item => item.state === 'due')
  const conflicts = all.filter(item => item.change)
  const pending = items.filter(item => item.change || (item.state !== 'completed' && item.state !== 'ended'))
  const completed = items.filter(item => !item.change && item.state === 'completed')
  const ended = items.filter(item => item.state === 'ended')
  const disabled = busy || blocked || !!readError
  const undoCompletion = (item: BookingReminder) => <button type="button" className="text-button" data-reopen={item.id}
    aria-label={`撤销完成标记 · ${item.name} · ${visitLabel(item.visit)}`} disabled={disabled} onClick={() => void mark(item, 'reopen')}>撤销完成标记</button>
  const attention = [conflicts.length && `${conflicts.length} 张待协调`, unread.length && `${unread.length} 张到期未读`].filter(Boolean).join(' · ')
  const archive = [completed.length && `已完成 ${completed.length} 张`, ended.length && `已结束 ${ended.length} 张`].filter(Boolean).join(' · ')
  return <>
    <button type="button" className="booking-overview" onClick={() => { setOpen(true); setActionError('') }}>
      <strong aria-live="polite">预约提醒 · {attention || (readError ? '待读取' : pending.length ? `${pending.length} 张待办` : archive)}</strong>
      {unread[0] && <span>{unread[0].placeName} · {unread[0].name} · {unread[0].dueTime}（北京时间）</span>}
    </button>
    {/* 窄屏的行程卡可能已隐藏，模态窗口仍须可见、可关闭。 */}
    {(open || ticketId) && createPortal(<Dialog title={ticketId ? current.title + ' · 预约提醒' : '本行程预约提醒'} onClose={() => { setActionError(''); setOpen(false); onReturn?.() }} busy={busy}>
      <div className="edit-content booking-reminders" ref={list}>
        {readError && <p role="alert">{readError} <button className="text-button" onClick={() => { setActionError(''); setRetry(value => value + 1) }}>重新读取提醒</button></p>}
        {actionError && <p className="inline-error" role="alert">{actionError}</p>}
        {conflicts.length > 0 && <p>预约和行程均按北京时间显示。</p>}
        {pending.map(item => <section key={item.id} aria-label={item.placeName + ' · ' + item.name + ' · ' + visitTimeLabel(item.visit)}>
          <h3>{item.placeName} · {item.name}</h3>
          {!item.change && <p>参观 {visitTimeLabel(item.visit)}</p>}
          <p>{item.change && '待协调 · '}{item.change && item.state === 'completed' ? '已订票' : bookingLabels[item.state]}{item.dueTime && ` · ${item.dueTime}（北京时间）`}</p>
          {item.change && <>
            <BookingDifference visit={item.visit} change={item.change} />
            <details key={JSON.stringify([item.visit, item.change, item.state === 'completed'])}>
              <summary data-coordinate={item.id}>选择协调方式</summary>
              <div className="booking-choices">
                <button type="button" className="secondary-button" disabled={disabled} onClick={() => { setOpen(false); onAdjust(item, snapshot!.revision) }}>保留原预约，调整行程</button>
                {item.change.kind === 'rescheduled' && (item.change.current?.departureDate || !item.visit.departureDate
                  ? <button type="button" className="secondary-button" disabled={disabled} onClick={() => void mark(item, item.state === 'completed' ? 'rebook' : 'adopt')}>
                    {item.state === 'completed' ? '我已办妥改签，确认新安排' : '按新安排更新这张票'}</button>
                  : <p>补上出发日期后可以确认新安排。</p>)}
                {['removed', 'replaced', 'candidate'].includes(item.change.kind) && <><p>结束后保留原票记录。退票需联系出票方。</p>
                  <button type="button" className="text-button" disabled={disabled} onClick={() => void mark(item, 'end')}>确认结束这张本地待办</button></>}
                <button type="button" className="text-button" disabled={busy} onClick={event => {
                  const details = event.currentTarget.closest('details')!
                  details.open = false; details.querySelector('summary')?.focus()
                }}>稍后处理</button>
              </div>
            </details>
          </>}
          {item.state === 'due' && <button type="button" className="secondary-button" data-read={item.id} disabled={disabled} onClick={() => void mark(item, 'read')}>知道了</button>}
          {item.state === 'completed' ? undoCompletion(item) : <button type="button" className="text-button" data-complete={item.id} disabled={disabled} onClick={() => void mark(item, 'complete')}>{item.change ? '已订好原预约的票' : '标记完成'}</button>}
        </section>)}
        {completed.length > 0 && <details open={ticketId ? true : undefined}><summary>已完成 {completed.length} 张</summary>{completed.map(item => <p key={item.id}>
          <span>{item.placeName} · {item.name}</span> · 参观 {visitTimeLabel(item.visit)} {undoCompletion(item)}
        </p>)}</details>}
        {ended.length > 0 && <details open={ticketId ? true : undefined}><summary>已结束 {ended.length} 张</summary>{ended.map(item => <p key={item.id}>{item.name} · {item.booked ? '原票已订' : '原票待订'} · {visitLabel(item.visit)}</p>)}</details>}
        {!snapshot && !readError && <p role="status">正在读取预约…</p>}
        {!items.length && snapshot && !readError && <p>{ticketId ? '这张票已不在当前正式行程中。' : '当前行程还没有正式订票待办。'}</p>}
      </div>
    </Dialog>, document.body)}
  </>
}
