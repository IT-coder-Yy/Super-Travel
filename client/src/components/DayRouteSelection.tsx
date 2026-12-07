import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError, cancelDayPreview, compareDayRoute } from '../api'
import { transportModes } from '../tripDetails'
import type { ConversationSummary, DayRoutePreview, TransitSegment, TripDay, WorkspaceData } from '../types'
import { Dialog } from './Dialog'

function unavailableReason({ activities }: TripDay) {
  if (activities.length < 3 || activities.length > 8) return '当天需要有 3～8 个活动。'
  if (activities.some(item => item.incomingTransportOverride)) return '当天有单独指定交通方式的路段，跳过这一天。'
  if (activities.some(item => item.incomingRoute?.selection === 'user')) return '当天有手选公交方案，跳过这一天。'
  if (activities.some(item => !item.place || item.place.name !== item.title)) return '请先定位当天的全部活动。'
  const provider = activities[0]!.place!.provider
  if (activities.some(item => item.place!.provider !== provider)) return '当天活动需要来自同一地图供应商。'
  const system = provider === 'baidu' ? 'bd09ll' : 'gcj02'
  for (const { place, title } of activities) {
    const point = place?.sourceLocation
    if (!point || point.coordinateSystem !== system || !Number.isFinite(point.latitude) || Math.abs(point.latitude) > 85 ||
        !Number.isFinite(point.longitude) || Math.abs(point.longitude) > 180) {
      return `「${title}」缺少有效的地图原始坐标，请先重新定位。`
    }
  }
  return ''
}

function sameTransitSegments(actual: TransitSegment[] = [], expected: TransitSegment[] = []) {
  const fields = ['mode', 'lineName', 'departureStop', 'arrivalStop'] as const
  return actual.length === expected.length && actual.every((segment, i) =>
    fields.every(field => (segment[field] ?? null) === (expected[i]![field] ?? null)))
}

export type MatchesDayRoute = (data: WorkspaceData, source: 'draft' | 'days') => boolean

type Props = { day: TripDay; conversation: ConversationSummary; recovery: ReactNode; saving: boolean; onConflict: (error: unknown) => boolean
  onSave: (option: string, matchesRoute: MatchesDayRoute) => Promise<void>; onClose: () => void }

