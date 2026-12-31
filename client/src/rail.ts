import type { TripDay, TripMeta } from './types'
import { activityMinutes, connectionDetails } from './tripDetails'

export type IntercityMode = 'train' | 'flight' | 'bus'
export type TrainLeg = {
  number: string; fromStation: string; toStation: string; depart: string; arrive: string
  seat: string; remaining: string; fareFen?: number
} & ({ mode?: undefined; source?: never; checkedAt?: never }
  | { mode: 'flight' | 'bus'; source: string; checkedAt: string })
export type RailPlan = {
  origin: string; queriedAt: Partial<Record<'outbound' | 'inbound', string>>; bufferMinutes: number; outbound: TrainLeg[]; inbound: TrainLeg[]
}
export type ScheduleReference = {
  source: string; fromStation: string; toStation: string; depart: string
  arrive?: string; number?: string; price?: string
}
type Direction = {
  status: string; keep_id?: string; options: { option_id: string; legs: TrainLeg[] }[]
  references?: ScheduleReference[]
}
export type TrainOptions = { revision: number; queriedAt: string; outbound: Direction; inbound: Direction }
export type TrainSearch = {
  mode: IntercityMode
  origin: string; departure_date: string; via: string; buffer_minutes: number; outbound_after: string; inbound_after: string
}
export type TrainEdit = { outbound_id?: string; inbound_id?: string } | { remove: true }

// All timetable strings represent Beijing wall time. Do arithmetic without the machine's timezone or DST.
const minute = (stamp: string) => Date.parse(stamp.replace(' ', 'T') + ':00Z') / 60_000
const stamp = (value: number) => new Date(value * 60_000).toISOString().substring(0, 16).replace('T', ' ')
export function railDate(start: string, day: number) {
  const value = minute(start + ' 00:00') + (day - 1) * 1440
  return Number.isFinite(value) && value <= minute('9999-12-31 00:00') ? stamp(value).slice(0, 10) : ''
}
export const duration = (legs: TrainLeg[]) => minute(legs.at(-1)!.arrive) - minute(legs[0].depart)
export const gap = (legs: TrainLeg[]) => minute(legs[1].depart) - minute(legs[0].arrive)

export function validRail(plan: RailPlan) {
  const validStamp = (s: string) => typeof s === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(s)
    && Number.isFinite(minute(s)) && stamp(minute(s)) === s
  const validLeg = (leg: TrainLeg) => leg && [leg.number, leg.fromStation, leg.toStation, leg.seat, leg.remaining]
    .every(field => typeof field === 'string' && field.trim()) && validStamp(leg.depart) && validStamp(leg.arrive)
    && leg.arrive > leg.depart && (leg.fareFen == null || Number.isSafeInteger(leg.fareFen) && leg.fareFen > 0)
    && (leg.mode === undefined ? leg.source === undefined && leg.checkedAt === undefined
      : (leg.mode === 'flight' || leg.mode === 'bus') && typeof leg.source === 'string' && leg.source.trim()
        && typeof leg.checkedAt === 'string' && Number.isFinite(Date.parse(leg.checkedAt))
        && /(?:Z|[+-]\d\d:\d\d)$/.test(leg.checkedAt) && /^(有|[1-9]\d{0,4})$/.test(leg.remaining))
  return typeof plan.origin === 'string' && plan.origin.trim() !== ''
    && Number.isInteger(plan.bufferMinutes) && plan.bufferMinutes >= 0 && plan.bufferMinutes <= 240
    && [plan.outbound, plan.inbound].every(legs => Array.isArray(legs) && legs.length <= 2 && legs.every(validLeg)
      && (legs.length < 2 || legs.every(leg => !leg.mode)))
    && (['outbound', 'inbound'] as const).every(key => !plan[key].length || Number.isFinite(Date.parse(plan.queriedAt?.[key] ?? '')))
    && plan.outbound.length + plan.inbound.length > 0
}

export function railBounds(plan: RailPlan) {
  const first = plan.outbound.at(-1), last = plan.inbound[0]
  return {
    earliest: first && stamp(minute(first.arrive) + plan.bufferMinutes),
    latest: last && stamp(minute(last.depart) - plan.bufferMinutes),
  }
}

export function trainDatesMatch(plan: RailPlan, start: string | null | undefined, count: number) {
  return !!start && (!plan.outbound.length || plan.outbound[0].depart.slice(0, 10) === start)
    && (!plan.inbound.length || plan.inbound[0].depart.slice(0, 10) === railDate(start, count))
}

export function trainConflict(days: TripDay[], trip: TripMeta) {
  const plan = trip.rail, start = trip.departureDate
  if (!plan) return
  if (!start || !trainDatesMatch(plan, start, days.length)) {
    return { message: '出发日期或行程天数已改变，请重新查询或移除往返交通。' }
  }
  const { earliest, latest } = railBounds(plan)
  if (earliest && latest && earliest >= latest) return { message: '去返程之间没有可安排活动的时间，请更换班次或核对预留时间。' }
  const stay = trip.lodging, mode = trip.transportMode ?? 'walking'
  for (const day of days) for (const item of day.activities) {
    const visit = railDate(start, day.day) + ' ' + item.time
    if (earliest && visit < earliest) return { activityId: item.id, message: '去程抵达后还需预留时间，请把' + item.title + '调整到 ' + earliest + ' 或之后。' }
    if (earliest && stay && day.day > 1 && item === day.activities[0]) {
      const departure = connectionDetails(stay.place, item.place, stay.routes?.[day.day]?.departure, mode).duration
      if (departure && minute(visit) - departure < minute(earliest)) {
        return { activityId: item.id, message: `去程抵达后最早 ${earliest} 可从住宿出发，前往${item.title}还需 ${departure} 分钟，请推迟活动或更换班次。` }
      }
    }
    const finish = minute(visit) + activityMinutes(item)
    if (latest && finish > minute(latest)) {
      return { activityId: item.id, message: '为赶上返程，请在 ' + latest + ' 前结束' + item.title + '，或更换班次。' }
    }
    if (latest && stay && day.day < days.length && item === day.activities.at(-1)) {
      const back = connectionDetails(item.place, stay.place, stay.routes?.[day.day]?.return, mode).duration
      if (back && finish + back > minute(latest)) {
        return { activityId: item.id, message: `从${item.title}返回住宿需 ${back} 分钟，为赶上返程最晚 ${latest} 要抵达住处，请提前结束活动或更换班次。` }
      }
    }
  }
}
