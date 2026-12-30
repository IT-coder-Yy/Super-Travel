import { useEffect, useRef, useState } from 'react'
import { Check, LoaderCircle, Search, TrainFront } from 'lucide-react'
import { ApiError, searchTrains } from '../api'
import { duration, gap, railBounds, railDate, trainConflict, trainDatesMatch, type RailPlan, type TrainEdit, type TrainLeg, type TrainOptions } from '../rail'
import { formatCost } from '../tripDetails'
import type { ConversationSummary, TripDay, TripMeta } from '../types'
import { CopySource } from './CopySource'
import './RailEditor.css'

const source = 'https://kyfw.12306.cn/otn/leftTicket/init'
const labels = { outbound: '去程', inbound: '返程' }
const reasons: Record<string, string> = {
  unavailable: '暂时连不上 12306，请稍后重试。',
  unknown_station: '无法匹配不同的出发、到达或中转站，请核对城市或车站名。',
  outside_window: '日期不在 12306 当前可查询范围内，请临近出发时再查。',
  empty: '本次没有查到车次，可换日期或尝试中转。',
  past: '当天车次已发车，请修改日期。',
  filtered: '这个时段没有可选车次，请提前最早发车时间。',
  no_connection: '未找到同站、同日且间隔 30 分钟至 4 小时的换乘组合。',
  sold_out: '本次查询的车次暂无余票，可改查其他日期或中转。',
  unverified: '暂时无法核实余票或开售状态，请向 12306 确认。',
}
const trainNames = (legs: TrainLeg[]) => legs.map(s => s.number).join(' → ')
const elapsed = (value: number) => (value >= 60 ? Math.floor(value / 60) + ' 小时 ' : '') + (value % 60) + ' 分钟'
const queried = (value: string) => value.slice(0, 16).replace('T', ' ')
const fare = (leg: TrainLeg) => leg.fareFen ? '参考 ' + formatCost(leg.fareFen) : '票价待确认'

export function RailSummary({ trip, count, direction }: { trip: TripMeta; count: number; direction: keyof typeof labels }) {
  const plan = trip.rail
  if (!plan) return null
  const legs = plan[direction]
  if (!legs.length) return null
  if (!trainDatesMatch(plan, trip.departureDate, count)) return <p className="rail-summary">行程日期已变，请重新核对往返车次。</p>
  const { earliest, latest } = railBounds(plan)
  return <div className="rail-summary" aria-label={labels[direction] + '列车'}>
    <strong><TrainFront size={15} />{labels[direction]} · {trainNames(legs)}</strong>
    {legs.map(leg => <p key={leg.number}>{leg.fromStation} {leg.depart.slice(5)} → {leg.toStation} {leg.arrive.slice(5)}<br />{leg.seat} · {fare(leg)}</p>)}
    <p>{direction === 'outbound' ? '最早开始活动 ' + earliest : '最晚结束活动 ' + latest}</p>
    <p>12306 · {queried(plan.queriedAt[direction]!)} 查询 · 未代购</p>
  </div>
}

type Props = {
  trip: TripMeta; days: TripDay[]; conversation: ConversationSummary; blocked: boolean
  onSave: (edit: TrainEdit) => Promise<void>; onConflict: (reason: unknown) => boolean; onCancel: () => void
}

