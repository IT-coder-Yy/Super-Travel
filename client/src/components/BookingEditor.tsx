import { useEffect, useRef, useState, type ReactNode } from 'react'
import { bookingTime, type BookingEdit, type BookingRule, type TripDay } from '../types'
import { visitDate } from './BookingDifference'
import { Dialog } from './Dialog'

export function reminderLabel(ticket: BookingEdit, day: TripDay | undefined, departureDate?: string | null) {
  if (ticket.completedAt) {
    const original = ticket.visit
    const activity = day?.activities.find(item => item.id === ticket.activityId)
    const sameDay = original && day && (original.departureDate
      ? visitDate(original.day, original.departureDate) === visitDate(day.day, departureDate)
      : original.day === day.day)
    return sameDay && original.time === activity?.time ? '已完成' : '已订票 · 待协调'
  }
  const rule = ticket.reminder
  if (!rule.enabled) return '提醒已关闭'
  const lead = rule.unit === 'hours' ? `提前 ${rule.amount} 小时` : `提前 ${rule.amount} 天 · ${rule.time ?? '参观时刻'}`
  return departureDate ? lead : lead + ' · 待补出发日期'
}

export type BookingSuggestion = { name: string; amount?: number; time?: string }

type Props = {
  id: string
  activity: { id: string; title: string }
  day?: TripDay
  ticket?: BookingEdit
  suggestion?: BookingSuggestion
  departureDate?: string | null
  reviewedRevision?: number
  recovery?: ReactNode
  onSave: (item: BookingEdit) => Promise<void>
  onClose: () => void
}

export function BookingEditor({ id, activity, day, ticket, suggestion, departureDate, reviewedRevision, recovery, onSave, onClose }: Props) {
  const [name, setName] = useState(ticket?.name ?? suggestion?.name ?? '')
  const [enabled, setEnabled] = useState(ticket?.reminder.enabled ?? true)
  const [amount, setAmount] = useState(String(ticket?.reminder.amount ?? (suggestion ? suggestion.amount ?? '' : 1)))
  const [unit, setUnit] = useState<BookingRule['unit']>(ticket?.reminder.unit ?? 'days')
  const [time, setTime] = useState(ticket?.reminder.time ?? suggestion?.time ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const saveButton = useRef<HTMLButtonElement>(null)
  const previousTicket = useRef(ticket)
  useEffect(() => { if (error && !recovery && !saving) saveButton.current?.focus() }, [error, recovery, saving])
  useEffect(() => {
    const previous = previousTicket.current
    previousTicket.current = ticket
    if (reviewedRevision === undefined) return
    setError('')
    if (!ticket) return
    if (name === (previous?.name ?? '')) setName(ticket.name)
    const rule = previous?.reminder
    if (enabled === (rule?.enabled ?? true) || ticket.completedAt) setEnabled(ticket.reminder.enabled)
    if (amount === String(rule?.amount ?? 1) && unit === (rule?.unit ?? 'days') && time === (rule?.time ?? '')) {
      setAmount(String(ticket.reminder.amount)); setUnit(ticket.reminder.unit); setTime(ticket.reminder.time ?? '')
    }
  }, [reviewedRevision])
  const validAmount = /^[1-9][0-9]*$/.test(amount) && Number.isSafeInteger(Number(amount))
  const validTime = unit === 'hours' || time === '' || bookingTime.test(time)

  return <Dialog title={ticket ? '编辑订票待办' : '添加订票待办'} onClose={onClose} busy={saving}>
    <form className="edit-content booking-form" onSubmit={async event => {
      event.preventDefault()
      if (submitting.current || recovery || !name.trim() || !validAmount || !validTime) return
      submitting.current = true; setSaving(true); setError('')
      try {
        await onSave({ id, activityId: activity.id, name: name.trim(), reminder: {
          enabled, amount: Number(amount), unit, ...(unit === 'days' && time ? { time } : {}),
        } })
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '保存失败，请重试。')
        setSaving(false)
      } finally { submitting.current = false }
    }}>
      {recovery}
      {reviewedRevision !== undefined && <p role="status">已读取最新行程。{ticket ? `当前保存的是「${ticket.name}」· ${reminderLabel(ticket, day, departureDate)}。` : '这张新票尚未存入草稿。'}核对下面的输入后可再次保存。</p>}
      <fieldset className="editor-form" disabled={saving}>
        <p>{activity.title}</p>
        <label className="field-label">票名<input value={name} maxLength={200} placeholder="例如入馆票或特展票" onChange={event => setName(event.target.value)} /></label>
        {ticket?.completedAt ? <p>{reminderLabel(ticket, day, departureDate)}</p> : <label className="preference-enabled"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />开启这张票的提醒</label>}
        <div className="place-timing-fields">
          <label className="field-label">提前量<input inputMode="numeric" list="booking-amounts" value={amount} onChange={event => setAmount(event.target.value)} aria-invalid={!validAmount || undefined} /></label>
          <datalist id="booking-amounts">{[1, 3, 7].map(value => <option key={value} value={value} />)}</datalist>
          <label className="field-label">提前单位<select value={unit} onChange={event => setUnit(event.target.value as BookingRule['unit'])}><option value="days">天</option><option value="hours">小时</option></select></label>
        </div>
        {!validAmount && (suggestion && !amount ? <p className="muted-note">无可用的固定放票时间，请自行填写提前量。</p> : <p role="alert" className="inline-error">提前量请填正整数，例如 7。</p>)}
        {unit === 'days' && <label className="field-label">提醒钟点（北京时间，选填）<input value={time} placeholder="留空沿用参观时刻，如 09:00" onChange={event => setTime(event.target.value)} aria-invalid={!validTime || undefined} /></label>}
        {!validTime && <p role="alert" className="inline-error">请按 24 小时制填写，例如 20:00。</p>}
        {enabled && !ticket?.completedAt && !departureDate && <p className="muted-note">待补出发日期。可以先保存这张票的提醒设置。</p>}
        {error && !recovery && <p className="inline-error" role="alert">{error}</p>}
        <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>取消</button><button ref={saveButton} className="primary-button" type="submit" disabled={!!recovery || !name.trim() || !validAmount || !validTime}>存入草稿</button></div>
      </fieldset>
    </form>
  </Dialog>
}
