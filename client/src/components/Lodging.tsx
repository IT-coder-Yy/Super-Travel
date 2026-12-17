import { useState } from 'react'
import { BedDouble, Check } from 'lucide-react'
import type { ConversationSummary, LodgingEdit, PlaceSearchResult, TripDay, TripMeta } from '../types'
import { activityMinutes, connectionDetails, formatCost, formatTime, minutes } from '../tripDetails'
import { visitDate } from './BookingDifference'
import { PlaceSearch } from './PlacePicker'
import { ActivityCostInput } from './ActivityCostInput'
import { LegDetails } from './TripLeg'

export function stayDates(trip: TripMeta, nights: number) {
  const start = trip.departureDate
  return `${start || '第 1 天'}入住 · ${visitDate(nights + 1, start) || '第 ' + (nights + 1) + ' 天'}离店 · ${nights} 晚`
}

export function LodgingLeg({ trip, day, direction }: { trip: TripMeta; day: TripDay; direction: 'departure' | 'return' }) {
  const stay = trip.lodging
  if (!stay) return null
  const leaving = direction === 'departure'
  const stop = day.activities.at(leaving ? 0 : -1)
  const place = stay.place
  const same = place.id === stop?.place?.id
  const leg = connectionDetails(leaving ? place : stop?.place, leaving ? stop?.place : place, stay.routes?.[day.day]?.[direction], trip.transportMode ?? 'walking')
  const time = stop && leg.duration != null ? minutes(stop.time) + (leaving ? -leg.duration : activityMinutes(stop) + leg.duration) : null
  const label = leaving ? '从住宿出发' : '抵达住处'
  return <div className="lodging-leg">
    <strong><BedDouble size={16} />{time != null && time >= 0 && time <= 1440 && !same && `约 ${formatTime(time)} `}{stop ? label : '住宿'} · {place.name}</strong>
    <span>{place.address || '地址待确认'}</span>
    {stop && (same ? <span>同一地点，无需接驳</span> : <div className="trip-leg">
      <span>{leaving ? '前往' + stop.title : '从' + stop.title + '返回'} · {leg.text}</span>
      <LegDetails leg={leg} />
    </div>)}
  </div>
}

type Props = {
  trip: TripMeta; nights: number; conversation: ConversationSummary; blocked: boolean
  onSave: (edit: LodgingEdit) => Promise<void>
  onConflict: (error: unknown) => void
  onCancel: () => void
}

export function LodgingEditor({ trip, nights, conversation, blocked, onSave, onConflict, onCancel }: Props) {
  const current = trip.lodging
  const [choice, setChoice] = useState<PlaceSearchResult>()
  const [pricePlaceId, setPricePlaceId] = useState(current?.place.id)
  const [price, setPrice] = useState(current?.nightlyCost?.amountFen ?? null)
  const [invalid, setInvalid] = useState<string>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const place = choice ?? (pricePlaceId === current?.place.id ? current?.place : undefined)
  const disabled = saving || blocked
  function select(result?: PlaceSearchResult) {
    setError('')
    setChoice(result)
    // Searching again invalidates the selection token, but the rate still belongs to this hotel.
    if (!result || (result.place_id && result.place_id === pricePlaceId)) return
    setPricePlaceId(result.place_id)
    setPrice(result.is_current ? current?.nightlyCost?.amountFen ?? null : null)
    setInvalid(undefined)
  }
  async function save(edit: LodgingEdit) {
    if (disabled) return
    setSaving(true); setError('')
    try { await onSave(edit) }
    catch (reason) {
      onConflict(reason)
      setError(reason instanceof Error ? reason.message : '住宿没有保存，请重试。')
    } finally { setSaving(false) }
  }

  return <div className="place-picker">
    <p className="place-picker-context">{trip.destination} · {stayDates(trip, nights)}</p>
    <PlaceSearch lodging conversation={conversation} disabled={disabled} onChange={select} onConflict={onConflict} />
    <form onSubmit={event => { event.preventDefault(); if (place && invalid === undefined) void save({ selection_id: choice?.selection_id, nightly_cost_fen: price }) }}>
      <fieldset className="place-picker-fields" disabled={disabled}>
        {place && <>
          <div className="lodging-leg">
            <strong><BedDouble size={16} />{choice ? '已选择' : '当前住宿'} · {place.name}</strong>
            <span>{place.address || '地址待确认'} · {place.provider === 'baidu' ? '百度地图' : '高德地图'}</span>
          </div>
          <ActivityCostInput key={choice?.selection_id ?? 'current'} id="lodging-cost" nightly
            amountFen={price ?? undefined} invalid={invalid} onInvalid={setInvalid} onSave={value => { setPrice(value); setInvalid(undefined) }} />
          <p className="place-search-status">{nights} 晚房费合计 {invalid !== undefined || price == null ? '待确认' : formatCost(price * nights) + '（用户填写）'}</p>
        </>}
        <p className="muted-note">全程住同一处。应用修改时核对往返住宿的路线。这里只安排住宿，不会下单或退订。</p>
        {error && !blocked && <p className="inline-error" role="alert">{error}</p>}
        <div className="dialog-actions lodging-actions">
          {!blocked && <button type="button" className="text-button" onClick={onCancel}>返回编辑</button>}
          {place && !choice && <button type="button" className="text-button danger-text" onClick={() => void save({ remove: true })}>从草稿移除住宿</button>}
          <button type="submit" className="primary-button" disabled={!place || invalid !== undefined || !choice && price === (current?.nightlyCost?.amountFen ?? null)}><Check size={17} />{saving ? '正在保存…' : '保存住宿到草稿'}</button>
        </div>
      </fieldset>
    </form>
  </div>
}
