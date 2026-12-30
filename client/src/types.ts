import { validRail, type RailPlan } from './rail'

export type Place = { id: string; name: string; address: string; latitude: number; longitude: number; coordinateSystem: 'wgs84'; provider: 'baidu' | 'amap'; sourceLocation?: { latitude: number; longitude: number; coordinateSystem: 'bd09ll' | 'gcj02' } | null }
export type PhotoPlace = { city: string; provider: Place['provider']; place_id: string; name: string }
export type PlacePhoto = { digest: string; caption: string; author: string; license: string; license_url: string; source_url: string; checked_on: string }
export type PlaceCategory = '景点' | '餐饮' | '购物' | '住宿'
export type PlaceSearchResult = { selection_id: string; place_id?: string; is_current?: boolean; name: string; address: string; provider: Place['provider'] }
export type PlaceSelection = { selection_id: string; day: number; activity_id: string | null; inherit_preparations?: boolean; restore_booking_id?: string; time: string; duration_minutes: number; description: string }
export type ActivityMove = { activity_id: string; target_day: number; target_index: number; time: string }
export type ActivityDeletePreview = { revision: number; activity_id: string; title: string; day: number; has_note: boolean; is_favorite: boolean; has_map_point: boolean; affected_routes: number }
export type Lodging = { place: Place; nightlyCost?: Activity['cost']; routes?: Record<string, { departure?: TripRoute; return?: TripRoute }> | null }
export type LodgingEdit = { selection_id?: string; nightly_cost_fen: number | null } | { remove: true }
export type TripMeta = { destination: string; summary: string; generatedAt: string; transportMode?: 'walking' | 'driving' | 'transit' | null; departureDate?: string | null; lodging?: Lodging | null; rail?: RailPlan | null }
export type BookingRule = { enabled: boolean; amount: number; unit: 'days' | 'hours'; time?: string | null }
export type Preparation = { id: string; name: string; completed: boolean; day?: number; activityId?: string; replacedPlace?: string; reminder?: BookingRule }
export type BookingVisit = { placeId: string; placeName: string; day: number; time: string; departureDate?: string | null }
export type BookingEdit = { id: string; activityId: string; name: string; reminder: BookingRule; visit?: BookingVisit; readDueMinute?: string; completedAt?: string; endedAt?: string }
export type BookingChange = { kind: 'rescheduled' | 'candidate' | 'removed' | 'replaced' | 'unlocated'; current: (Omit<BookingVisit, 'placeId'> & { placeId: string | null }) | null }
export type BookingDraftChange = { id: string; name: string; visit: BookingVisit; booked: boolean; change: BookingChange }
export type BookingAction = 'read' | 'complete' | 'reopen' | 'adopt' | 'rebook' | 'end'
export type BookingReminder = { id: string; activityId: string; name: string; placeName: string; visit: BookingVisit; booked: boolean; change: BookingChange | null; state: 'due' | 'read' | 'upcoming' | 'needs_date' | 'needs_visit' | 'off' | 'completed' | 'ended'; dueTime: string | null }
export type BookingReminderList = { revision: number; items: BookingReminder[] }
export type HomeBooking = Pick<BookingReminder, 'id' | 'name' | 'state' | 'dueTime'> & {
  conversationId: string; title: string; revision: number; departureDate: string | null; conflict: boolean
} & ({ kind?: 'booking'; visit: BookingVisit } | { kind: 'preparation'; scope: string })
export type HomeBookingList = { groups: Record<'attention' | 'today' | 'upcoming' | 'undated', HomeBooking[]>; unavailable: number }
export type TransitSegment = { mode: 'walking' | 'bus' | 'subway' | 'other'; lineName?: string | null; departureStop?: string | null; arrivalStop?: string | null }
export type TransitDetails = { segments: TransitSegment[]; transferCount?: number | null; fare?: { amountFen: number; currency: 'CNY' } | null }
export type TaxiEstimate = { amountFen: number; currency: 'CNY'; kind: 'estimate'; label?: string | null; note?: string | null }
export type TripRoute = { fromPlaceId: string; toPlaceId: string; mode: 'walking' | 'driving' | 'transit'; status: 'verified' | 'unknown'; durationMinutes?: number | null; distanceMeters?: number | null; provider?: 'baidu' | 'amap' | null; queriedAt?: string | null; reason?: string | null; transit?: TransitDetails | null; taxiEstimates?: TaxiEstimate[] | null; selection?: 'user' | null }
export type TripRouteOptions = { revision: number; options: { option_id: string; route: TripRoute }[]; reason?: string }
type DayRouteItinerary = { minutes: number; stops: { id: string; start: string | null; end: string | null; incoming: TripRoute | null }[] }
export type DayRoutePreview = { revision: number; status: 'improved' | 'equal' | 'slower' | 'conflict' | 'same_order' | 'unknown' | 'budget'; message: string; checks: number; original?: DayRouteItinerary; candidate?: DayRouteItinerary; saved_minutes?: number; option_id?: string }
export type IncomingTransportOverride = { day: number; fromActivityId: string; mode: TripRoute['mode'] }
export type Activity = { id: string; title: string; time: string; duration: string; description: string; x: number; y: number; place?: Place; incomingRoute?: TripRoute | null; incomingTransportOverride?: IncomingTransportOverride | null; fixedStart?: boolean; cost?: { amountFen: number; currency: 'CNY'; source: 'user' } | null }
export type Candidate = Omit<Activity, 'time' | 'x' | 'y' | 'incomingRoute' | 'incomingTransportOverride' | 'place'> & { place: Place; destination: string }
export type CandidatePlaceSelection = Pick<PlaceSelection, 'selection_id' | 'duration_minutes' | 'description'>
export type CandidateSlot = { option_id: string; earliest_start: string; latest_start: string; position: number; warnings: string[] }
export type CandidateSlots = { revision: number; options: CandidateSlot[]; reason?: string }
export type TripDay = { day: number; title: string; subtitle: string; activities: Activity[] }
export type GuideVisit = { name: string; place_id?: string; visit_date?: string; branch?: string; ticket?: string }
export type GuideSource = { query: GuideVisit; id?: string; version?: number; source_title?: string; source_url?: string; checked_on?: string }
export type GuideResult = GuideSource & {
  status: string; requirement: string; scope?: string; channel?: string; release?: string; admission?: string
  special?: string; refund?: string; release_days?: number; release_time?: string; admit_from?: string; admit_until?: string
  missing?: string[]; options?: Record<string, string[]>
}
export type GuideReceipt = { city: string; items: GuideSource[] }
export type Message = { id: string; role: 'user' | 'assistant'; content: string; bookingGuides?: GuideReceipt }
export type AgentState = { preference_summary?: string; persisted?: boolean; run_id?: string | null; status: 'idle' | 'running' | 'replanning' | 'completed' | 'failed' | 'cancelled' | 'needs_input' | 'interrupted'; plan?: string[]; results?: { step: string; content: string }[]; content?: string; error?: string | null; tool_calls?: number; guide_calls?: number; guide_lookups?: number; external_calls?: number }
export type WorkspaceData = { schema: 1; days: TripDay[]; selectedDay: number; messages: Message[]; favorites: string[]; draft: TripDay[] | null; candidates?: Candidate[]; draftCandidates?: Candidate[] | null; trip?: TripMeta; draftTrip?: TripMeta | null; bookingActions?: BookingEdit[]; draftBookingActions?: BookingEdit[];
  bookingGuides?: Record<string, GuideSource>; draftBookingGuides?: Record<string, GuideSource>
  preparations?: Preparation[]; draftPreparations?: Preparation[]
  previousTrip?: { days: TripDay[]; trip: TripMeta; candidates?: Candidate[]; removedFavorites?: string[]; preparations?: Preparation[] } | null; agent?: AgentState; agentPending?: boolean }
