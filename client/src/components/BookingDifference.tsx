import { useEffect, useState } from 'react'
import { previewBookingChanges } from '../api'
import type { BookingChange, BookingDraftChange, BookingVisit, Candidate, ConversationSummary, TripDay } from '../types'

export function visitDate(day: number, departureDate?: string | null) {
  return departureDate && new Date(Date.parse(departureDate + 'T00:00:00Z') + (day - 1) * 86_400_000).toISOString().split('T')[0]
}

export function visitTimeLabel(visit: Pick<BookingVisit, 'departureDate' | 'day' | 'time'>) {
  const date = visitDate(visit.day, visit.departureDate)
  return `${date || `第 ${visit.day} 天（出发日待定）`} ${visit.time}`
}

export function visitLabel(visit: Pick<BookingVisit, 'placeName' | 'departureDate' | 'day' | 'time'>) {
  return `${visit.placeName} · ${visitTimeLabel(visit)}`
}

export function BookingDifference({ visit, change }: { visit: BookingVisit; change: BookingChange }) {
  const current = change.current
  return <div className="booking-difference">
    <p><strong>原预约</strong>　{visitLabel(visit)}</p>
    <p><strong>新安排</strong>　{current ? visitLabel(current) : change.kind === 'candidate' ? '已移入候选，参观时间待定' : '活动已从行程移除'}
      {change.kind === 'replaced' && '（已换场馆）'}{change.kind === 'unlocated' && '（地点待确认）'}</p>
  </div>
}

type PreviewProps = {
  current: ConversationSummary; days: TripDay[]; departureDate?: string | null; candidates: Candidate[]
  onRestore: (item: BookingDraftChange) => void; canRestore: boolean
}

export function BookingDraftPreview({ current, days, departureDate, candidates, onRestore, canRestore }: PreviewProps) {
  const { id, revision } = current
  const body = JSON.stringify({ expected_revision: revision, candidates: candidates.map(item => item.id),
    visits: Object.fromEntries(days.flatMap(day => day.activities.map(activity => [activity.id, {
      placeId: activity.place?.id ?? null, placeName: activity.place?.name || activity.title || '待定位地点',
      day: day.day, time: activity.time, departureDate: departureDate ?? null,
    }]))) })
  const [preview, setPreview] = useState<{ body: string; rows: BookingDraftChange[]; error?: string } | null>(null)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    previewBookingChanges(id, body, controller.signal).then(rows => {
      if (!controller.signal.aborted) setPreview({ body, rows })
    }).catch(error => {
      if (!controller.signal.aborted) setPreview({ body, rows: [], error: error instanceof Error ? error.message : '未能读取预约差异。' })
    })
    return () => controller.abort()
  }, [id, body, retry])
  if (preview?.body !== body) return <p className="muted-note" role="status">正在核对草稿中的预约…</p>
  if (preview.error) return <p role="alert">{preview.error} <button type="button" className="text-button" onClick={() => setRetry(n => n + 1)}>重试预约预览</button></p>
  if (!preview.rows.length) return null
  return <section className="booking-preview" aria-label="草稿中的预约差异">
    <h3>应用草稿后有 {preview.rows.length} 张票待协调</h3>
    {preview.rows.map(item => <section key={item.id} aria-label={item.name}>
      <strong>{item.name} · {item.booked ? '已订票' : '待订票'}</strong><BookingDifference visit={item.visit} change={item.change} />
      {item.change.kind === 'removed' && <button type="button" className="text-button" disabled={!canRestore} onClick={() => onRestore(item)}>补回原活动</button>}
    </section>)}
  </section>
}