export function DayRouteSelection({ day, conversation, recovery, saving, onSave, onConflict, onClose }: Props) {
  const panel = useRef<HTMLDivElement>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState<DayRoutePreview | null>(null)
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController | null>(null)
  const requestId = useRef<string | null>(null)
  const result = useRef<HTMLElement>(null)
  const locks = day.activities.map((item, i) =>
    i === 0 ? '当天首项' : i === day.activities.length - 1 ? '当天末项' : item.fixedStart ? '预约固定' : '')
  const hasPair = locks.some((lock, i) => i > 0 && !lock && !locks[i - 1])
  const reason = unavailableReason(day) || (!hasPair ? '没有相邻的两项可换序活动。' : '')
  const canSwap = day.activities.some((item, i) => i > 0 && selected.includes(item.id) && selected.includes(day.activities[i - 1]!.id))
  useEffect(() => { panel.current?.querySelector<HTMLElement>('input:enabled, button')?.focus() }, [])
  useEffect(() => () => releasePreview(), [])
  useEffect(() => { if (preview || notice) result.current?.focus() }, [preview, notice])

  function releasePreview() {
    request.current?.abort()
    request.current = null
    if (requestId.current) void cancelDayPreview(conversation, requestId.current).catch(() => {})
    requestId.current = null
  }

  function reset(message = '') {
    releasePreview()
    setLoading(false)
    setPreview(null)
    setNotice(message)
  }

  async function compare() {
    if (!canSwap || reason || recovery || saving || request.current) return
    releasePreview()
    const controller = new AbortController()
    const id = crypto.randomUUID()
    requestId.current = id
    request.current = controller
    setPreview(null)
    setNotice('')
    setLoading(true)
    try {
      const next = await compareDayRoute(conversation, day.day, selected, id, controller.signal)
      if (controller.signal.aborted) return
      if (next.revision !== conversation.revision) throw new ApiError('会话已被更新。', 409, 'revision_conflict')
      if (!next.option_id) requestId.current = null
      setPreview(next)
    } catch (error) {
      if (!controller.signal.aborted && !onConflict(error)) {
        setNotice(error instanceof Error && error.name === 'TimeoutError' ? '比较超时，请重新比较。' : error instanceof Error ? error.message : '比较未完成，请重试。')
      }
    } finally {
      if (!controller.signal.aborted) { request.current = null; setLoading(false) }
    }
  }

  async function save() {
    const itinerary = preview?.candidate
    if (saving || recovery || !itinerary || preview.status !== 'improved' || !preview.option_id) return
    setNotice('')
    try {
      await onSave(preview.option_id, (data, source) => {
        const visits = data[source]?.find(item => item.day === day.day)?.activities
        return visits?.length === itinerary.stops.length && itinerary.stops.every((stop, i) => {
          const visit = visits[i], route = visit?.incomingRoute, expected = stop.incoming
          // Applying a draft can refresh a verified leg. A draft save must return the original evidence.
          const timestampMatches = route?.queriedAt === expected?.queriedAt ||
            (source === 'days' && Number.isFinite(Date.parse(route?.queriedAt ?? '')))
          return visit?.id === stop.id && visit.time === stop.start && route?.fromPlaceId === expected?.fromPlaceId
            && route?.toPlaceId === expected?.toPlaceId && route?.status === expected?.status && route?.mode === expected?.mode
            && route?.provider === expected?.provider && timestampMatches
            && route?.durationMinutes === expected?.durationMinutes && route?.distanceMeters === expected?.distanceMeters
            && sameTransitSegments(route?.transit?.segments, expected?.transit?.segments)
        })
      })
    } catch (error) {
      if (onConflict(error)) return
      if (error instanceof ApiError && error.code === 'day_preview_expired') reset(error.message)
      else setNotice(error instanceof Error ? error.message : '草稿保存失败，请重试。')
    }
  }

  return <Dialog title="选择可调整活动" onClose={onClose} busy={saving} wide className="dialog--route-comparison">
    <div ref={panel} className="edit-content activity-action route-comparison">
      <div className="route-comparison-scroll">
        {recovery}
        <p className="route-comparison-leg">第 {day.day} 天</p>
        <p className="muted-note">勾选即允许本次换序和调整开始时间。未勾选项固定，停留时长保留。</p>
        <p className="muted-note" role="status" id="day-route-status">{loading ? '正在核查接驳路线，可以取消比较。' : reason || (canSwap ? `已勾选 ${selected.length} 项，相邻勾选的活动可换序。` : '至少勾选相邻两项才能换序。')}</p>
        <fieldset className="activity-action-fields route-options" aria-describedby="day-route-status" disabled={!!recovery || saving}>
          <legend>允许调整的活动</legend>
          {day.activities.map((item, i) => <div className="route-option" key={item.id}>
            <label className="route-option-choice">
              <input type="checkbox" checked={selected.includes(item.id)} disabled={!!reason || !!locks[i]}
                onChange={event => {
                  const checked = event.target.checked
                  reset()
                  setSelected(ids => checked ? [...ids, item.id] : ids.filter(id => id !== item.id))
                }} />
              <span><strong>{item.time} {item.title}</strong><span>{item.duration}{locks[i] && ` · ${locks[i]}`}</span></span>
            </label>
          </div>)}
        </fieldset>
        {(preview || notice) && <section ref={result} tabIndex={-1} aria-label="比较结果" className="route-options">
          <h3 className="route-comparison-leg">{notice || preview?.message}</h3>
          {preview && <p className="muted-note">本次新增路线核查 {preview.checks} 次。</p>}
          {preview?.option_id && <p className="muted-note">请在 5 分钟内保存到草稿，再点击「应用修改」更新正式行程。</p>}
          {(['original', 'candidate'] as const).map(key => {
            const itinerary = preview?.[key]
            return itinerary && <section key={key} className="route-options">
              <h4>{key === 'original' ? '原安排' : '候选安排'} · 总接驳 {itinerary.minutes} 分钟</h4>
              <ol>{itinerary.stops.map(stop => {
                const index = day.activities.findIndex(item => item.id === stop.id)
                const route = stop.incoming
                return <li key={stop.id} className="route-option">
                  <strong>{stop.start && stop.end ? stop.start + '–' + stop.end : '超出当天'} · {day.activities[index]?.title}</strong>
                  <p>{day.activities[index]?.duration} · {locks[index] || (selected.includes(stop.id) ? '本次可调整' : '固定')}</p>
                  {route && <details><summary>{transportModes[route.mode]}接驳 {route.durationMinutes} 分钟</summary>
                    <p>{route.provider === 'baidu' ? '百度地图' : '高德地图'} · 查询于 {new Date(route.queriedAt!).toLocaleString('zh-CN')}{route.mode === 'transit' && ' · 公交为查询时估算'}</p></details>}
                </li>
              })}</ol>
            </section>
          })}
        </section>}
      </div>
      {!recovery && <div className="dialog-actions"><button type="button" className="text-button" disabled={saving} onClick={onClose}>返回编辑</button>
        {loading ? <button type="button" className="secondary-button" onClick={() => reset('已取消本次比较。')}>取消比较</button>
          : <button type="button" className={preview?.option_id ? 'secondary-button' : 'primary-button'} disabled={!!reason || !canSwap || saving} onClick={() => void compare()}>{preview ? '重新比较' : '比较路线'}</button>}
        {preview?.status === 'improved' && preview.option_id && <button type="button" className="primary-button" disabled={saving} onClick={() => void save()}>{saving ? '正在保存…' : '保存到草稿'}</button>}
      </div>}
    </div>
  </Dialog>
}