export type ConversationSummary = { id: string; title: string; revision: number; updated_at: string }
export type Conversation = ConversationSummary & { data: WorkspaceData }
export const preferenceOptions = {
  budgetTier: ['经济', '标准', '舒适', '高端'],
  interests: ['自然风光', '历史文化', '美食', '亲子', '拍照', '购物', '博物馆'],
  travelStyles: ['深度游', '打卡游', '慢旅行', '小众路线', '网红路线'],
  lodgingPreference: ['地铁附近', '景区附近', '亲子酒店', '民宿', '高星酒店'],
  avoidItems: ['早起', '排队', '爬山', '夜生活', '长距离步行'],
  accessibilityNeeds: ['无障碍通道', '轮椅友好', '少走楼梯', '视听辅助', '婴儿车友好'],
} as const
export type TravelPreferences = {
  schema: 1
  enabled: boolean
  budgetAmountFen: number | null
  budgetTier: typeof preferenceOptions.budgetTier[number] | null
  pace: 'relaxed' | 'balanced' | 'packed' | null
  dietaryNotes: string
  companionMode: 'solo' | 'couple' | 'family' | 'friends' | 'seniors' | 'business' | null
  homeCity: string
  interests: typeof preferenceOptions.interests[number][]
  travelStyles: typeof preferenceOptions.travelStyles[number][]
  preferredTransport: TripRoute['mode'] | null
  lodgingPreference: typeof preferenceOptions.lodgingPreference[number] | null
  avoidItems: typeof preferenceOptions.avoidItems[number][]
  accessibilityNeeds: typeof preferenceOptions.accessibilityNeeds[number][]
}
export type PreferenceChoice = { off?: boolean; revision?: string; stale?: boolean; includeAccessibility?: boolean }
export type TravelPreferencesResponse = { preferences: TravelPreferences; revision: string | null; error?: string; repairable?: boolean }
export type TripExportFormat = 'markdown' | 'pdf'
export type TripExportSnapshot = { revision: number; filename: string; markdown: string; pdfBase64?: string; previewText?: string }
export type RecoveryOption = { id: string; title: string; message: string; backup_updated_at: string | null; token: string | null }

