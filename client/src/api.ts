import { getBackendConnection } from './desktop'
import type { TrainOptions, TrainSearch, TrainEdit } from './rail'
import { invoke, isTauri } from '@tauri-apps/api/core'
import type { BookingAction, BookingDraftChange, BookingReminder, BookingReminderList, GuideResult, HomeBookingList, LodgingEdit, PhotoPlace, Place, PlacePhoto, PreferenceChoice } from './types'
import type { ActivityDeletePreview, ActivityMove, CandidatePlaceSelection, CandidateSlots, Conversation, ConversationSummary, DayRoutePreview, PlaceCategory, PlaceSearchResult, PlaceSelection, RecoveryOption, TravelPreferences, TravelPreferencesResponse, TripExportFormat, TripExportSnapshot, TripRoute, TripRouteOptions, WorkspaceData } from './types'

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly activityId?: string) { super(message) }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const connection = await getBackendConnection()
  const response = await fetch(`${connection.baseUrl}/api${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.token}`, ...init.headers },
    signal: init.signal ?? AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const detail = body?.detail
    throw new ApiError(detail?.message || (typeof detail === 'string' ? detail : `本地服务请求失败（${response.status}）`),
      response.status, typeof detail?.code === 'string' ? detail.code : undefined,
      typeof detail?.activity_id === 'string' ? detail.activity_id : undefined)
  }
  return response.json() as Promise<T>
}