export function RailEditor({ trip, days, conversation, blocked, onSave, onConflict, onCancel }: Props) {
  const [origin, setOrigin] = useState(trip.rail?.origin ?? '')
  const [via, setVia] = useState('')
  const [date, setDate] = useState(trip.departureDate ?? '')
  const [buffer, setBuffer] = useState(String(trip.rail?.bufferMinutes ?? 60))
  const [outboundAfter, setOutboundAfter] = useState('')
  const [inboundAfter, setInboundAfter] = useState('')
  const [result, setResult] = useState<TrainOptions>()
  const [chosen, setChosen] = useState({ outbound: '', inbound: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'search' | 'save'>()
  const controller = useRef<AbortController | null>(null)
  const feedback = useRef<HTMLParagraphElement>(null)
  const disabled = blocked || !!busy
  useEffect(() => () => controller.current?.abort(), [])
  useEffect(() => { if (error || result) feedback.current?.focus() }, [error, result])

  function reset() {
    setResult(undefined); setChosen({ outbound: '', inbound: '' }); setError('')
  }
  async function search() {
    if (disabled || controller.current || !date || !origin.trim()) return
    reset()
    const request = new AbortController()
    controller.current = request
    setBusy('search')
    try {
      const response = await searchTrains(conversation, {
        origin: origin.trim(), via: via.trim(), departure_date: date, buffer_minutes: Number(buffer),
        outbound_after: outboundAfter || '00:00', inbound_after: inboundAfter || '00:00',
      }, request.signal)
      if (response.revision !== conversation.revision) throw new ApiError('会话已发生变化，请重新读取。', 409, 'revision_conflict')
      if (!request.signal.aborted) {
        setResult(response)
        setChosen({ outbound: response.outbound.keep_id ?? '', inbound: response.inbound.keep_id ?? '' })
      }
    } catch (reason) {
      if (!request.signal.aborted && !onConflict(reason)) {
        setError(reason instanceof Error && reason.name === 'TimeoutError' ? '查询超时，请稍后重试。' : reason instanceof Error ? reason.message : '未能核实车次。')
      }
    } finally {
      controller.current = null; setBusy(undefined)
    }
  }
  async function save(edit: TrainEdit) {
    if (disabled) return
    setBusy('save'); setError('')
    try { await onSave(edit) }
    catch (reason) {
      if (!onConflict(reason)) {
        if (reason instanceof ApiError && reason.code === 'rail_expired') reset()
        setError(reason instanceof Error ? reason.message : '未能保存车次，请重试。')
      }
    } finally { setBusy(undefined) }
  }

  return <div className="activity-action route-comparison rail-editor">
    <div className="route-comparison-scroll">
      <p className="route-comparison-leg">往返 {trip.destination} · {days.length} 天 · 北京时间</p>
      {trip.rail && <details><summary>已选车次 · {[...trip.rail.outbound, ...trip.rail.inbound].map(s => s.number).join(' / ')}</summary>
        <RailSummary trip={trip} count={days.length} direction="outbound" /><RailSummary trip={trip} count={days.length} direction="inbound" />
        <button type="button" className="text-button danger-text" disabled={disabled} onClick={() => void save({ remove: true })}>从草稿移除往返车次</button>
      </details>}
      <form onSubmit={event => { event.preventDefault(); void search() }}>
        <fieldset disabled={disabled} className="activity-action-fields rail-fields" onChange={reset}>
          <label className="field-label">出发城市或车站<input required autoFocus maxLength={60} placeholder="例如 南京" value={origin} onChange={e => setOrigin(e.target.value)} /></label>
          <label className="field-label">进出站及接驳各预留（分钟）<input required type="number" min="0" max="240" value={buffer} onChange={e => setBuffer(e.target.value)} /></label>
          <label className="field-label">去程日期<input type="date" max="9999-12-31" required value={date} readOnly={!!trip.departureDate} onChange={e => setDate(e.target.value)} /></label>
          <label className="field-label">返程日期（行程最后一天）<input type="date" value={railDate(date, days.length)} readOnly /></label>
          <details><summary>发车时段和中转站</summary>
            <div className="rail-fields">
              <label className="field-label">去程最早发车<input type="time" value={outboundAfter} onChange={e => setOutboundAfter(e.target.value)} /></label>
              <label className="field-label">返程最早发车<input type="time" value={inboundAfter} onChange={e => setInboundAfter(e.target.value)} /></label>
              <label className="field-label">中转城市或车站<input placeholder="留空查直达" value={via} maxLength={60} onChange={e => setVia(e.target.value)} /></label>
              <p className="muted-note">指定中转地时，两段分开查询，仅组合当天同站换乘，间隔 30 分钟至 4 小时。</p>
            </div>
          </details>
        </fieldset>
        <p className="muted-note">{trip.departureDate ? '要改期请返回编辑修改出发日期。' : '先选日期，保存车次时一并写入草稿。'}预留时间由你设置，请考虑市内交通和进出站。</p>
        <p className="muted-note">向铁路 12306 查询站点、日期对应的成人票。每个方向最多展示 3 个方案，优先匹配已有活动。余票和价格随时变化，5 分钟内可选。仅规划，不代购。</p>
        <div className="rail-search"><button className="secondary-button" type="submit" disabled={disabled || !date || !origin.trim()}>
          {busy === 'search' ? <LoaderCircle size={16} className="spin" /> : <Search size={16} />}{busy === 'search' ? '正在查询…' : via.trim() ? '查询同站中转' : '查询往返直达'}</button>
          <a href={source} target="_blank" rel="noopener noreferrer">12306 官网</a><CopySource url={source} />
        </div>
      </form>
      <p tabIndex={-1} ref={feedback} role={error ? 'alert' : 'status'} className={error ? 'inline-error' : 'muted-note'}>
        {error || (result && '查询于 ' + queried(result.queriedAt) + '。去程和返程可分别选择。' + (trip.rail ? '出发地或日期不匹配的旧车次不会保留。' : ''))}
      </p>
      {result && (['outbound', 'inbound'] as const).map(direction => {
        const { status, options, keep_id } = result[direction]
        const label = labels[direction]
        return <fieldset key={direction} className="activity-action-fields route-options" disabled={disabled}>
          <legend>{label} · {direction === 'outbound' ? date : railDate(date, days.length)}</legend>
          {keep_id && trip.rail && <label className="rail-skip">
            <input type="radio" name={direction} checked={chosen[direction] === keep_id} onChange={() => setChosen(prev => ({ ...prev, [direction]: keep_id }))} />
            保留原{label} {trainNames(trip.rail[direction])}（{queried(trip.rail.queriedAt[direction]!)} 查询）
          </label>}
          {!options.length && <p role="status">{reasons[status] ?? reasons.unverified}</p>}
          {options.map(({ option_id, legs }) => {
            const marked = chosen[direction] === option_id
            const rail = { origin, queriedAt: { [direction]: result.queriedAt }, bufferMinutes: Number(buffer), outbound: [], inbound: [], [direction]: legs }
            const issue = trainConflict(days, { ...trip, departureDate: date, rail })
            return <label className={'route-option rail-choice' + (marked ? ' route-option--selected' : '')} key={option_id}>
              <input type="radio" name={direction} checked={marked} onChange={() => setChosen(prev => ({ ...prev, [direction]: option_id }))} />
              <span><strong>{trainNames(legs)} · {elapsed(duration(legs))}</strong>
                {legs.map((leg, i) => <span key={leg.number}>
                  {i > 0 && <span>同站换乘 {gap(legs)} 分钟</span>}
                  {leg.fromStation} {leg.depart.slice(5)} → {leg.toStation} {leg.arrive.slice(5)}
                  <span>{leg.seat} · {leg.remaining === '有' ? '有票' : '余 ' + leg.remaining + ' 张'} · {fare(leg)}</span>
                </span>)}
                {issue && <span className="route-option-warning">{issue.message}</span>}
              </span>
            </label>
          })}
          {(options.length > 0 || keep_id) && <label className="rail-skip"><input type="radio" name={direction} checked={!chosen[direction]} onChange={() => setChosen(prev => ({ ...prev, [direction]: '' }))} /> 暂不安排{label}</label>}
        </fieldset>
      })}
    </div>
    {!blocked && <div className="dialog-actions">
      <button className="text-button" type="button" disabled={busy === 'save'} onClick={onCancel}>返回编辑</button>
      <button className="primary-button" type="button" disabled={disabled || !(chosen.outbound || chosen.inbound)}
        onClick={() => void save({ outbound_id: chosen.outbound || undefined, inbound_id: chosen.inbound || undefined })}>
        <Check size={16} />{busy === 'save' ? '正在保存…' : '保存车次到草稿'}</button>
    </div>}
  </div>
}