export function createWorkspace(): WorkspaceData {
  return { schema: 1, selectedDay: 1, favorites: [], messages: [], draft: null, candidates: [], draftCandidates: null, days: [] }
}

export function createExample(): WorkspaceData {
  return { schema: 1, selectedDay: 1, favorites: [], messages: [], draft: null, candidates: [], draftCandidates: null, days: [
    { day: 1, title: '把今天，交给西湖。', subtitle: '沿着湖岸，慢慢发现杭州', activities: [
      { id: 'bridge', title: '断桥残雪', time: '09:30', duration: '约 1.5 小时', description: '从这里开始，沿着白堤漫步，感受西湖的诗意。', x: 1010, y: 235 },
      { id: 'lunch', title: '湖滨午餐', time: '12:00', duration: '约 1.5 小时', description: '在湖滨寻一处小馆，尝尝杭帮菜，感受烟火气。', x: 1080, y: 430 },
      { id: 'lotus', title: '曲院风荷', time: '15:00', duration: '约 2 小时', description: '漫步荷塘，欣赏古典园林的雅致，把时间留给自己。', x: 725, y: 200 },
    ] },
    { day: 2, title: '去山里，听一阵风。', subtitle: '茶香与山林之间的闲适一天', activities: [
      { id: 'lingyin', title: '灵隐寺', time: '09:00', duration: '约 2 小时', description: '沿着山间小径，感受古寺与树林的安静。', x: 470, y: 330 },
      { id: 'tea', title: '龙井问茶', time: '12:30', duration: '约 2 小时', description: '在茶园边坐一坐，让一杯茶慢下来。', x: 560, y: 630 },
      { id: 'garden', title: '杭州植物园', time: '15:30', duration: '约 1.5 小时', description: '寻找树荫，走一段不赶时间的路。', x: 635, y: 380 },
    ] },
    { day: 3, title: '慢一点，再告别。', subtitle: '最后一天，把美好带回家', activities: [
      { id: 'pagoda', title: '雷峰塔', time: '09:30', duration: '约 1.5 小时', description: '从湖的另一面，再看一次山水相依。', x: 860, y: 700 },
      { id: 'fish', title: '花港观鱼', time: '12:00', duration: '约 1 小时', description: '在水边停留，和这段旅程轻轻道别。', x: 720, y: 590 },
      { id: 'station', title: '杭州站返程', time: '15:30', duration: '时间待确认', description: '为返程留出余量，实际车次请查询后确认。', x: 1270, y: 300 },
    ] },
  ] }
}

