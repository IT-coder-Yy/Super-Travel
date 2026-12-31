import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { readHomeBookings } from '../api'
import type { HomeBooking, HomeBookingList } from '../types'
import { bookingLabels, watchReminderClock } from './BookingReminders'
import { visitTimeLabel } from './BookingDifference'

const headings = { attention: '待协调与已到期', today: '今天出发', upcoming: '即将提醒', undated: '待补日期' } as const
const ticketButtonId = (item: HomeBooking) => `home-${item.kind === 'preparation' ? 'preparation' : 'ticket'}-${item.conversationId}-${item.id}`

function focusTicket(id: string) {
  const button = document.getElementById(id) ?? document.querySelector<HTMLElement>('[data-home-ticket]') ?? document.querySelector<HTMLElement>('.brand-mark')
  button?.focus({ preventScroll: true })
  if (button && document.activeElement === button) button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
export function returnToHomeBooking(item: HomeBooking) {
  requestAnimationFrame(() => focusTicket(ticketButtonId(item)))
}

export function HomeBookingReminders({ refreshKey, disabled, onOpen, onRecovery }: {
  refreshKey: string; disabled: boolean; onOpen: (item: HomeBooking) => void; onRecovery: () => void
}) {
  const [snapshot, setSnapshot] = useState<HomeBookingList | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const focused = useRef('')
  useEffect(() => {
    let active: AbortController | undefined
    const stop = watchReminderClock(async () => {
      active?.abort()
      const controller = new AbortController()
      active = controller
      try {
        const fresh = await readHomeBookings(controller.signal)
        if (controller.signal.aborted) return
        focused.current = document.activeElement?.closest<HTMLElement>('[data-home-ticket]')?.id ?? ''
        setSnapshot(fresh); setFailed(false)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    })
    return () => { active?.abort(); stop() }
  }, [refreshKey, retry])
  useLayoutEffect(() => {
    if (focused.current && document.activeElement === document.body) focusTicket(focused.current)
    focused.current = ''
  }, [snapshot])

  if (!failed && !snapshot?.unavailable && !Object.values(snapshot?.groups ?? {}).some(items => items.length)) return null
  const title = Object.values(snapshot?.groups ?? {}).some(items => items.some((item: HomeBooking) => item.kind === 'preparation')) ? '行程提醒' : '预约提醒'
  return <section className="home-bookings" aria-label={'首页' + title}>
    <h2>{title} <small>北京时间</small></h2>
    {failed && <p role="alert">首页提醒刷新失败。 <button className="text-button" onClick={() => setRetry(value => value + 1)}>重试</button></p>}
    {!!snapshot?.unavailable && <p>{snapshot.unavailable} 个行程暂时无法读取。 <button className="text-button" onClick={onRecovery}>查看恢复选项</button></p>}
    <div className="home-booking-groups">
      {(Object.keys(headings) as (keyof typeof headings)[]).map(group => {
        const items = snapshot?.groups[group]
        return items?.length ? <section key={group} aria-label={headings[group]}>
          <h3>{headings[group]}</h3>
          {items.map(item => <button type="button" key={ticketButtonId(item)} id={ticketButtonId(item)} data-home-ticket
            disabled={disabled} onClick={() => onOpen(item)}>
            <strong>{item.title} · {item.kind === 'preparation' ? <>准备清单 · {item.scope} · {item.name}</>
              : <>{item.visit.placeName} · {item.name} · {item.conflict ? '原预约' : '参观'} {visitTimeLabel(item.visit)}</>}</strong>
            <span>{item.conflict && '待协调 · '}{item.kind === 'preparation' && item.state === 'due' ? '已到期 · 待准备'
              : item.conflict && item.state === 'completed' ? '已订票' : bookingLabels[item.state]}
              {item.dueTime && ` · ${item.dueTime} 提醒`}{item.departureDate && ` · ${item.departureDate} 出发`}</span>
          </button>)}
        </section> : null
      })}
    </div>
  </section>
}
