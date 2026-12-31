import { useEffect, useRef, useState } from 'react'
import { BusFront, Check, LoaderCircle, Plane, Search, TrainFront } from 'lucide-react'
import { ApiError, searchTrains } from '../api'
import { duration, gap, railBounds, railDate, trainConflict, trainDatesMatch, type IntercityMode, type ScheduleReference, type TrainEdit, type TrainLeg, type TrainOptions } from '../rail'
import { formatCost } from '../tripDetails'
import type { ConversationSummary, TripDay, TripMeta } from '../types'
import { CopySource } from './CopySource'
import './RailEditor.css'

const source = 'https://kyfw.12306.cn/otn/leftTicket/init'
const labels = { outbound: '去程', inbound: '返程' }
const modes = {
  train: { name: '列车', Icon: TrainFront },
  flight: { name: '航班', Icon: Plane },
  bus: { name: '大巴', Icon: BusFront },
}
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
const intercityReasons: Record<string, string> = {
  not_configured: '尚未配置此项查询。请在设置中连接已配置对应数据源的自部署工具服务。',
  unavailable: '暂时连不上班次服务，请检查工具服务和数据源后重试。',
  unknown_station: '请填写不同的出发和到达城市，使用城市全名，不含车站或机场名。',
  quota: '工具服务的查询次数已用尽或请求过快，请稍后再试。',
  empty: '这次没有查到直达班次，可改查其他日期或交通方式。',
  sold_out: '本次查询的班次已售罄，请尝试其他日期或交通方式。',
  filtered: '所选时段没有匹配的班次，请调早出发时间。',
  past: '查询日期或班次已过，请修改日期。',
  unverified: '暂时无法核实班次或余票，请向承运方确认。',
}
const trainNames = (legs: TrainLeg[]) => legs.map(s => (s.mode ? modes[s.mode].name + ' ' : '') + s.number).join(' → ')
const elapsed = (value: number) => (value >= 60 ? Math.floor(value / 60) + ' 小时 ' : '') + (value % 60) + ' 分钟'
const queried = (value: string) => new Date(Date.parse(value) + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
const fare = (leg: TrainLeg) => leg.fareFen ? '参考 ' + formatCost(leg.fareFen) : '票价待确认'

function ScheduleNotes({ rows }: { rows: ScheduleReference[] }) {
  return <div className="rail-references">
    <p>仅供参考 · {rows[0].arrive ? '余票未核实' : '运行日期、到达时间和余票未核实'}，不能加入行程。</p>
    {rows.map((row, index) => <div key={index}>
      <strong>{row.number && row.number + ' · '}{row.fromStation} → {row.toStation}</strong>
      <div>{row.depart}{row.arrive ? ' → ' + row.arrive : ' 发车'} · {row.source}</div>
      {row.price && <div>来源报价 {row.price}，单位待核实，不计入总费用</div>}
    </div>)}
  </div>
}

export function RailSummary({ trip, count, direction }: { trip: TripMeta; count: number; direction: keyof typeof labels }) {
  const plan = trip.rail
  if (!plan) return null
  const legs = plan[direction]
  if (!legs.length) return null
  if (!trainDatesMatch(plan, trip.departureDate, count)) return <p className="rail-summary">行程日期已变，请重新核对往返交通。</p>
  const { earliest, latest } = railBounds(plan)
  const first = legs[0]
  const { Icon, name } = modes[first.mode ?? 'train']
  return <div className="rail-summary" aria-label={labels[direction] + name}>
    <strong><Icon size={15} />{labels[direction]} · {trainNames(legs)}</strong>
    {legs.map(leg => <p key={leg.number}>{leg.fromStation} {leg.depart.slice(5)} → {leg.toStation} {leg.arrive.slice(5)}<br />{leg.seat} · {fare(leg)}</p>)}
    <p>{direction === 'outbound' ? '最早开始活动 ' + earliest : '最晚结束活动 ' + latest}</p>
    <p>{first.source ?? '12306'} · {queried(plan.queriedAt[direction]!)} 查询 · 未代购</p>
  </div>
}

type Props = {
  trip: TripMeta; days: TripDay[]; conversation: ConversationSummary; blocked: boolean
  onSave: (edit: TrainEdit) => Promise<void>; onConflict: (reason: unknown) => boolean; onCancel: () => void
}

export function RailEditor({ trip, days, conversation, blocked, onSave, onConflict, onCancel }: Props) {
  const [mode, setMode] = useState<IntercityMode>(trip.rail?.outbound[0]?.mode ?? trip.rail?.inbound[0]?.mode ?? 'train')
  const isTrain = mode === 'train'
  const messages = isTrain ? reasons : intercityReasons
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
  useEffect(() => {
    if (!error && !result) return
    feedback.current?.focus({ preventScroll: true })
    feedback.current?.scrollIntoView({ block: 'start' })
  }, [error, result])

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
        mode, origin: origin.trim(), via: isTrain ? via.trim() : '', departure_date: date, buffer_minutes: Number(buffer),
        outbound_after: outboundAfter || '00:00', inbound_after: inboundAfter || '00:00',
      }, request.signal)
      if (response.revision !== conversation.revision) throw new ApiError('会话已发生变化，请重新读取。', 409, 'revision_conflict')
      if (!request.signal.aborted) {
        setResult(response)
        setChosen({ outbound: response.outbound.keep_id ?? '', inbound: response.inbound.keep_id ?? '' })
      }
    } catch (reason) {
      if (!request.signal.aborted && !onConflict(reason)) {
        setError(reason instanceof Error && reason.name === 'TimeoutError' ? '查询超时，请稍后重试。' : reason instanceof Error ? reason.message : '未能核实班次。')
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
        setError(reason instanceof Error ? reason.message : '未能保存班次，请重试。')
      }
    } finally { setBusy(undefined) }
  }

  return <div className="activity-action route-comparison rail-editor">
    <div className="route-comparison-scroll">
      <p className="route-comparison-leg">往返 {trip.destination} · {days.length} 天 · 北京时间</p>
      {trip.rail && <details><summary>已选班次 · {[...trip.rail.outbound, ...trip.rail.inbound].map(s => s.number).join(' / ')}</summary>
        <RailSummary trip={trip} count={days.length} direction="outbound" /><RailSummary trip={trip} count={days.length} direction="inbound" />
        <button type="button" className="text-button danger-text" disabled={disabled} onClick={() => void save({ remove: true })}>从草稿移除往返交通</button>
      </details>}
      <form onSubmit={event => { event.preventDefault(); void search() }}>
        <fieldset disabled={disabled} className="activity-action-fields rail-fields" onChange={reset}>
          <div className="rail-modes" role="radiogroup" aria-label="往返交通方式">
            {(['train', 'flight', 'bus'] as const).map(kind => {
              const { Icon, name } = modes[kind]
              return <label key={kind} className={mode === kind ? 'selected' : ''}>
                <input type="radio" name="intercity-mode" value={kind} checked={mode === kind} onChange={() => setMode(kind)} />
                <Icon size={16} aria-hidden="true" />{name}
              </label>
            })}
          </div>
          <label className="field-label">{isTrain ? '出发城市或车站' : '出发城市'}<input required autoFocus maxLength={isTrain ? 60 : 30} placeholder="例如 南京" value={origin} onChange={e => setOrigin(e.target.value)} /></label>
          <label className="field-label">去返各预留（分钟）<input required type="number" min="0" max="240" value={buffer} onChange={e => setBuffer(e.target.value)} /></label>
          <label className="field-label">去程日期<input type="date" max="9999-12-31" required value={date} readOnly={!!trip.departureDate} onChange={e => setDate(e.target.value)} /></label>
          <label className="field-label">返程日期（行程最后一天）<input type="date" value={railDate(date, days.length)} readOnly /></label>
          <details><summary>{isTrain ? '发车时段和中转站' : '出发时段'}</summary>
            <div className="rail-fields">
              <label className="field-label">去程最早出发<input type="time" value={outboundAfter} onChange={e => setOutboundAfter(e.target.value)} /></label>
              <label className="field-label">返程最早出发<input type="time" value={inboundAfter} onChange={e => setInboundAfter(e.target.value)} /></label>
              {isTrain && <>
                <label className="field-label">中转城市或车站<input placeholder="留空查直达" value={via} maxLength={60} onChange={e => setVia(e.target.value)} /></label>
                <p className="muted-note">指定中转地时，两段分开查询，仅组合当天同站换乘，间隔 30 分钟至 4 小时。</p>
              </>}
            </div>
          </details>
        </fieldset>
        <p className="muted-note">{trip.departureDate ? '改期请返回编辑修改出发日期。' : '选择的日期会随班次保存到草稿。'}
          {mode === 'flight' ? '请为接驳、值机、安检和取行李预留足够时间。' : '请留出进出站和市内接驳时间。'}</p>
        <p className="muted-note">{isTrain ? '向铁路 12306 查询成人票。' : '向自部署工具服务发送交通方式、起止城市和日期，去返各查一次，可能消耗服务额度。仅查国内直达。'}
          余票核验后 5 分钟内可选，仅规划，不代购。</p>
        <div className="rail-search"><button className="secondary-button" type="submit" disabled={disabled || !date || !origin.trim()}>
          {busy === 'search' ? <LoaderCircle size={16} className="spin" /> : <Search size={16} />}{busy === 'search' ? '正在查询…' : !isTrain ? '查询往返' + modes[mode].name : via.trim() ? '查询同站中转' : '查询往返直达'}</button>
          {isTrain && <><a tabIndex={0} href={source} target="_blank" rel="noopener noreferrer">12306 官网</a><CopySource url={source} /></>}
        </div>
      </form>
      <p tabIndex={-1} ref={feedback} role={error ? 'alert' : 'status'} className={error ? 'inline-error' : 'muted-note'}>
        {error || (result && '查询于 ' + queried(result.queriedAt) + '。可先保存一个方向，再换交通方式查另一个方向。' + (trip.rail ? '出发地或日期不匹配的旧班次不会保留。' : ''))}
      </p>
      {result && (['outbound', 'inbound'] as const).map(direction => {
        const { status, options, keep_id, references } = result[direction]
        const label = labels[direction]
        return <fieldset key={direction} className="activity-action-fields route-options" disabled={disabled}>
          <legend>{label} · {direction === 'outbound' ? date : railDate(date, days.length)}</legend>
          {keep_id && trip.rail && <label className="rail-skip">
            <input type="radio" name={direction} checked={chosen[direction] === keep_id} onChange={() => setChosen(prev => ({ ...prev, [direction]: keep_id }))} />
            保留原{label} {trainNames(trip.rail[direction])}（{queried(trip.rail.queriedAt[direction]!)} 查询）
          </label>}
          {references?.length ? <ScheduleNotes rows={references} /> : !options.length && <p role="status">{messages[status] ?? messages.unverified}</p>}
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
                  {leg.mode && <span>{leg.source} · {queried(leg.checkedAt)} 核验余票</span>}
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
        <Check size={16} />{busy === 'save' ? '正在保存…' : '保存班次到草稿'}</button>
    </div>}
  </div>
}