export const hasTripDraft = (data: WorkspaceData) => data.draft != null || data.draftCandidates != null
export const currentCandidates = (data: WorkspaceData): Candidate[] => hasTripDraft(data) ? data.draftCandidates ?? data.candidates ?? [] : data.candidates ?? []
export const beginTripDraft = (data: WorkspaceData): WorkspaceData => ({ ...data, draft: data.draft ?? structuredClone(data.days), draftTrip: data.draftTrip ?? data.trip ?? null, draftCandidates: data.draftCandidates ?? structuredClone(data.candidates ?? []) })

function validPlace(value: unknown): value is Place {
  if (!value || typeof value !== 'object') return false
  const place = value as Partial<Place>
  return typeof place.id === 'string' && typeof place.name === 'string' && typeof place.address === 'string' &&
    Number.isFinite(place.latitude) && Math.abs(place.latitude!) <= 90 && Number.isFinite(place.longitude) && Math.abs(place.longitude!) <= 180 &&
    place.coordinateSystem === 'wgs84' && ['baidu', 'amap'].includes(place.provider ?? '')
}

export function validDepartureDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const timestamp = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
}

function validTrip(value: unknown): value is TripMeta {
  if (!value || typeof value !== 'object') return false
  const trip = value as Partial<TripMeta>
  const stay = trip.lodging
  return typeof trip.destination === 'string' && typeof trip.summary === 'string' && typeof trip.generatedAt === 'string' &&
    (trip.departureDate == null || validDepartureDate(trip.departureDate)) &&
    (trip.rail == null || validRail(trip.rail)) &&
    (stay == null || validPlace(stay.place) && validCost(stay.nightlyCost) &&
      (stay.routes == null || typeof stay.routes === 'object' && !Array.isArray(stay.routes) &&
        Object.entries(stay.routes).every(([day, legs]) => /^[1-7]$/.test(day) && legs && typeof legs === 'object' && !Array.isArray(legs) &&
          Object.entries(legs).every(([direction, route]) => ['departure', 'return'].includes(direction) && route && validRoute(route)))))
}

export function mergeBookings(saved: BookingEdit[] = [], edits: BookingEdit[] = []): BookingEdit[] {
  const tickets = new Map(saved.map(item => [item.id, item]))
  for (const edit of edits) tickets.set(edit.id, { ...tickets.get(edit.id), ...edit })
  return Array.from(tickets.values())
}

export const bookingTime = /^([01][0-9]|2[0-3]):[0-5][0-9]$/
export const validReminderAmount = (amount: string) => /^[1-9][0-9]*$/.test(amount) && Number.isSafeInteger(Number(amount))
const actionId = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const shortText = (text: unknown) => typeof text === 'string' && text.trim().length > 0 && [...text].length <= 200
function validRule(rule: BookingRule) {
  return rule && typeof rule.enabled === 'boolean' && Number.isSafeInteger(rule.amount) && rule.amount > 0 &&
    ['days', 'hours'].includes(rule.unit) && (rule.time == null || rule.unit === 'days' && typeof rule.time === 'string' && bookingTime.test(rule.time))
}
function validPreparations(value: unknown) {
  return value === undefined || Array.isArray(value) && value.every(item =>
    typeof item?.id === 'string' && actionId.test(item.id) && typeof item.completed === 'boolean' &&
    typeof item.name === 'string' && item.name.trim() && [...item.name].length <= 2000 &&
    (item.day == null || Number.isInteger(item.day) && item.day >= 1 && item.day <= 7) &&
    (item.activityId == null || item.day == null && shortText(item.activityId)) &&
    (item.replacedPlace == null || item.day == null && item.activityId == null && shortText(item.replacedPlace)) &&
    (item.reminder == null || validRule(item.reminder) && (item.activityId || item.replacedPlace || item.reminder.time))
  ) && new Set(value.map(item => item.id)).size === value.length
}
function validSavedBookings(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  const clockTime = (time: unknown) => typeof time === 'string' && bookingTime.test(time)
  return value.every(item => {
    const rule = item?.reminder, visit = item?.visit
    return typeof item?.id === 'string' && actionId.test(item.id) &&
      (item.readDueMinute == null || typeof item.readDueMinute === 'string' && /^-?[0-9]{1,20}$/.test(item.readDueMinute)) &&
      (item.completedAt == null || typeof item.completedAt === 'string' && Number.isFinite(Date.parse(item.completedAt))) &&
      (item.endedAt == null || typeof item.endedAt === 'string' && Number.isFinite(Date.parse(item.endedAt))) &&
      shortText(item.activityId) && shortText(item.name) && validRule(rule) && visit &&
      shortText(visit.placeId) && shortText(visit.placeName) && Number.isInteger(visit.day) && visit.day >= 1 && visit.day <= 7 &&
      clockTime(visit.time) && (visit.departureDate == null || validDepartureDate(visit.departureDate))
  }) && new Set(value.map(item => item.id)).size === value.length
}