export const listConversations = () => request<ConversationSummary[]>('/conversations')
// Older system WebViews lack AbortSignal.any. Keep both cancellation and the deadline.
async function postWithTimeout<T>(path: string, body: string, signal: AbortSignal, timeout = 15_000) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (signal.aborted) cancel()
  signal.addEventListener('abort', cancel)
  const timer = setTimeout(() => controller.abort(new DOMException('请求超时。', 'TimeoutError')), timeout)
  try {
    return await request<T>(path, { method: 'POST', body, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}
export const queryPlacePhotos = (place: PhotoPlace, signal: AbortSignal) =>
  postWithTimeout<PlacePhoto[]>('/place-photos/query', JSON.stringify(place), signal)
export const previewPlacePhoto = (place: PhotoPlace, digest: string, signal: AbortSignal) =>
  postWithTimeout<string>('/place-photos/preview', JSON.stringify({ ...place, digest }), signal)
export type OnlinePhoto = Omit<PlacePhoto, 'checked_on'> & { retrieved_on: string }
export function searchPlacePhoto(city: string, place: Place, signal: AbortSignal) {
  const { provider, id: place_id, name, latitude, longitude, coordinateSystem } = place
  return postWithTimeout<{ photo: PlacePhoto | OnlinePhoto; src: string } | null>('/place-photos/search',
    JSON.stringify({ city, provider, place_id, name, latitude, longitude, coordinateSystem }), signal)
}
export const queryBookingGuides = (body: string, signal: AbortSignal) =>
  postWithTimeout<{ results: GuideResult[] }>('/booking-guides/query', body, signal)
export const readBookingReminders = (id: string, signal?: AbortSignal) => request<BookingReminderList>(
  `/conversations/${encodeURIComponent(id)}/trip/bookings`, { signal: signal && AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
export const readHomeBookings = (signal: AbortSignal) => request<HomeBookingList>('/conversations/booking-reminders',
  { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
export const previewBookingChanges = (id: string, body: string, signal: AbortSignal) => request<BookingDraftChange[]>(
  `/conversations/${encodeURIComponent(id)}/trip/bookings/preview`, { method: 'POST', body, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
export const markBooking = (id: string, ticketId: string, action: BookingAction, revision: number) =>
  request<{ conversation: Conversation; items: BookingReminder[] }>(`/conversations/${encodeURIComponent(id)}/trip/bookings/${encodeURIComponent(ticketId)}/${action}`,
    { method: 'POST', body: JSON.stringify({ expected_revision: revision }) })
export const listRecoveryOptions = () => request<RecoveryOption[]>('/conversations/recovery')
export const recoverConversation = (id: string, token: string) => request<Conversation>(`/conversations/${encodeURIComponent(id)}/recover`, { method: 'POST', body: JSON.stringify({ token }) })
export const readConversation = (id: string, signal?: AbortSignal) => request<Conversation>(`/conversations/${encodeURIComponent(id)}`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : undefined })
export const sendAgentMessage = (id: string, content: string, messageId: string, { off, revision, includeAccessibility }: PreferenceChoice) =>
  request<Conversation>(`/conversations/${encodeURIComponent(id)}/messages`, {
    method: 'POST', body: JSON.stringify({
      message_id: messageId, content, preference_mode: off ? 'off' : undefined, preference_revision: off ? undefined : revision,
      include_accessibility: !off && revision && includeAccessibility ? true : undefined,
    }),
  })
export const cancelAgent = (id: string) => request<Conversation>(`/conversations/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
export const applyTripDraft = (current: ConversationSummary) => request<Conversation>(`/conversations/${encodeURIComponent(current.id)}/trip/apply`, { method: 'POST', signal: AbortSignal.timeout(45_000), body: JSON.stringify({ expected_revision: current.revision }) })
export const setTripTransport = (current: ConversationSummary, mode: TripRoute['mode']) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/transport', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, mode }) })
export const setTripLegTransport = (current: ConversationSummary, activityId: string, mode: TripRoute['mode'] | null) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/routes/transport', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, activity_id: activityId, mode }) })
export const compareTripRoutes = (current: ConversationSummary, activityId: string, signal: AbortSignal) => request<TripRouteOptions>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/routes/options', { method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), body: JSON.stringify({ expected_revision: current.revision, activity_id: activityId }) })
export const compareDayRoute = (current: ConversationSummary, day: number, activityIds: string[], requestId: string, signal: AbortSignal) => request<DayRoutePreview>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/routes/day-preview?request_id=' + encodeURIComponent(requestId), { method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]), body: JSON.stringify({ expected_revision: current.revision, day, activity_ids: activityIds }) })
export const cancelDayPreview = (current: ConversationSummary, requestId: string) => request(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/routes/day-cancel?request_id=' + encodeURIComponent(requestId), { method: 'POST', body: JSON.stringify({ expected_revision: current.revision }) })
export const selectDayRoute = (current: ConversationSummary, optionId: string) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/routes/day-select', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, option_id: optionId }) })
export const selectTripRoute = (current: ConversationSummary, optionId: string) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/routes/select', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, option_id: optionId }) })
export const exportTrip = (current: ConversationSummary, signal: AbortSignal, format: TripExportFormat = 'markdown') => request<TripExportSnapshot>(`/conversations/${encodeURIComponent(current.id)}/trip/export`, { method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), body: JSON.stringify({ expected_revision: current.revision, format }) })
export const restorePreviousTrip = (current: ConversationSummary) => request<Conversation>(`/conversations/${encodeURIComponent(current.id)}/trip/restore`, { method: 'POST', body: JSON.stringify({ expected_revision: current.revision }) })
export const resolveTripPlace = (current: ConversationSummary, activityId: string, query: string) => request<Conversation>(`/conversations/${encodeURIComponent(current.id)}/resolve-place`, { method: 'POST', signal: AbortSignal.timeout(75_000), body: JSON.stringify({ expected_revision: current.revision, activity_id: activityId, query }) })
export const searchTripPlaces = (current: ConversationSummary, query: string, category: PlaceCategory | null, signal: AbortSignal, restoreBookingId?: string) => request<{ results: PlaceSearchResult[]; revision: number }>(
  `/conversations/${encodeURIComponent(current.id)}/trip/places/search`, { method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(75_000)]), body: JSON.stringify({ expected_revision: current.revision, query, category, restore_booking_id: restoreBookingId }) })
export const setTripLodging = (current: ConversationSummary, edit: LodgingEdit) => request<Conversation>(
  `/conversations/${encodeURIComponent(current.id)}/trip/lodging`, { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, ...edit }) })
export const searchTrains = (current: ConversationSummary, query: TrainSearch, signal: AbortSignal) => postWithTimeout<TrainOptions>(
  `/conversations/${encodeURIComponent(current.id)}/trip/trains/search`, JSON.stringify({ expected_revision: current.revision, ...query }), signal, 25_000)
export const selectTrains = (current: ConversationSummary, edit: TrainEdit) => request<Conversation>(
  `/conversations/${encodeURIComponent(current.id)}/trip/trains/select`, { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, ...edit }) })
export const selectTripPlace = (current: ConversationSummary, selection: PlaceSelection) => request<Conversation>(
  `/conversations/${encodeURIComponent(current.id)}/trip/places/select`, { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, ...selection }) })
export const moveTripActivity = (current: ConversationSummary, move: ActivityMove) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/activities/move', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, ...move }) })
export const previewTripActivityDeletion = (current: ConversationSummary, activityId: string, signal: AbortSignal) => request<ActivityDeletePreview>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/activities/delete-preview', { method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), body: JSON.stringify({ expected_revision: current.revision, activity_id: activityId }) })
export const deleteTripActivity = (current: ConversationSummary, activityId: string) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/activities/delete', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, activity_id: activityId }) })
export const parkTripActivity = (current: ConversationSummary, activityId: string) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/candidates/park', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, activity_id: activityId }) })
export const addTripCandidate = (current: ConversationSummary, selection: CandidatePlaceSelection) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/candidates/from-place', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, ...selection }) })
export const deleteTripCandidate = (current: ConversationSummary, candidateId: string) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/candidates/delete', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision, candidate_id: candidateId }) })
export const findCandidateSlots = (current: ConversationSummary, candidateId: string, day: number, durationMinutes: number, signal: AbortSignal) => request<CandidateSlots>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/candidates/slots', { method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(75_000)]), body: JSON.stringify({ expected_revision: current.revision, candidate_id: candidateId, day, duration_minutes: durationMinutes }) })
export const insertTripCandidate = (current: ConversationSummary, optionId: string, time: string) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/candidates/insert', { method: 'POST', signal: AbortSignal.timeout(75_000), body: JSON.stringify({ expected_revision: current.revision, option_id: optionId, time }) })
export const discardTripDraft = (current: ConversationSummary) => request<Conversation>(
  '/conversations/' + encodeURIComponent(current.id) + '/trip/discard', { method: 'POST', body: JSON.stringify({ expected_revision: current.revision }) })
export const getTravelPreferences = (signal: AbortSignal) => request<TravelPreferencesResponse>('/travel-preferences', { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
export const saveTravelPreferences = (preferences: TravelPreferences, revision: string, repair: boolean, signal: AbortSignal) =>
  request<TravelPreferencesResponse>('/travel-preferences', {
    method: 'PUT', body: JSON.stringify({ preferences, expected_revision: revision, repair }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
export type ModelSettings = { baseUrl: string; model: string; hasKey: boolean; storageAvailable: boolean; syncError?: string; toolsConfigured?: boolean }
export const getModelSettings = () => isTauri() ? invoke<ModelSettings>('get_model_settings') : request<ModelSettings>('/model/settings')
export async function saveModelSettings(settings: { baseUrl: string; model: string; apiKey: string }): Promise<ModelSettings> {
  if (isTauri()) return invoke<ModelSettings>('save_model_settings', settings)
  await request('/model/configure', { method: 'POST', body: JSON.stringify({ base_url: settings.baseUrl, model: settings.model, api_key: settings.apiKey || null }) })
  return getModelSettings()
}
export async function deleteModelKey(): Promise<ModelSettings> {
  if (isTauri()) return invoke<ModelSettings>('delete_model_key')
  const current = await getModelSettings()
  await request('/model/configure', { method: 'POST', body: JSON.stringify({ base_url: current.baseUrl, model: current.model, api_key: '' }) })
  return getModelSettings()
}
export const checkModel = () => request<{ connected: boolean }>('/model/check', { method: 'POST', signal: AbortSignal.timeout(75_000) })
export type ToolSettings = { baseUrl: string; mode: 'shared' | 'direct' | 'mcp'; error?: string }
export const getToolSettings = (signal?: AbortSignal) => request<ToolSettings>('/tools/settings', { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : undefined })
export const saveToolSettings = (baseUrl: string, signal?: AbortSignal) => request<ToolSettings>('/tools/configure', { method: 'POST', body: JSON.stringify({ base_url: baseUrl }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : undefined })
export type ToolProviderStatus = {
  id: string; label: string; kind: 'mcp' | 'api' | 'public_search'; configured: boolean
  connection: 'unchecked' | 'connected' | 'error'; toolCount: number; message: string
  lastCall: { status: 'ok' | 'empty' | 'quota' | 'auth' | 'error'; message: string } | null
}
export const getToolStatus = (signal?: AbortSignal) => request<{ providers: ToolProviderStatus[] }>('/tools/status', { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : undefined })
export const checkTools = (signal?: AbortSignal) => request<{ connected: boolean; toolCount: number; providers?: ToolProviderStatus[] }>('/tools/check', { method: 'POST', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000) })
export const createConversation = (title: string, data: WorkspaceData) => request<Conversation>('/conversations', { method: 'POST', body: JSON.stringify({ title, data }) })
export const saveConversation = (current: ConversationSummary, data: WorkspaceData) => request<Conversation>(`/conversations/${encodeURIComponent(current.id)}`, {
  method: 'PUT', body: JSON.stringify({ title: current.title, data: { ...data, draftBookingGuides: undefined }, expected_revision: current.revision }),
})