function validLegOverride(activity: Activity, previous: Activity | undefined, day: number): boolean {
  const override = activity.incomingTransportOverride
  if (override == null) return true
  return typeof override === 'object' && Object.keys(override).length === 3 && !!previous?.place && !!activity.place &&
    override.day === day && override.fromActivityId === previous.id && ['walking', 'driving', 'transit'].includes(override.mode) &&
    (activity.incomingRoute == null || activity.incomingRoute.mode === override.mode)
}

function validCost(cost: Activity['cost']) {
  return cost == null || Number.isSafeInteger(cost.amountFen) && cost.amountFen >= 0 && cost.amountFen <= 100000000 && cost.currency === 'CNY' && cost.source === 'user'
}

function validDays(value: unknown): value is TripDay[] {
  return Array.isArray(value) && value.length <= 7 && value.every(day => day && Number.isInteger(day.day) && day.day >= 1 && day.day <= 7 &&
    typeof day.title === 'string' && typeof day.subtitle === 'string' && Array.isArray(day.activities) &&
    day.activities.every((activity: Activity, index: number) => activity && typeof activity.id === 'string' && typeof activity.title === 'string' &&
      typeof activity.time === 'string' && typeof activity.duration === 'string' && typeof activity.description === 'string' &&
      (activity.fixedStart === undefined || typeof activity.fixedStart === 'boolean') &&
      Number.isFinite(activity.x) && Number.isFinite(activity.y) && (activity.place === undefined || validPlace(activity.place)) &&
      validCost(activity.cost) &&
      (activity.incomingRoute == null || validRoute(activity.incomingRoute)) && validLegOverride(activity, day.activities[index - 1], day.day)))
}

function validTransit(value: TransitDetails): boolean {
  const text = (item: unknown) => item == null || typeof item === 'string' && item.trim().length > 0 && [...item].length <= 200
  return Array.isArray(value.segments) && value.segments.length <= 64 && value.segments.every(segment => segment &&
    ['walking', 'bus', 'subway', 'other'].includes(segment.mode) && text(segment.lineName) && text(segment.departureStop) && text(segment.arrivalStop)) &&
    (value.transferCount == null || Number.isSafeInteger(value.transferCount) && value.transferCount >= 0 && value.transferCount <= 63) &&
    (value.fare == null || Number.isSafeInteger(value.fare.amountFen) && value.fare.amountFen >= 0 && value.fare.amountFen <= 100000000 && value.fare.currency === 'CNY')
}

function validTaxi(value: TaxiEstimate[]): boolean {
  const text = (item: unknown, limit: number) => item == null || typeof item === 'string' && item.trim().length > 0 && [...item].length <= limit
  return Array.isArray(value) && value.length <= 8 && value.every(item => item && Number.isSafeInteger(item.amountFen) &&
    item.amountFen >= 0 && item.amountFen <= 100000000 && item.currency === 'CNY' && item.kind === 'estimate' && text(item.label, 100) && text(item.note, 500))
}

function validRoute(route: TripRoute): boolean {
  return typeof route.fromPlaceId === 'string' && typeof route.toPlaceId === 'string' &&
    ['walking', 'driving', 'transit'].includes(route.mode) && ['verified', 'unknown'].includes(route.status) &&
    (route.durationMinutes == null || Number.isSafeInteger(route.durationMinutes) && route.durationMinutes >= 0) &&
    (route.distanceMeters == null || Number.isSafeInteger(route.distanceMeters) && route.distanceMeters >= 0) &&
    (route.provider == null || ['baidu', 'amap'].includes(route.provider)) &&
    (route.queriedAt == null || typeof route.queriedAt === 'string') && (route.reason == null || typeof route.reason === 'string') &&
    (route.status !== 'verified' || route.durationMinutes != null) &&
    (route.selection == null || route.selection === 'user' && route.mode === 'transit' && route.status === 'verified') &&
    (route.transit == null || route.mode === 'transit' && route.status === 'verified' && validTransit(route.transit)) &&
    (route.taxiEstimates == null || route.mode !== 'walking' && route.status === 'verified' && validTaxi(route.taxiEstimates))
}

function validCandidates(value: unknown): value is Candidate[] {
  return Array.isArray(value) && value.every(candidate => candidate && typeof candidate.id === 'string' &&
    typeof candidate.title === 'string' && typeof candidate.duration === 'string' && typeof candidate.description === 'string' && typeof candidate.destination === 'string' && validPlace(candidate.place) &&
    (candidate.fixedStart === undefined || typeof candidate.fixedStart === 'boolean') &&
    candidate.time === undefined && candidate.x === undefined && candidate.y === undefined && candidate.incomingRoute === undefined && candidate.incomingTransportOverride === undefined &&
    validCost(candidate.cost))
}

export function isWorkspaceData(value: unknown): value is WorkspaceData {
  if (!value || typeof value !== 'object') return false
  const data = value as Partial<WorkspaceData>
  return data.schema === 1 && validDays(data.days) && typeof data.selectedDay === 'number' &&
    (data.bookingActions === undefined || validSavedBookings(data.bookingActions)) && (data.draftBookingActions === undefined || validSavedBookings(data.draftBookingActions)) &&
    validPreparations(data.preparations) && validPreparations(data.draftPreparations) && validPreparations(data.previousTrip?.preparations) &&
    (data.trip === undefined || validTrip(data.trip)) && (data.draftTrip == null || validTrip(data.draftTrip)) &&
    (data.previousTrip == null || validTrip(data.previousTrip.trip) && validDays(data.previousTrip.days) && (data.previousTrip.candidates === undefined || validCandidates(data.previousTrip.candidates)) && (data.previousTrip.removedFavorites === undefined || Array.isArray(data.previousTrip.removedFavorites) && data.previousTrip.removedFavorites.every(id => typeof id === 'string'))) &&
    (data.agentPending === undefined || typeof data.agentPending === 'boolean') &&
    (data.agent === undefined || !!data.agent && typeof data.agent === 'object' && ['idle', 'running', 'replanning', 'completed', 'failed', 'cancelled', 'needs_input', 'interrupted'].includes(data.agent.status) && (data.agent.plan === undefined || Array.isArray(data.agent.plan) && data.agent.plan.every(item => typeof item === 'string')) && (data.agent.content === undefined || typeof data.agent.content === 'string') && (data.agent.error == null || typeof data.agent.error === 'string') && (data.agent.preference_summary === undefined || typeof data.agent.preference_summary === 'string')) &&
    Array.isArray(data.favorites) && data.favorites.every(item => typeof item === 'string') &&
    Array.isArray(data.messages) && data.messages.every(message => message && typeof message.id === 'string' && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string') &&
    (data.draft === null || validDays(data.draft)) && (data.candidates === undefined || validCandidates(data.candidates)) && (data.draftCandidates == null || validCandidates(data.draftCandidates))
}
