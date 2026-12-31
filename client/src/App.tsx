import { useConversations } from './hooks/useConversations'
import { Dialog } from './components/Dialog'
import { Replay } from './components/Replay'
import { BookingEditor, reminderLabel, type BookingSuggestion } from './components/BookingEditor'
import { BookingGuide, GuideReply } from './components/BookingGuide'
import { BookingReminders } from './components/BookingReminders'
import { HomeBookingReminders, returnToHomeBooking } from './components/HomeBookingReminders'
import { linkedPreparationCount, PreparationButton, PreparationImpact, PreparationList } from './components/PreparationList'
import type { HomeBooking, PreferenceChoice, Preparation } from './types'
import { BookingDraftPreview } from './components/BookingDifference'
import { Photo, PHOTO, PHOTO_TWO } from './components/Photo'
import { PlacePhotos, useTripPhotos } from './components/PlacePhotos'
import { useAppUpdate } from './hooks/useAppUpdate'
import { useActivityDrag } from './hooks/useActivityDrag'
import { useKeyboardViewport } from './hooks/useKeyboardViewport'
import { Activity as ReactActivity, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowRight, ArrowUp, CalendarDays, Check, CirclePlay, ChevronRight, Clock3, Download, FolderOpen, BookmarkPlus, GripVertical, Heart, History, Image as ImageIcon, Layers, Lightbulb, LoaderCircle, LocateFixed, Map, MapPin, MapPinned, MessageCircle, Minus, Navigation, Pencil, Plus, RotateCcw, Save, Send, Settings, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react'
import { ApiError, exportTrip, addTripCandidate, deleteTripCandidate, insertTripCandidate, parkTripActivity, applyTripDraft, cancelAgent, createConversation, deleteTripActivity, listConversations, moveTripActivity, readConversation, resolveTripPlace, restorePreviousTrip, selectDayRoute, selectTrains, selectTripPlace, selectTripRoute, setTripLodging, setTripLegTransport, setTripTransport, sendAgentMessage } from './api'
import { cancelUpdate, chooseDataDirectory, getAppVersion, onBeforeClose } from './desktop'
import { MapCanvas } from './components/MapCanvas'
import { isLocated, RealMap, useMapLocation } from './components/RealMap'
import { TripLeg } from './components/TripLeg'
import { TripExport } from './components/TripExport'
import { LodgingEditor, LodgingLeg, stayDates } from './components/Lodging'
import { RailEditor, RailSummary } from './components/RailEditor'
import { trainConflict } from './rail'
import { visitDate } from './components/BookingDifference'
import { PlacePicker } from './components/PlacePicker'
import { ActivityAction } from './components/ActivityAction'
import { ActivityCostInput } from './components/ActivityCostInput'
import { TripTransport, type TransportLeg } from './components/TripTransport'
import { RouteComparison } from './components/RouteComparison'
import { DayRouteSelection, type MatchesDayRoute } from './components/DayRouteSelection'
import { ConversationReload } from './components/ConversationReload'
import { CandidatePool } from './components/CandidatePool'
import { CandidateAction } from './components/CandidateAction'
import { activityMinutes, clearInvalidRoutes, firstRouteConflict, formatCost, formatTime, minutes, knownCosts, legTransportMode, routeFresh, transportModes, tripOverview } from './tripDetails'
import { ModelSettings } from './components/ModelSettings'
import { MessagePreferences, TravelPreferences, type ProfileState } from './components/TravelPreferences'
import appIcon from './assets/app-icon.svg'
import { beginTripDraft, currentCandidates, hasTripDraft, createWorkspace, isWorkspaceData, mergeBookings, validDepartureDate, type Activity, type ActivityMove, type BookingDraftChange, type BookingEdit, type BookingReminder, type Candidate, type Conversation, type ConversationSummary, type PlaceSelection, type TripDay, type TripExportFormat, type TripRoute, type WorkspaceData } from './types'

type View = 'chat' | 'trip' | 'map'
const isNarrow = () => window.innerWidth <= 760
type Panel = 'history' | 'settings' | 'messagePreferences' | 'photos' | 'favorites' | 'candidates' | 'edit' | 'new' | 'detail' | 'detailMap' | 'export' | 'preparations' | null
type ChatDraft = PreferenceChoice & { input: string; messageId?: string; lastAccessRevision?: string }
const requireReview = (draft: ChatDraft) => ({ ...draft, stale: true, includeAccessibility: false })
type PlacePickerState = { lodging?: boolean; candidate?: boolean; conversation: ConversationSummary; day: number; activity?: Activity; initialTime: string; restore?: BookingDraftChange }
type CandidateActionState = { kind: 'insert' | 'delete'; conversation: ConversationSummary; candidate: Candidate }
type RouteComparisonState = TransportLeg & { conversation: ConversationSummary }
type TransportActionState = { conversation: ConversationSummary; leg?: TransportLeg; rail?: boolean }
type ActivityActionState = { kind: 'move' | 'delete'; conversation: ConversationSummary; activity: Activity; initialTargetIndex?: number; initialTargetDay?: number }
const describeError = (error: unknown) => error instanceof Error ? error.message : '操作没有完成，请重试。'

export default function App() {
  const [panel, setPanel] = useState<Panel>(null)
  const [replay, setReplay] = useState<'waiting' | 'playing' | 'checking' | 'conflict' | 'closing' | null>(null)
  const replayButton = useRef<HTMLButtonElement>(null)
  const replayReturn = useRef<number | 'chat' | null>(null)
  const [profileState, setProfileState] = useState<ProfileState>('clean')
  const [profileClose, setProfileClose] = useState<((discard: boolean) => void) | null>(null)
  const profilePending = profileState !== 'clean'
  function canCloseProfile() {
    if (profileState === 'saving' || profileClose) return false
    if (profileState === 'clean') return true
    return new Promise<boolean>(resolve => setProfileClose(() => resolve))
  }
  async function closeSettings() {
    if (!installing && !recovering && await canCloseProfile()) setPanel(null)
  }
  function finishProfileClose(discard: boolean) {
    profileClose?.(discard)
    setProfileClose(null)
  }
  const [toast, setToast] = useState<{ message: string; error?: boolean } | null>(null)
  function notify(message: string, error = false) { setToast({ message, error }) }
  // undefined 表示启动尚未完成，null 表示用户正在编辑尚未建档的新会话。
  const inputOwner = useRef<string | null | undefined>(undefined)
  const {
    workspace, dataRef, currentRef, queueRef, dirtyRef,
    current, history, setHistory, recoveryOptions, scanning, recovering,
    ready, loading, dirty, saving, dataDir, connectionError,
    change, setDocument, persist, connect, scanRecovery, restoreConversation
  } = useConversations(notify, () => {
    setPanel(null)
    if (tripView) switchMap(false)
    setView(undefined)
    setSelected('')
  }, id => { inputOwner.current = id })
  const closeSaveRef = useRef<() => Promise<void | false>>(async () => undefined)
  const placeFlowRef = useRef(false)
  const placeFocusRef = useRef<string | null>(null)
  const placeSaveRef = useRef<Promise<void> | null>(null)
  const [sending, setSending] = useState(false)
  const [applying, setApplying] = useState(false)
  const [exportSaving, setExportSaving] = useState(false)
  const [locating, setLocating] = useState<string | null>(null)
  const [preparingPlace, setPreparingPlace] = useState(false)
  const [placePicker, setPlacePicker] = useState<PlacePickerState | null>(null)
  const [candidateAction, setCandidateAction] = useState<CandidateActionState | null>(null)
  const [focusedCandidate, setFocusedCandidate] = useState<string | null>(null)
  const [activityAction, setActivityAction] = useState<ActivityActionState | null>(null)
  const [transportAction, setTransportAction] = useState<TransportActionState | null>(null)
  const [routeAction, setRouteAction] = useState<RouteComparisonState | null>(null)
  const [selectingRouteDay, setSelectingRouteDay] = useState(false)
  const [staleRevision, setStaleRevision] = useState<(Pick<ConversationSummary, 'id' | 'revision'> & { message?: string; unsavedChoice?: boolean; matchesRoute?: MatchesDayRoute }) | null>(null)
  const [placeSaving, setPlaceSaving] = useState(false)
  const [editError, setEditError] = useState<{ message: string; activityId?: string }>({ message: '' })
  const placeError = editError.message
  function setPlaceError(message: string, activityId?: string) { setEditError({ message, activityId }) }
  const editErrorRef = useRef<HTMLParagraphElement>(null)
  const [invalidInputs, setInvalidInputs] = useState<Record<string, string>>({})
  const [bookingEditor, setBookingEditor] = useState<{ id: string; activity: Activity; ticket?: BookingEdit; suggestion?: BookingSuggestion; reviewedRevision?: number } | null>(null)
  const [version, setVersion] = useState('0.1.0')
  const [selected, setSelected] = useState('bridge')
  const [zoom, setZoom] = useState(1)
  const [mapReset, setMapReset] = useState(0)
  const position = useMapLocation()
  useKeyboardViewport()
  const [tripView, setTripView] = useState(false)
  const [narrow, setNarrow] = useState(isNarrow)
  const [view, setView] = useState<View>()
  const detailView = useRef<View>('trip')
  const mapReturn = useRef<HTMLButtonElement>(null)
  const focusSelection = useRef<'trip' | 'map' | null>(null)
  useLayoutEffect(() => {
    const resize = () => {
      const small = isNarrow()
      if (small && document.activeElement === chatInput.current) setView('chat')
      setNarrow(small)
    }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const [layers, setLayers] = useState(true)
  const [chatOpen, setChatOpen] = useState(false)
  const [chatDraft, setChatDraft] = useState<ChatDraft>({ input: '' })
  const { input } = chatDraft
  const chatInput = useRef<HTMLInputElement>(null)
  function setInput(input: string) {
    // 回执丢失时原消息可能已经受理，只有原样重试才能复用其授权。
    const changed = chatDraft.messageId && input.trim() !== chatDraft.input.trim()
    setChatDraft(changed ? { ...chatDraft, input, messageId: undefined, includeAccessibility: false } : { ...chatDraft, input })
  }
  const heldInputs = useRef(new globalThis.Map<string | null, { draft: ChatDraft; fields: Record<string, string> }>())
  function syncProfileRevision(revision: string | null) {
    const review = (draft: ChatDraft) => {
      if (draft.includeAccessibility && draft.revision !== revision) return requireReview(draft)
      if (draft.lastAccessRevision && draft.lastAccessRevision !== revision) return { ...draft, lastAccessRevision: undefined }
      return draft
    }
    setChatDraft(review)
    for (const held of heldInputs.current.values()) held.draft = review(held.draft)
  }
  const openingTrip = useRef<AbortController | null>(null)
  const [homeTicket, setHomeTicket] = useState<HomeBooking | null>(null)
  const preparationsFromEditor = useRef(false)
  const [openingHome, setOpeningHome] = useState<{ ticket: HomeBooking; confirm: boolean } | null>(null)
  const [newTitle, setNewTitle] = useState('我的新旅程')
  const [creating, setCreating] = useState(false)
  const {
    update, checking, installing, progress, updatePhase, updateFeedback,
    clearUpdateFeedback, checkUpdate, runUpdate, cancelDownload,
  } = useAppUpdate(persist, cancelUpdate)
  const updateFeedbackRef = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (panel === 'settings') updateFeedbackRef.current?.scrollIntoView({ block: 'nearest' })
    else clearUpdateFeedback()
  }, [panel, updateFeedback, clearUpdateFeedback])
  const chatEnd = useRef<HTMLDivElement>(null)
  const hasDraft = hasTripDraft(workspace)
  const canExport = !!workspace.trip && workspace.days.length > 0
  const candidates = currentCandidates(workspace)
  const bookings = mergeBookings(workspace.bookingActions, workspace.draftBookingActions)
  const ticketsFor = (activity: Activity) => bookings.filter(item => !item.endedAt && item.activityId === activity.id && (!item.visit || item.visit.placeId === activity.place?.id))
  const days = workspace.draft ?? workspace.days
  const trip = workspace.draftTrip ?? workspace.trip
  const nights = days.length - 1
  const stay = trip?.lodging
  const day = days.find(item => item.day === workspace.selectedDay) ?? days[0]
  const isExample = days.length > 0 && !trip
  const showTrip = !!day && tripView
  const exampleMap = isExample && showTrip
  const activeView = view ?? (day ? 'trip' : 'chat')
  const mapVisible = !narrow || activeView === 'map'
  const fromDetail = panel === 'detailMap'
  const visibleActivities = workspace.selectedDay === 0 ? days.flatMap(item => item.activities) : day?.activities ?? []
  const selectedActivity = visibleActivities.find(item => item.id === selected) ?? visibleActivities[0] ?? null
  const selectedIndex = visibleActivities.findIndex(item => item.id === selectedActivity?.id)
  const visitDay = selectedActivity && days.find(item => item.activities.includes(selectedActivity))
  // “全部”在地图上可选别天的地点，列表仍只展示一天。
  const photoActivities = !day || replay === 'playing' ? [] :
    selectedActivity && visitDay !== day ? [...day.activities, selectedActivity] : day.activities
  // 等待保存时允许已发出的查图完成。进入播放后取消未完成的请求，回到工作台再补缺图。
  const photoFor = useTripPhotos(current?.id, trip?.destination, photoActivities, !!replay)
  function thumbnail(activity: Activity, className?: string) {
    const { result } = photoFor(activity.place)
    if (!result || typeof result === 'string') return null
    const { photo, src } = result
    return <img className={className} src={src} alt={photo.caption}
      title={`${photo.author} · ${photo.license} · 在详情中查看照片出处`} />
  }
  const { agent } = workspace
  const agentWorking = !!workspace.agentPending || ['running', 'replanning'].includes(agent?.status ?? '')
  // 普通回复或追问会保留上个任务，只有当前任务的回执才展示采用结果。
  const preferenceSummary = !sending && !workspace.agentPending &&
    workspace.messages.at(-1)?.id === `run-${agent?.run_id}-${agentWorking ? 'started' : agent?.status}` && agent?.preference_summary?.trim()
  const placeFlow = preparingPlace || !!placePicker || !!activityAction || !!candidateAction || !!transportAction || !!routeAction || selectingRouteDay || !!bookingEditor
  const needsReload = !!staleRevision && staleRevision.id === current?.id && staleRevision.revision === current.revision
  const hasInvalidInput = invalidInputs.departureDate !== undefined || days.some(d => d.activities.some(a =>
    invalidInputs['time:' + a.id] !== undefined || invalidInputs['cost:' + a.id] !== undefined))
  const favoriteActivities = [...days.flatMap(item => item.activities), ...candidates].filter(activity => workspace.favorites.includes(activity.id))
  const costSummary = knownCosts(days)
  const routeConflict = trip ? trainConflict(days, trip) ?? firstRouteConflict(days, trip.transportMode ?? 'walking') : undefined

  const dragDisabled = !ready || !trip || !day || panel !== 'edit' || placeFlow || needsReload || applying || !!locating || !!recovering || saving || agentWorking || sending || hasInvalidInput
  const activityDrag = useActivityDrag(`${current?.id}:${current?.revision}:${day?.day}`, dragDisabled, (activityId, beforeId, targetDay) => {
    const activity = day?.activities.find(item => item.id === activityId)
    if (activity) void openActivityAction('move', activity, { beforeId, targetDay, focusId: 'drag-trip-activity-' + activityId })
  })

  function resetMap() { setZoom(1); setMapReset(value => value + 1) }
  function openReplay() {
    if (needsReload) { setReplay('conflict'); return }
    if (agentWorking || sending) { notify('正在生成行程，请等任务结束后再看示例。'); return }
    if (loading || applying || recovering || scanning || locating || placeFlow || placeSaving || openingTrip.current || creating || checking || installing || profilePending) {
      notify('正在处理当前行程，请完成后再看示例。')
      return
    }
    replayReturn.current = window.scrollY
    setReplay(saving ? 'waiting' : 'playing')
  }
  useEffect(() => {
    if (replay !== 'waiting' && replay !== 'checking') return
    const controller = new AbortController()
    const { signal } = controller
    const base = currentRef.current
    if (replay === 'waiting') {
      // 保存失败由原保存入口提示，取消等待不取消写入。
      void queueRef.current.then(() => { if (!signal.aborted) setReplay('playing') },
        () => { if (!signal.aborted) setReplay(null) })
    } else if (base) {
      // 已退出播放器。只比较版本，发生冲突时仍由用户选择是否替换本地输入。
      const conflict = (message: string) => {
        if (signal.aborted) return
        setStaleRevision({ id: base.id, revision: base.revision, message })
        setReplay('conflict')
      }
      void readConversation(base.id, signal).then(latest => {
        if (signal.aborted) return
        if (latest.revision !== base.revision) conflict('回放期间行程已被其他窗口修改，请核对后重新读取。')
        else setReplay(null)
      }, () => conflict('暂时无法核对行程版本，已保留本地内容，请重新读取。'))
    } else setReplay(null)
    return () => controller.abort()
  }, [replay])
  useLayoutEffect(() => {
    if (replay || replayReturn.current === null) return
    // 等两个示例弹窗都关闭后再回焦，避免预填内容还没显示就聚焦到旧输入框。
    if (replayReturn.current === 'chat') chatInput.current?.focus()
    else {
      replayButton.current?.focus({ preventScroll: true })
      window.scrollTo(0, replayReturn.current)
    }
    replayReturn.current = null
  }, [replay])

  function switchMap(toTrip: boolean) {
    if (!narrow) setChatOpen(false)
    setTripView(toTrip)
    resetMap()
  }
  useLayoutEffect(() => {
    if (!narrow && view === 'map') setChatOpen(false)
  }, [narrow, view])
  function chooseView(next: View) {
    setView(next)
    if (next === 'chat') setChatOpen(true)
    if (next === 'map' && day && !showTrip) switchMap(true)
  }
  function selectPlace(id: string) {
    if (fromDetail && id !== selected) setPanel(null)
    if (!showTrip || (!narrow && chatOpen)) switchMap(true)
    setSelected(id)
  }
  function openDetail(id: string, source: View, trigger?: HTMLButtonElement) {
    trigger?.focus({ preventScroll: true })
    detailView.current = source
    setView(source)
    setSelected(id)
    setPanel('detail')
  }
  function closeDetail() {
    if (detailView.current === 'map') {
      if (narrow && !showTrip) switchMap(true)
      focusSelection.current = 'map'
    }
    setPanel(null)
  }
  function showDetailMap() {
    switchMap(true)
    setView('map')
    setPanel('detailMap')
  }
  useLayoutEffect(() => {
    if (fromDetail && activeView === 'map') mapReturn.current?.focus()
  }, [fromDetail, activeView])
  useLayoutEffect(() => {
    if (panel || !focusSelection.current) return
    const source = focusSelection.current
    focusSelection.current = null
    // 窗口变宽或变窄后，原来的地图入口可能已隐藏。
    if (source === 'map') {
      const trigger = mapReturn.current?.offsetWidth ? mapReturn.current : document.querySelector<HTMLButtonElement>('.place-footer button')
      if (trigger) return trigger.focus()
    }
    const card = document.querySelector<HTMLButtonElement>('.activity.selected')
    const tab = document.querySelector<HTMLButtonElement>('.day-tabs .selected')
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const target = card ?? tab
    target?.focus()
  }, [panel, workspace.selectedDay])

  closeSaveRef.current = async () => {
    if (replay && creating) return false
    if (!await canCloseProfile()) return false
    if (profilePending) setPanel(null)
    if (placeSaveRef.current) await placeSaveRef.current
    // 门票和准备事项保存失败后，尚未落盘的内容只在编辑表单里，不能用旧行程替它重试。
    if (bookingEditor || panel === 'preparations') await queueRef.current
    else await queueRef.current.catch(() => undefined)
    if (dirtyRef.current) {
      // 关窗保存期间先退出示例，写入结束前仍暂停工作台自动保存。
      if (replay) setReplay('closing')
      try { await persist() } finally { if (replay) setReplay(null) }
    }
  }

  useEffect(() => {
    let disposed = false
    let cleanup = () => undefined as void
    void onBeforeClose(() => closeSaveRef.current(), message => notify(message, true)).then(unlisten => {
      if (disposed) unlisten()
      else cleanup = unlisten
    }).catch(error => notify(describeError(error), true))
    return () => { disposed = true; cleanup() }
  }, [])

  useEffect(() => { void getAppVersion().then(setVersion).catch(() => undefined) }, [])
  useLayoutEffect(() => {
    if (!ready) return
    const previous = inputOwner.current
    const id = current?.id ?? null
    inputOwner.current = id
    if (previous === undefined || previous === id) return
    if (input || chatDraft.off || chatDraft.revision || chatDraft.stale || chatDraft.lastAccessRevision || Object.keys(invalidInputs).length) {
      heldInputs.current.set(previous, { draft: chatDraft, fields: invalidInputs })
    }
    const saved = heldInputs.current.get(id)
    setChatDraft(saved?.draft ?? { input: '' })
    setInvalidInputs(saved?.fields ?? {})
    heldInputs.current.delete(id)
  }, [current?.id, ready])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(null), 6500); return () => window.clearTimeout(timer) }, [toast])
  useEffect(() => {
    const end = chatEnd.current
    if (!end) return
    if (narrow) {
      // 消息列表和外层工作区都可滚动。列表跟随新消息，外层留出完整的发送区。
      const list = end.parentElement
      list?.scrollTo({ top: list.scrollHeight, behavior: 'smooth' })
      chatInput.current?.form?.scrollIntoView({ block: 'nearest' })
    } else {
      end.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [workspace.messages.length, chatOpen, narrow])
  useEffect(() => {
    if (replay || !ready || loading || !dirty || applying || locating || recovering || agentWorking || sending || placeFlow || needsReload || activityDrag.drag || panel === 'export' || panel === 'preparations') return
    const timer = window.setTimeout(() => {
      if (!placeFlowRef.current) autosave(workspace)
    }, 900)
    return () => window.clearTimeout(timer)
  }, [replay, workspace, ready, loading, dirty, applying, locating, recovering, agentWorking, sending, placeFlow, needsReload, panel, activityDrag.drag])
  useEffect(() => {
    const identifier = current?.id
    if (replay || !identifier || !agentWorking || recovering) return
    let disposed = false, pending = false
    const timer = window.setInterval(() => {
      if (pending) return
      pending = true
      void readConversation(identifier).then(document => {
        if (!disposed) applyAgentSnapshot(document)
      }).catch(error => { if (!disposed) notify(describeError(error), true) }).finally(() => { pending = false })
    }, 1200)
    return () => { disposed = true; window.clearInterval(timer) }
  }, [replay, current?.id, agentWorking, recovering])
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => { if (dirty || saving || recovering || placeSaving || profilePending) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [dirty, saving, recovering, placeSaving, profilePending])

  useEffect(() => {
    if (!['edit', 'candidates'].includes(panel ?? '') || placeFlow || needsReload || !placeFocusRef.current) return
    const frame = requestAnimationFrame(() => {
      const trigger = document.getElementById(placeFocusRef.current!) as HTMLButtonElement | null
      const fallback = panel === 'candidates' ? document.getElementById('add-trip-candidate') : document.querySelector<HTMLButtonElement>('.editor-place-actions button:not(:disabled)') ?? document.getElementById('add-trip-place')
      if (trigger && !trigger.disabled) trigger.focus()
      else fallback?.focus()
      placeFocusRef.current = null
    })
    return () => cancelAnimationFrame(frame)
  }, [panel, placeFlow, needsReload])

  useEffect(() => {
    if (!placeError || panel !== 'edit' || placeFlow || applying) return
    editErrorRef.current?.scrollIntoView({ block: 'center' })
    editErrorRef.current?.focus({ preventScroll: true })
  }, [editError, panel, placeFlow, applying])

  function showLegError(message: string, activityId?: string) {
    const target = activityId && days.find(item => item.activities.some(activity => activity.id === activityId))
    if (target) {
      change({ ...dataRef.current, selectedDay: target.day }, dirtyRef.current)
      setPanel('edit')
    }
    setPlaceError(message, target ? activityId : undefined)
  }

  function selectDay(value: number) {
    if (applying || locating || placeFlowRef.current) return
    switchMap(true)
    if (workspace.selectedDay === value) return
    if (fromDetail) setPanel(null)
    change({ ...dataRef.current, selectedDay: value }, !agentWorking)
    const target = days.find(item => item.day === value) ?? days[0]
    setSelected(target?.activities[0]?.id ?? '')
  }
  function startEdit() {
    if (applying || locating || placeFlowRef.current) return
    if (agentWorking) { notify('请等待任务结束或先取消任务，再编辑草稿。'); return }
    if (!day) { setChatOpen(true); chatInput.current?.focus(); return }
    if (dataRef.current.draft == null || dataRef.current.draftCandidates == null) change(beginTripDraft(dataRef.current))
    setPlaceError('')
    setPanel('edit')
  }
  function autosave(data: WorkspaceData) {
    void persist(data).catch(error => {
      if (panel !== 'edit' || !showRevisionConflict(error)) notify(describeError(error), true)
    })
  }
  function changeEditedDays(draft: TripDay[]) {
    const data = dataRef.current
    const lostChoice = clearInvalidRoutes(draft, data.draft ?? data.days)
    const next = { ...beginTripDraft(data), draft }
    change(next)
    // Record a broken choice before rapid edits can reconnect the same two stops.
    if (lostChoice && ready && !needsReload) autosave(next)
  }
  function editActivity(id: string, patch: Partial<Activity>) {
    if (placeFlowRef.current) return
    setPlaceError('')
    const draft = structuredClone(dataRef.current.draft ?? dataRef.current.days)
    for (const tripDay of draft) tripDay.activities = tripDay.activities.map(activity => activity.id === id ? { ...activity, ...patch, ...(patch.title !== undefined && patch.title !== activity.title ? { place: undefined, cost: undefined } : {}) } : activity)
    changeEditedDays(draft)
  }
  function setInvalidInput(key: string, value?: string) {
    setInvalidInputs(items => {
      const next = { ...items }
      if (value === undefined) delete next[key]
      else next[key] = value
      return next
    })
  }
  function editDepartureDate(value: string) {
    if (value && !validDepartureDate(value)) { setInvalidInput('departureDate', value); return }
    setInvalidInput('departureDate')
    const next = beginTripDraft(dataRef.current)
    if (next.draftTrip) change({ ...next, draftTrip: { ...next.draftTrip, departureDate: value || null } })
  }
  async function savePreparations(items: Preparation[]) {
    if (placeSaveRef.current || needsReload || !current) throw new Error('请先核对最新行程。')
    const data = dataRef.current
    const operation = persist({ ...beginTripDraft(data), draftPreparations: items }, data)
    placeSaveRef.current = operation
    try { await operation }
    catch (error) { showRevisionConflict(error, current, true); throw error }
    finally { placeSaveRef.current = null }
  }
  async function saveBooking(item: BookingEdit) {
    if (placeSaveRef.current) throw new Error('正在保存其他修改，请稍后重试。')
    const operation = saveBookingDraft(item)
    placeSaveRef.current = operation
    try { await operation } finally { placeSaveRef.current = null }
  }
  async function saveBookingDraft(item: BookingEdit) {
    const owner = currentRef.current?.id
    await queueRef.current.catch(() => undefined)
    const base = currentRef.current
    if (!base || base.id !== owner || !bookingEditor || needsReload) throw new Error('请重新核对这张票所在的行程。')
    const data = dataRef.current
    const place = bookingEditor.activity.place
    const visitDay = (data.draft ?? data.days).find(d => d.activities.some(a => a.id === item.activityId && a.place?.id === place?.id))
    if (!place || !visitDay) throw new Error('这个活动的地点已变化，请核对原预约。')
    const existing = mergeBookings(data.bookingActions, data.draftBookingActions).find(ticket => ticket.id === item.id)
    item = { ...item, visit: existing?.visit ?? { placeId: place.id, placeName: place.name, day: visitDay.day,
      time: bookingEditor.activity.time, departureDate: trip?.departureDate ?? null } }
    const stored = data.draftBookingActions?.find(edit => edit.id === item.id)
    if (!dirtyRef.current && stored && stored.name === item.name && stored.reminder.enabled === item.reminder.enabled &&
      stored.reminder.unit === item.reminder.unit && stored.reminder.amount === item.reminder.amount && stored.reminder.time == item.reminder.time) {
      setBookingEditor(null); return
    }
    const next = { ...beginTripDraft(data), draftBookingActions: mergeBookings(data.draftBookingActions, [item]) }
    try {
      await persist(next, data)
    } catch (error) {
      showRevisionConflict(error, base, true)
      throw error
    }
    setBookingEditor(null)
  }
  function openBookingEditor(button: HTMLButtonElement, activity: Activity, ticket?: BookingEdit) {
    button.focus({ preventScroll: true })
    setBookingEditor({ id: ticket?.id ?? crypto.randomUUID(), activity, ticket })
  }
  function acceptBookingMark(document: Conversation, expected: number) {
    const local = currentRef.current
    if (!local || local.id !== document.id || document.revision <= local.revision || dirtyRef.current) return
    const sameBase = local.revision === expected && document.revision === expected + 1
    if (!sameBase && (hasInvalidInput || panel || needsReload || !isWorkspaceData(document.data))) return
    setDocument(document)
    change(sameBase ? { ...dataRef.current, bookingActions: document.data.bookingActions, draftBookingActions: document.data.draftBookingActions } : document.data, false)
    setHistory(items => [document, ...items.filter(item => item.id !== document.id)])
  }
  function adjustBooking(item: BookingReminder, revision: number) {
    setHomeTicket(null)
    if (current && current.revision !== revision) {
      setStaleRevision({ id: current.id, revision: current.revision, message: '另一窗口更新了行程，请核对后重新读取。' })
      setPanel('edit'); return
    }
    if (hasInvalidInput) { setPanel('edit'); return }
    if (candidates.some(candidate => candidate.id === item.activityId)) {
      setFocusedCandidate(item.activityId); setPlaceError(''); setPanel('candidates'); return
    }
    const scheduled = days.find(d => d.activities.some(activity => activity.id === item.activityId))
    const target = scheduled ?? days.find(d => d.day === item.visit.day) ?? days[0]
    if (!target) return
    change({ ...beginTripDraft(dataRef.current), selectedDay: target.day })
    placeFocusRef.current = scheduled && item.change?.current?.departureDate === item.visit.departureDate ? 'time-' + item.activityId : 'departure-date'
    setPlaceError(''); setPanel('edit')
  }
  function editActivityTime(activity: Activity, value: string) {
    if (placeFlowRef.current) return
    if (trip && value !== activity.time && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value) ||
      (Number(value.slice(3)) % 15 !== 0 && !ticketsFor(activity).some(ticket => ticket.visit?.time === value)))) {
      setInvalidInput('time:' + activity.id, value)
      return
    }
    setInvalidInput('time:' + activity.id)
    editActivity(activity.id, { time: value })
  }
  function moveActivity(id: string, delta: number) {
    if (placeFlowRef.current) return
    const draft = structuredClone(dataRef.current.draft ?? dataRef.current.days)
    const targetDay = draft.find(item => item.activities.some(activity => activity.id === id))
    if (!targetDay) return
    const index = targetDay.activities.findIndex(item => item.id === id)
    if (index + delta < 0 || index + delta >= targetDay.activities.length) return
    const item = targetDay.activities.splice(index, 1)[0]!
    targetDay.activities.splice(index + delta, 0, item)
    changeEditedDays(draft)
  }
  async function openPlacePicker({ activity, restore, lodging }: Pick<PlacePickerState, 'activity' | 'restore' | 'lodging'> = {}) {
    if (!ready || !day || !trip || applying || locating || agentWorking || sending || placeFlowRef.current || hasInvalidInput) return
    const identifier = currentRef.current?.id
    const targetDay = day.day
    placeFocusRef.current = lodging ? 'edit-lodging' : activity ? 'replace-trip-place-' + activity.id : 'add-trip-place'
    placeFlowRef.current = true
    setPreparingPlace(true); setPlaceError('')
    try {
      await queueRef.current.catch(() => undefined)
      if (dirtyRef.current) await persist()
      await queueRef.current
      const current = currentRef.current
      if (!current || current.id !== identifier || !dataRef.current.draft) throw new Error('草稿已变化，请重新打开编辑。')
      const currentDay = dataRef.current.draft.find(item => item.day === targetDay)
      if (!currentDay) throw new Error('这一天已变化，请重新打开编辑。')
      const last = currentDay.activities.at(-1)
      const end = last ? minutes(last.time) + activityMinutes(last, 60) + 30 : 9 * 60
      const start = Math.min(23 * 60, Math.ceil(end / 15) * 15)
      const initialTime = formatTime(start)
      setPlacePicker({ lodging, conversation: { ...current }, day: targetDay, activity: activity ? structuredClone(activity) : undefined, initialTime: restore?.visit.time ?? initialTime, restore })
    } catch (error) {
      placeFlowRef.current = false
      if (!showRevisionConflict(error, currentRef.current)) setPlaceError(describeError(error))
    } finally { setPreparingPlace(false) }
  }
  async function openActivityAction(kind: 'move' | 'delete', activity: Activity, position?: { beforeId?: string | null; targetDay?: number; focusId: string }) {
    if (!ready || !trip || applying || locating || agentWorking || sending || placeFlowRef.current || hasInvalidInput) return
    const identifier = currentRef.current?.id
    const originalDraft = dataRef.current.draft
    placeFocusRef.current = position?.focusId ?? kind + '-trip-activity-' + activity.id
    placeFlowRef.current = true
    setPreparingPlace(true); setPlaceError('')
    try {
      await queueRef.current.catch(() => undefined)
      if (dirtyRef.current) await persist()
      await queueRef.current
      const current = currentRef.current
      const savedActivity = dataRef.current.draft?.flatMap(item => item.activities).find(item => item.id === activity.id)
      if (!current || current.id !== identifier || !savedActivity) throw new Error('草稿已变化，请重新打开编辑。')
      let initialTargetIndex: number | undefined
      if (position?.beforeId !== undefined) {
        if (dataRef.current.draft !== originalDraft) throw new Error('草稿已变化，请重新拖动活动。')
        const targetDay = dataRef.current.draft!.find(item => position.targetDay === undefined ? item.activities.some(item => item.id === activity.id) : item.day === position.targetDay)
        if (!targetDay) throw new Error('目标日期已变化，请重新拖动活动。')
        const remaining = targetDay.activities.filter(item => item.id !== activity.id)
        initialTargetIndex = position.beforeId === null ? remaining.length : remaining.findIndex(item => item.id === position.beforeId)
        if (initialTargetIndex < 0) throw new Error('目标位置已变化，请重新拖动活动。')
      }
      setActivityAction({ kind, conversation: { ...current }, activity: structuredClone(savedActivity), initialTargetIndex, initialTargetDay: position?.targetDay })
    } catch (error) {
      placeFlowRef.current = false
      setPlaceError(describeError(error))
    } finally { setPreparingPlace(false) }
  }
  async function saveActivityAction(move?: ActivityMove) {
    if (!activityAction || placeSaveRef.current) return
    const action = activityAction
    const operation = (async () => {
      const current = currentRef.current
      if (!current || current.id !== action.conversation.id || current.revision !== action.conversation.revision || dirtyRef.current) {
        throw new Error('草稿已变化，请返回编辑后重新操作。')
      }
      if (action.kind === 'move' && !move) throw new Error('请先选择移动日期、位置和时间。')
      setPlaceSaving(true)
      const document = action.kind === 'move' ? await moveTripActivity(action.conversation, move!)
        : await deleteTripActivity(action.conversation, action.activity.id)
      if (currentRef.current?.id !== action.conversation.id || currentRef.current.revision !== action.conversation.revision) return
      if (!isWorkspaceData(document.data)) throw new Error('草稿已保存，但返回内容无法显示，请重新打开此会话。')
      setDocument(document); change(document.data, false)
      setHistory(items => [document, ...items.filter(item => item.id !== document.id)])
      const currentDay = document.data.draft?.find(item => item.day === document.data.selectedDay)
      focusSelection.current = 'trip'
      setSelected(action.kind === 'move' ? action.activity.id : currentDay?.activities[0]?.id ?? '')
      placeFlowRef.current = false
      setActivityAction(null)
      notify(action.kind === 'move' ? '活动已移动到草稿，应用修改后更新正式行程。' : '活动已从草稿删除，应用前可以放弃修改。')
    })()
    placeSaveRef.current = operation
    try { await operation } finally { placeSaveRef.current = null; setPlaceSaving(false) }
  }
  function showRevisionConflict(error: unknown, expected = current, unsavedChoice = false) {
    if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'revision_conflict') return false
    if (!expected || currentRef.current?.id !== expected.id || currentRef.current.revision !== expected.revision) return false
    setStaleRevision({ id: expected.id, revision: expected.revision, unsavedChoice })
    setPlaceError('')
    return true
  }
  async function openTransportAction(request?: { kind: 'day' } | { kind: 'rail' } | { kind: 'mode' | 'compare'; previous: Activity; activity: Activity }) {
    if (!ready || !day || !trip || applying || locating || agentWorking || sending || placeFlowRef.current || hasInvalidInput) return
    const identifier = currentRef.current?.id
    const targetDay = day.day
    placeFocusRef.current = request?.kind === 'rail' ? 'edit-trains' : request?.kind === 'day' ? 'select-day-route' : request ? (request.kind === 'mode' ? 'edit-leg-mode-' : 'compare-trip-route-') + request.activity.id : 'change-trip-transport'
    placeFlowRef.current = true
    setPreparingPlace(true); setPlaceError('')
    try {
      await queueRef.current.catch(() => undefined)
      if (dirtyRef.current) await persist()
      await queueRef.current
      const current = currentRef.current
      if (!current || current.id !== identifier) throw new Error('会话已变化，请重新打开编辑。')
      const conversation = { ...current }
      if (!request || request.kind === 'rail') {
        setTransportAction({ conversation, rail: !!request })
        return
      }
      if (request.kind === 'day') {
        setSelectingRouteDay(true)
        return
      }
      const data = dataRef.current
      const tripDay = (data.draft ?? data.days).find(item => item.day === targetDay)
      const index = tripDay?.activities.findIndex(item => item.id === request.activity.id) ?? -1
      const previous = tripDay?.activities[index - 1]
      const activity = tripDay?.activities[index]
      if (!previous?.place || !activity?.place || previous.id !== request.previous.id) throw new Error('相邻地点已变化，请重新打开这一段。')
      const leg = { day: targetDay, previous, activity }
      if (request.kind === 'compare') {
        if (legTransportMode(activity, (data.draftTrip ?? data.trip)?.transportMode) !== 'transit') throw new Error('请先将这段接驳设为公共交通。')
        setRouteAction({ conversation, ...leg })
      } else {
        setTransportAction({ conversation, leg })
      }
    } catch (error) {
      placeFlowRef.current = false
      if (currentRef.current?.id === identifier && !showRevisionConflict(error, currentRef.current)) setPlaceError(describeError(error))
    } finally { setPreparingPlace(false) }
  }
  async function saveDraftChange(action: ConversationSummary, save: () => Promise<Conversation>, message: string, matchesRoute?: MatchesDayRoute) {
    if (placeSaveRef.current) return
    const operation = (async () => {
      const current = currentRef.current
      if (!current || current.id !== action.id || current.revision !== action.revision || dirtyRef.current) {
        throw new Error('草稿已变化，请返回编辑后重新操作。')
      }
      setPlaceSaving(true)
      let document: Conversation | undefined
      try { document = await save() }
      catch (error) {
        // A lost response or unreadable JSON may follow a successful disk write.
        const aborted = error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')
        const unknownDaySave = matchesRoute && error instanceof ApiError && error.status >= 500 && !error.code
        if (!(aborted || error instanceof TypeError || error instanceof SyntaxError || unknownDaySave)) throw error
      }
      if (currentRef.current?.id !== action.id || currentRef.current.revision !== action.revision) {
        throw new Error('会话已变化，请重新打开此会话查看保存结果。')
      }
      if (document?.id !== action.id || !isWorkspaceData(document.data)
        || (matchesRoute && (document.revision !== action.revision + 1 || !matchesRoute(document.data, 'draft')))) {
        setStaleRevision({ id: action.id, revision: action.revision, unsavedChoice: true, matchesRoute, message: '保存结果尚未确认，请重新读取会话核对行程。' })
        return
      }
      setDocument(document); change(document.data, false)
      setHistory(items => [document, ...items.filter(item => item.id !== document.id)])
      placeFlowRef.current = false
      setTransportAction(null); setRouteAction(null); setSelectingRouteDay(false); setPlacePicker(null)
      notify(message)
    })()
    placeSaveRef.current = operation
    try { await operation } finally { placeSaveRef.current = null; setPlaceSaving(false) }
  }
  async function saveTransport(mode: TripRoute['mode'] | null) {
    if (!transportAction) return
    const { conversation, leg } = transportAction
    if (leg) return saveDraftChange(conversation, () => setTripLegTransport(conversation, leg.activity.id, mode), '本段方式已保存到草稿。')
    if (mode === null) throw new Error('请选择整程默认交通方式。')
    return saveDraftChange(conversation, () => setTripTransport(conversation, mode), '整程默认方式已保存到草稿。')
  }
  async function saveRouteSelection(optionId: string) {
    if (!routeAction) return
    const { conversation } = routeAction
    return saveDraftChange(conversation, () => selectTripRoute(conversation, optionId), '公交方案已保存到草稿，核对后应用修改。')
  }
  function closeEditorAction() {
    if (placeSaveRef.current || preparingPlace) return
    placeFlowRef.current = false
    setPlacePicker(null)
    setActivityAction(null)
    setCandidateAction(null)
    setTransportAction(null)
    setRouteAction(null)
    setSelectingRouteDay(false)
  }
  async function savePlaceSelection(selection: PlaceSelection) {
    if (!placePicker || placeSaveRef.current) return
    const picker = placePicker
    const operation = (async () => {
      const current = currentRef.current
      if (!current || current.id !== picker.conversation.id || current.revision !== picker.conversation.revision || dirtyRef.current) {
        throw new Error('草稿已变化，请返回编辑后重新搜索。')
      }
      setPlaceSaving(true)
      const oldIds = new Set((dataRef.current.draft ?? []).flatMap(item => item.activities.map(activity => activity.id)))
      const document = picker.candidate ? await addTripCandidate(picker.conversation, { selection_id: selection.selection_id, duration_minutes: selection.duration_minutes, description: selection.description }) : await selectTripPlace(picker.conversation, { ...selection, restore_booking_id: picker.restore?.id })
      if (currentRef.current?.id !== picker.conversation.id || currentRef.current.revision !== picker.conversation.revision) return
      if (!isWorkspaceData(document.data)) throw new Error('草稿已保存，但返回内容无法显示，请重新打开此会话。')
      setDocument(document); change(document.data, false)
      setHistory(items => [document, ...items.filter(item => item.id !== document.id)])
      const added = document.data.draft?.flatMap(item => item.activities).find(activity => !oldIds.has(activity.id))
      if (!picker.candidate) setSelected(picker.activity?.id ?? added?.id ?? '')
      placeFlowRef.current = false
      setPlacePicker(null)
      notify(picker.candidate ? '地点已加入候选草稿，应用修改后保存到正式候选池。' : '地点已保存到草稿，应用修改后更新正式行程。')
    })()
    placeSaveRef.current = operation
    try { await operation } finally { placeSaveRef.current = null; setPlaceSaving(false) }
  }
  async function openCandidateFlow(kind: 'search' | 'insert' | 'delete', candidate?: Candidate) {
    if (!ready || !trip || !day || applying || locating || agentWorking || sending || placeFlowRef.current || hasInvalidInput) return
    const identifier = currentRef.current?.id
    placeFocusRef.current = candidate ? kind + '-trip-candidate-' + candidate.id : 'add-trip-candidate'
    placeFlowRef.current = true
    setPreparingPlace(true); setPlaceError('')
    try {
      await queueRef.current.catch(() => undefined)
      if (dirtyRef.current) await persist()
      await queueRef.current
      const current = currentRef.current
      if (!current || current.id !== identifier) throw new Error('会话已变化，请重新打开候选池。')
      if (kind === 'search') setPlacePicker({ candidate: true, conversation: { ...current }, day: day.day, initialTime: '09:00' })
      else {
        const saved = currentCandidates(dataRef.current).find(item => item.id === candidate?.id)
        if (!saved) throw new Error('候选已变化，请重新打开候选池。')
        setCandidateAction({ kind, conversation: { ...current }, candidate: structuredClone(saved) })
      }
    } catch (error) { placeFlowRef.current = false; setPlaceError(describeError(error)) }
    finally { setPreparingPlace(false) }
  }
  async function saveCandidateAction(optionId?: string, time?: string) {
    if (!candidateAction || placeSaveRef.current) return
    const action = candidateAction
    const operation = (async () => {
      const current = currentRef.current
      if (!current || current.id !== action.conversation.id || current.revision !== action.conversation.revision || dirtyRef.current) throw new Error('行程已变化，请返回候选池后重新操作。')
      if (action.kind === 'insert' && (!optionId || !time)) throw new Error('请先检查空档，选择时段和开始时间。')
      setPlaceSaving(true)
      const document = action.kind === 'insert' ? await insertTripCandidate(action.conversation, optionId!, time!) : await deleteTripCandidate(action.conversation, action.candidate.id)
      if (currentRef.current?.id !== action.conversation.id || currentRef.current.revision !== action.conversation.revision) return
      if (!isWorkspaceData(document.data)) throw new Error('草稿已保存，但返回内容无法显示，请重新打开此会话。')
      setDocument(document); change(document.data, false)
      setHistory(items => [document, ...items.filter(item => item.id !== document.id)])
      if (action.kind === 'insert') setSelected(action.candidate.id)
      setCandidateAction(null); setFocusedCandidate(null); placeFlowRef.current = false
      notify(action.kind === 'insert' ? '候选已排入草稿，应用修改后更新正式行程。' : '已从候选草稿删除，应用前可以放弃修改。')
    })()
    placeSaveRef.current = operation
    try { await operation } finally { placeSaveRef.current = null; setPlaceSaving(false) }
  }
  async function parkActivity(activity: Activity) {
    if (placeSaveRef.current || applying || locating || agentWorking || sending || !ready || hasInvalidInput) return
    const fromAction = !!activityAction
    if (placeFlowRef.current && !fromAction) return
    if (!activity.description.trim()) throw new Error('活动备注不能为空，请填写备注后再移入候选。')
    const identifier = currentRef.current?.id
    placeFlowRef.current = true
    if (!fromAction) placeFocusRef.current = 'park-trip-activity-' + activity.id
    setPreparingPlace(true); setPlaceError('')
    const operation = (async () => {
      await queueRef.current.catch(() => undefined)
      if (dirtyRef.current) await persist()
      await queueRef.current
      const current = currentRef.current
      if (!current || current.id !== identifier || fromAction && current.revision !== activityAction!.conversation.revision) throw new Error('草稿已变化，请返回编辑后重新操作。')
      setPlaceSaving(true)
      const document = await parkTripActivity(current, activity.id)
      if (currentRef.current?.id !== current.id || currentRef.current.revision !== current.revision) return
      if (!isWorkspaceData(document.data)) throw new Error('草稿已保存，但返回内容无法显示，请重新打开此会话。')
      setDocument(document); change(document.data, false)
      setHistory(items => [document, ...items.filter(item => item.id !== document.id)])
      setSelected((document.data.draft ?? document.data.days).find(item => item.day === document.data.selectedDay)?.activities[0]?.id ?? '')
      setActivityAction(null); placeFlowRef.current = false
      notify('活动已移入候选草稿，备注、费用和收藏均已保留。')
    })()
    placeSaveRef.current = operation
    try { await operation }
    finally { placeSaveRef.current = null; setPlaceSaving(false); setPreparingPlace(false); if (!fromAction) placeFlowRef.current = false }
  }
  // 仅在同一活动跨日时跟随。普通重读和“全部”视图沿用保存的日期。
  function followSelection(data: WorkspaceData) {
    // 回到正式行程时，清单也跟随正式版，不能带回草稿中的事项。
    if (!hasTripDraft(data) && data.draftPreparations) data = { ...data, draftPreparations: undefined }
    const target = data.selectedDay && (data.draft ?? data.days).find(d => d.activities.some(a => a.id === selectedActivity?.id))
    if (!target || target.day === visitDay?.day || target.day === data.selectedDay) return data
    focusSelection.current = 'trip'
    return { ...data, selectedDay: target.day }
  }
  async function discardDraft() {
    if (!hasTripDraft(dataRef.current) || applying || locating || placeFlowRef.current || placeSaveRef.current || agentWorking || sending) return
    setPlaceError('')
    setApplying(true)
    const operation = (async () => {
      await queueRef.current.catch(() => undefined)
      if (trip && (!currentRef.current || currentRef.current.id !== current?.id)) throw new Error('会话已变化，请重新打开编辑。')
      const data = dataRef.current
      const next = followSelection({ ...data, draft: null, draftTrip: null, draftCandidates: null, draftBookingGuides: undefined, draftBookingActions: undefined })
      await persist(next, data, trip ? 'discard' : 'save')
    })()
    placeSaveRef.current = operation
    try {
      await operation
      setInvalidInputs({}); setPanel(null); notify('已放弃日程和候选草稿，正式内容未改变。')
    } catch (error) {
      if (panel !== 'edit' || !showRevisionConflict(error, currentRef.current)) { setPlaceError(describeError(error)); notify(describeError(error), true) }
    }
    finally { placeSaveRef.current = null; setApplying(false) }
  }
  async function applyDraft(forExport = false) {
    const draft = dataRef.current.draft ?? dataRef.current.days
    if (!hasTripDraft(dataRef.current) || agentWorking || applying || locating || placeFlowRef.current || hasInvalidInput) {
      if (forExport) throw new Error(hasInvalidInput ? '日程中还有无效输入，请关闭导出窗口并返回编辑修正。' : '当前无法应用草稿，请等待其他操作完成后重试。')
      return
    }
    if (routeConflict) {
      if (forExport) throw new Error(routeConflict.message)
      showLegError(routeConflict.message, routeConflict.activityId)
      return
    }
    if (draft.some(item => item.activities.some(activity => !activity.title.trim() || !/^([01]\d|2[0-3]):[0-5]\d$/.test(activity.time)))) {
      const message = '请填写活动名称和有效的时间（例如 09:30）。'
      if (forExport) throw new Error(message)
      setPlaceError(message); notify(message, true); return
    }
    setPlaceError('')
    setApplying(true)
    try {
      if (trip) {
        if (draft.some(item => item.activities.some(activity => !activity.place))) throw new Error('有地点尚未定位，请先点击“重新定位”，再应用修改。')
        // A click during autosave applies the latest draft once the outstanding write succeeds.
        if (saving || !dirtyRef.current) await queueRef.current
        if (dirtyRef.current) await persist()
        const document = await applyTripDraft(currentRef.current!)
        setDocument(document); change(document.data, false)
      } else {
        const next = { ...dataRef.current, days: structuredClone(draft), candidates: structuredClone(currentCandidates(dataRef.current)), draft: null, draftTrip: null, draftCandidates: null }
        await persist(next); change(next, false)
      }
      if (!forExport) {
        setPanel(null)
        const saved = dataRef.current
        const legs = saved.days.flatMap(d => d.activities.slice(1).map(a => a.incomingRoute))
        const stays = Object.values(saved.trip?.lodging?.routes ?? {}).flatMap(legs => Object.values(legs))
        const pending = trip && [...legs, ...stays].filter(route => route?.status !== 'verified' || !routeFresh(route)).length
        notify('修改已应用，正式行程已保存到本机。' + (pending ? `还有 ${pending} 段接驳耗时待确认。` : ''))
      }
    } catch (error) {
      if (forExport) throw error
      if (showRevisionConflict(error, currentRef.current)) setPanel('edit')
      else showLegError(describeError(error), error instanceof ApiError ? error.activityId : undefined)
    }
    finally { setApplying(false) }
  }
  async function prepareExport(apply: boolean, signal: AbortSignal, format: TripExportFormat) {
    const identifier = currentRef.current?.id
    if (!ready || !identifier || !dataRef.current.trip || !dataRef.current.days.length) throw new Error('请先生成并保存真实正式行程，再导出。')
    if (agentWorking || sending || applying || locating || placeFlowRef.current || recovering) throw new Error('请等待当前操作完成，再导出行程。')
    await queueRef.current.catch(() => undefined)
    signal.throwIfAborted()
    if (currentRef.current?.id !== identifier) throw new Error('会话已切换，请关闭窗口后重新导出。')
    if (dirtyRef.current) await persist(dataRef.current)
    signal.throwIfAborted()
    if (apply) await applyDraft(true)
    signal.throwIfAborted()
    const document = currentRef.current!
    if (document.id !== identifier) throw new Error('会话已切换，请关闭窗口后重新导出。')
    const snapshot = await exportTrip(document, signal, format)
    if (snapshot.revision !== document.revision) throw new ApiError('行程版本已变化，请重新读取并确认。', 409)
    return snapshot
  }
  async function reloadCurrentConversation(signal: AbortSignal) {
    const identifier = currentRef.current?.id
    if (!identifier) throw new Error('当前没有已保存的会话。')
    const queued = queueRef.current
    const localData = dataRef.current
    await queued.catch(() => undefined)
    signal.throwIfAborted()
    const document = await readConversation(identifier, signal)
    signal.throwIfAborted()
    if (currentRef.current?.id !== identifier || document.id !== identifier) throw new Error('会话已切换，请在当前会话重新操作。')
    if (queueRef.current !== queued || dataRef.current !== localData || document.revision < currentRef.current.revision) throw new Error('读取期间会话又有修改，请重新读取。')
    if (!isWorkspaceData(document.data)) throw new Error('会话内容无法显示，原文件已保留。')
    if (bookingEditor) {
      const activity = (document.data.draft ?? document.data.days).flatMap(d => d.activities).find(a => a.id === bookingEditor.activity.id)
      const ticket = mergeBookings(document.data.bookingActions, document.data.draftBookingActions).find(t => t.id === bookingEditor.id)
      if (!activity?.place || activity.place.id !== bookingEditor.activity.place?.id || ticket?.endedAt || (bookingEditor.ticket && !ticket)) {
        throw new Error('原活动或门票已变化。已保留表单内容，请关闭票面后核对最新行程。')
      }
      setBookingEditor({ ...bookingEditor, activity, ticket, reviewedRevision: document.revision })
    }
    // A rejected draft save belongs to the old revision. Later actions may await this queue directly.
    queueRef.current = Promise.resolve()
    setDocument(document); change(followSelection(document.data), false); setInvalidInputs({})
    if (replay === 'conflict') setReplay(null)
    setHistory(items => [document, ...items.filter(item => item.id !== identifier)].sort((a, b) => b.updated_at.localeCompare(a.updated_at)))
    setStaleRevision(null)
    if (panel === 'edit') {
      closeEditorAction()
      setPlaceError('')
      if (!document.data.draft && !bookingEditor) setPanel(null)
      const matches = staleRevision?.matchesRoute
      if (!matches) notify('已重新读取会话。')
      else {
        const draftStatus = !document.data.draft ? '当前没有待应用的行程草稿' : matches(document.data, 'draft')
          ? '当前草稿已采用候选路线' : '当前草稿未采用候选路线，应用修改会使用这份草稿'
        const formalStatus = matches(document.data, 'days') ? '正式行程与候选路线一致' : '正式行程与候选路线不同'
        notify(`已核对，${draftStatus}。${formalStatus}。`)
      }
    }
  }
  async function locateActivity(activity: Activity) {
    if (!activity.title.trim() || agentWorking || locating || applying || placeFlowRef.current) return
    setLocating(activity.id)
    try {
      if (dirtyRef.current) await persist()
      await queueRef.current
      const document = await resolveTripPlace(currentRef.current!, activity.id, activity.title.trim())
      setDocument(document); change(document.data, false); notify('地点已重新定位，应用草稿后保存到正式行程。')
    } catch (error) { notify(describeError(error), true) }
    finally { setLocating(null) }
  }
  async function restoreTrip() {
    if (!currentRef.current || agentWorking || applying || placeFlowRef.current) return
    if (hasTripDraft(dataRef.current)) { notify('请先应用或放弃当前草稿，再恢复上一版。'); return }
    setApplying(true)
    const identifier = currentRef.current.id
    try {
      if (dirtyRef.current) await persist()
      await queueRef.current
      if (currentRef.current?.id !== identifier) throw new Error('已切换会话，请在原会话中恢复上一版。')
      const document = await restorePreviousTrip(currentRef.current!)
      if (currentRef.current?.id === identifier) { setDocument(document); change(followSelection(document.data), false) }
      notify('上一版正式行程已恢复并保存。')
    } catch (error) { notify(describeError(error), true) }
    finally { setApplying(false) }
  }
  function presentReminder(ticket: HomeBooking) {
    if (ticket.kind === 'preparation') {
      preparationsFromEditor.current = false
      setPlaceError(''); setPanel('preparations')
    }
    setHomeTicket(ticket)
  }
  // 切换行程前保存草稿会暂时禁用提醒按钮，取消弹窗时浏览器可能无法回焦。
  const openingTicket = useRef<HomeBooking | null>(null)
  useLayoutEffect(() => {
    if (openingHome) openingTicket.current = openingHome.ticket
    else if (openingTicket.current && !saving) {
      if (!homeTicket && document.activeElement === document.body) returnToHomeBooking(openingTicket.current)
      openingTicket.current = null
    }
  }, [openingHome, homeTicket, saving])
  useEffect(() => {
    if (homeTicket?.kind === 'preparation' && panel !== 'preparations') {
      setHomeTicket(null)
      returnToHomeBooking(homeTicket)
    }
  }, [homeTicket, panel])
  async function openHistory(id: string | null, ticket?: HomeBooking, discardInput = false) {
    if (applying || locating || placeFlowRef.current) return
    openingTrip.current?.abort()
    const request = new AbortController()
    openingTrip.current = request
    try {
      await queueRef.current.catch(() => undefined)
      request.signal.throwIfAborted()
      if (dirtyRef.current) await persist()
      request.signal.throwIfAborted()
      if (id === null) {
        // 首条消息还未建档，只在本窗口恢复，首次保存或发送时再创建会话。
        setDocument(null); change(createWorkspace(), false); setPanel(null); setSelected(''); setView(undefined); switchMap(false)
        return
      }
      const source = dataRef.current
      const sourceDocument = currentRef.current, queue = queueRef.current
      const document = await readConversation(id, request.signal)
      request.signal.throwIfAborted()
      if (source !== dataRef.current || sourceDocument !== currentRef.current || queue !== queueRef.current || dirtyRef.current) throw new Error('当前行程有新修改，请保存后再打开。')
      const knownRevision = Math.max(ticket?.revision ?? 0, history.find(item => item.id === id)?.revision ?? 0,
        sourceDocument?.id === id ? sourceDocument.revision : 0)
      if (document.id !== id || document.revision < knownRevision) throw new Error('读到的行程版本已过期，请重新打开行程。')
      if (!isWorkspaceData(document.data)) throw new Error('此会话数据格式不兼容，原文件已保留。')
      if (discardInput) { setChatDraft({ input: '' }); setInvalidInputs({}) }
      queueRef.current = Promise.resolve()
      const planned = (document.data.draft ?? document.data.days).length > 0
      if (planned || tripView) switchMap(planned)
      setView(undefined)
      setDocument(document); change(document.data, false); setPanel(null); setSelected('')
      if (ticket) {
        setHistory(items => items.some(item => item.id === id) ? items : [document, ...items])
        presentReminder(ticket)
        if (!ready) void connect()
      }
    } catch (error) { if (!request.signal.aborted) notify(describeError(error), true) }
    finally { if (openingTrip.current === request) { openingTrip.current = null; setOpeningHome(null) } }
  }
  function openHomeBooking(ticket: HomeBooking, choice?: 'keep' | 'discard') {
    const sameConversation = currentRef.current?.id === ticket.conversationId
    if (sameConversation && dataRef.current.trip && (ticket.kind !== 'preparation' || currentRef.current!.revision >= ticket.revision)) {
      presentReminder(ticket); return
    }
    if (!sameConversation && !choice && (input || hasInvalidInput)) { setOpeningHome({ ticket, confirm: true }); return }
    setOpeningHome({ ticket, confirm: false })
    void openHistory(ticket.conversationId, ticket, choice === 'discard')
  }
  async function newConversation(prefill?: { title: string; input: string }) {
    const title = (prefill?.title ?? newTitle).trim()
    if (!ready || loading || creating || !title || applying || locating || placeFlowRef.current) return
    setCreating(true)
    try {
      await queueRef.current.catch(() => undefined)
      const base = currentRef.current
      if (prefill && base && (await readConversation(base.id)).revision !== base.revision) {
        setStaleRevision({ id: base.id, revision: base.revision, message: '回放期间行程已被其他窗口修改，请核对后再创建。' })
        setReplay('conflict')
        return
      }
      if (dirtyRef.current) await persist()
      const next = createWorkspace()
      const document = await createConversation(title, next)
      // 历史列表刷新结束后再切换界面。刷新失败也保留已创建的会话。
      const updated = prefill ? null : await listConversations().catch(() => null)
      if (prefill) {
        heldInputs.current.set(document.id, { draft: { input: prefill.input }, fields: {} })
        replayReturn.current = 'chat'
        setReplay(null)
      }
      if (tripView) switchMap(false)
      setView(undefined)
      setDocument(document); change(next, false); setPanel(null); setSelected(''); setChatOpen(false)
      setHistory(updated ?? (items => [document, ...items]))
      notify(prefill ? '新会话已创建，核对需求后发送即可开始规划。' : '新会话已创建，告诉旅伴目的地和旅行天数即可开始。')
    } catch (error) {
      if (prefill) return describeError(error)
      notify(describeError(error), true)
    }
    finally { setCreating(false) }
  }
  async function sendMessage() {
    const text = input.trim()
    if (!ready || loading || !text || text.length > 4000 || sending || workspace.agentPending || applying || locating || placeFlowRef.current) return
    if (chatDraft.stale && !chatDraft.off) { setPanel('messagePreferences'); return }
    let source = currentRef.current?.id
    if (narrow) setView('chat')
    const messageId = chatDraft.messageId ?? crypto.randomUUID()
    setChatDraft({ ...chatDraft, messageId })
    setSending(true)
    try {
      if (!currentRef.current || dirtyRef.current) await persist()
      await queueRef.current
      const identifier = currentRef.current!.id
      if (source && source !== identifier) return
      source = identifier
      const document = await sendAgentMessage(identifier, text, messageId, chatDraft)
      const cleared = { input: '', lastAccessRevision: chatDraft.includeAccessibility ? chatDraft.revision : undefined }
      if (currentRef.current?.id === identifier) {
        setDocument(document); change(document.data, false); setChatDraft(cleared); setChatOpen(true)
      } else {
        const held = heldInputs.current.get(identifier)
        if (held?.draft.messageId === messageId) held.draft = cleared
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'preferences_conflict' && source) {
        if (currentRef.current?.id === source) {
          setChatDraft(requireReview)
          setPanel(previous => previous ?? 'messagePreferences')
        } else {
          const held = heldInputs.current.get(source)
          if (held?.draft.messageId === messageId) held.draft = requireReview(held.draft)
        }
      } else notify(describeError(error), true)
    }
    finally { setSending(false) }
  }
  function applyAgentSnapshot(document: Conversation) {
    const current = currentRef.current
    if (!current || current.id !== document.id || document.revision < current.revision || dirtyRef.current || !isWorkspaceData(document.data)) return
    setDocument(document)
    change({ ...document.data, selectedDay: dataRef.current.selectedDay }, false)
  }
  async function stopAgent() {
    const identifier = currentRef.current?.id
    if (!identifier) return
    try {
      const document = await cancelAgent(identifier)
      applyAgentSnapshot(document)
    } catch (error) { notify(describeError(error), true) }
  }
  async function selectDataDirectory() {
    try {
      if (dirty) await persist()
      const path = await chooseDataDirectory()
      if (path) notify(`已选择 ${path}。下次启动使用新目录，现有文件不会自动迁移。`)
    } catch (error) { notify(describeError(error), true) }
  }
  function favorite(id: string) { if (applying || locating || placeFlowRef.current) return; if (agentWorking) { notify('请等待任务结束或先取消任务，再修改收藏。'); return } change({ ...dataRef.current, favorites: dataRef.current.favorites.includes(id) ? dataRef.current.favorites.filter(item => item !== id) : [...dataRef.current.favorites, id] }) }

  const editorError = placeError && <p ref={editErrorRef} tabIndex={-1} className="inline-error" role="alert">{placeError}</p>
  const conflictNotice = routeConflict && (editError.activityId !== routeConflict.activityId || !day?.activities.some(item => item.id === editError.activityId)) && <div className="inline-error" role="alert">{routeConflict.message} {routeConflict.activityId && <button type="button" className="text-button" onClick={() => showLegError(routeConflict.message, routeConflict.activityId)}>查看冲突路段</button>}</div>
  const editorRecovery = needsReload && <ConversationReload key={placeFlow ? 'action' : 'edit'} message={staleRevision.message} hasUnsaved={dirty || hasInvalidInput || !!bookingEditor || !!(staleRevision.unsavedChoice && (transportAction || routeAction || selectingRouteDay || placePicker?.lodging))} onReload={reloadCurrentConversation}
    confirmation={bookingEditor ? '重新读取会保留你改过的票面输入，其他行程字段会载入已保存的版本。核对后再存入草稿。' : undefined}
    onBack={routeAction || transportAction || selectingRouteDay || placePicker?.lodging ? closeEditorAction : undefined} />
  const recoverySection = <section className="recovery-section"><h3>会话恢复</h3><p>损坏的会话不影响其他历史记录。恢复前会另存损坏原件，备份保持不变。</p>
    <button className="secondary-button" onClick={() => void scanRecovery()} disabled={!ready || scanning || !!recovering}>{scanning ? '扫描中…' : '扫描本地备份'}</button>
    {ready && recoveryOptions.length === 0 && <p className="muted-note">未发现损坏会话。</p>}
    {recoveryOptions.map(option => <div className="recovery-item" key={option.id}><strong>{option.title}</strong><p>{option.message}</p>
      {option.token && <details><summary>查看可恢复备份</summary><p>备份时间：{new Date(option.backup_updated_at!).toLocaleString('zh-CN')}。恢复后，备份之后的修改可能丢失，损坏原件会另存保留。{current?.id === option.id && dirty ? ' 当前会话尚未保存的修改也会被这份备份替换。' : ''}</p><button className="secondary-button" disabled={!!recovering || saving || installing || profilePending} onClick={() => void restoreConversation(option)}>{recovering === option.id ? '恢复中…' : '确认恢复备份'}</button></details>}
    </div>)}
  </section>

  const bookingPreview = current && trip && bookings.some(item => !item.endedAt) && <BookingDraftPreview current={current} days={days} candidates={candidates} departureDate={trip.departureDate}
    canRestore={!hasInvalidInput} onRestore={item => { setPanel('edit'); void openPlacePicker({ restore: item }) }} />
  const preparationButton = trip && current && <PreparationButton data={workspace} onOpen={() => {
    preparationsFromEditor.current = panel === 'edit'
    setPlaceError(''); setPanel('preparations')
  }}
    disabled={!ready || agentWorking || sending || applying || !!locating || !!recovering || hasInvalidInput} />
  const bookingReminders = current && workspace.trip && (ready || homeTicket) && <BookingReminders key={current.id} current={current}
    ticketId={homeTicket?.conversationId === current.id && homeTicket.kind !== 'preparation' ? homeTicket.id : undefined} onSaved={acceptBookingMark} onAdjust={adjustBooking}
    onReturn={() => { if (homeTicket) { setHomeTicket(null); returnToHomeBooking(homeTicket) } }}
    blocked={!ready || saving || dirty || applying || !!recovering || !!locating || agentWorking || sending || placeFlow} />
  // Activity 保留工作台 DOM 和输入，隐藏时清理子组件的地图、预约时钟及查询。
  return <><ReactActivity mode={replay === 'playing' ? 'hidden' : 'visible'}><div className="app-shell">
    <aside className="sidebar" aria-label="主导航">
      <button className="brand-mark" aria-label="返回地图首页" onClick={() => { setPanel(null); setView('map'); switchMap(false) }}><img src={appIcon} width={42} height={42} alt="" /></button>
      <nav>
        <button className="nav-item" onClick={() => setPanel('new')}><Navigation size={25} /><span>旅程</span></button>
        <button className="nav-item" ref={replayButton} onClick={openReplay}><CirclePlay size={25} /><span>看示例</span></button>
        {!narrow && <button className={`nav-item ${panel === null || fromDetail ? 'active' : ''}`} onClick={() => setPanel(null)} aria-current={panel === null || fromDetail ? 'page' : undefined}><Map size={25} /><span>地图</span></button>}
        <button className={`nav-item ${panel === 'photos' ? 'active' : ''}`} onClick={() => setPanel('photos')}><ImageIcon size={25} /><span>照片</span></button>
        <button className={`nav-item ${panel === 'history' ? 'active' : ''}`} onClick={() => setPanel('history')}><History size={25} /><span>历史旅行</span></button>
        <button className={`nav-item ${panel === 'candidates' ? 'active' : ''}`} onClick={() => { setFocusedCandidate(null); setPlaceError(''); setPanel('candidates') }}><BookmarkPlus size={25} /><span>候选</span></button>
        <button className={`nav-item ${panel === 'favorites' ? 'active' : ''}`} onClick={() => setPanel('favorites')}><Heart size={25} /><span>收藏</span></button>
      </nav>
      <div className="sidebar-bottom">{update?.version && <button className="update-notice" aria-label={`发现新版本 v${update.version}，查看更新`} onClick={() => setPanel('settings')}><Download size={18} /><span>更新可用</span></button>}<button className="nav-item settings-nav" onClick={() => setPanel('settings')} aria-label="设置与更新"><Settings size={24} /><span>设置</span></button><div className="travel-signature"><span className={`connection-dot ${ready ? 'online' : ''}`} /><span>好旅行<br />从这里开始</span></div></div>
    </aside>
    <div className="main-shell">
      <header className="topbar">
        <strong className="wordmark">SuperTravelAgent</strong><span className="header-divider" /><span className="trip-title">{current?.title ?? '我的新旅程'}</span><span className="header-tagline">慢下来，遇见更美的风景</span>
        <div className="trip-meta"><span><CalendarDays size={15} />{days.length ? `${days.length} 天 · ${trip?.destination ?? '杭州示例'}` : '等待旅行需求'}</span></div>
        <button className="save-button" disabled={!ready || saving || loading || !!recovering || agentWorking || sending || applying || !!locating || placeFlow} onClick={() => void persist().then(() => notify('会话与行程已保存到本机。')).catch(error => notify(describeError(error), true))}>{saving ? <LoaderCircle size={18} className="spin" /> : <Save size={18} />}<span>{saving ? '保存中' : '保存行程'}</span></button>
        <button className="secondary-button export-button" aria-label="导出行程" title={canExport ? '预览并导出正式行程' : '生成并保存真实正式行程后可导出'} disabled={!canExport || !ready || loading || !!recovering || agentWorking || sending || applying || !!locating || placeFlow} onClick={event => { event.currentTarget.focus({ preventScroll: true }); setPanel('export') }}><Download size={18} /><span>导出行程</span></button>
      </header>
      {narrow && <nav className="view-switch" aria-label="主要视图">
        {([['chat', '对话', MessageCircle], ['trip', '行程', CalendarDays], ['map', '地图', Map]] as const).map(([key, label, Icon]) =>
          <button key={key} aria-current={activeView === key ? 'page' : undefined} onClick={() => chooseView(key)}>
            <Icon size={18} />{label}
          </button>)}
      </nav>}
      <HomeBookingReminders refreshKey={`${current?.id}:${current?.revision}:${loading}:${!!homeTicket}`} disabled={loading || saving || applying || !!recovering || !!locating || agentWorking || sending || placeFlow}
        onOpen={ticket => void openHomeBooking(ticket)} onRecovery={() => { setPanel('settings'); void scanRecovery() }} />
      {openingHome && <Dialog title={openingHome.ticket.kind === 'preparation' ? '打开准备清单' : '打开预约提醒'} onClose={() => { openingTrip.current?.abort(); setOpeningHome(null) }}>
        <div className="edit-content">{openingHome.confirm ? <><p>当前行程还有未填完的内容。保留后，在这个窗口回到原行程可以接着填。</p>
          <div className="dialog-actions"><button className="secondary-button" onClick={() => setOpeningHome(null)}>留在当前行程</button>
            <button className="primary-button" onClick={() => openHomeBooking(openingHome.ticket, 'keep')}>保留输入并打开</button>
            <button className="text-button" onClick={() => openHomeBooking(openingHome.ticket, 'discard')}>放弃输入并打开</button></div></> : <p role="status">正在打开行程…</p>}</div>
      </Dialog>}
      <main data-view={narrow ? activeView : undefined} className={`workspace ${isExample ? '' : 'workspace--real'} ${day ? '' : 'workspace--empty'}`}>
        <ReactActivity mode={mapVisible ? 'visible' : 'hidden'}>
          {exampleMap ? <MapCanvas activities={visibleActivities} selected={selectedActivity?.id ?? ''} zoom={zoom} layers={layers} onSelect={selectPlace} />
            : <RealMap days={days} lodging={stay?.place} activities={visibleActivities} selected={selectedActivity?.id ?? ''} zoom={zoom} layers={layers} onSelect={selectPlace}
              position={position} showTrip={showTrip} fitKey={showTrip ? `${current?.id}-${workspace.selectedDay}-${mapReset}` : `home-${mapReset}`} />}
        </ReactActivity>
        {(days.length > 0 || !chatOpen && !workspace.agentPending && (!workspace.agent || workspace.agent.status === 'idle')) && <section className="intro" aria-label="旅行概览">{isExample ? <><p className="location-line">HANGZHOU <span>· 杭州</span></p><h1>在湖山之间，<br />留一点空白。</h1><p className="intro-description">三天两晚，把日子过慢一些。</p></> : <>{!day && <p className="location-line"><MapPin size={15} />{position ? '我的位置' : '北京 · 默认视角'}</p>}<h1>{trip ? `${trip.destination}，慢慢走。` : '下一站，想去哪里？'}</h1><p className="intro-description">{trip ? <>{hasDraft ? '草稿概览' : '正式概览'}：{tripOverview(days)}{trip.departureDate && ` · ${trip.departureDate} 出发`}</> : '告诉旅伴目的地、天数和偏好，开始一段自己的旅程。'}</p></>}</section>}
        {days.length > 0 && <div className="day-tabs" role="tablist" aria-label="行程日期">{[0, ...days.map(item => item.day)].map(value => <button key={value} role="tab" aria-selected={workspace.selectedDay === value} className={workspace.selectedDay === value ? 'selected' : ''} onClick={() => selectDay(value)}>{value === 0 ? '全部' : `第 ${value} 天`}</button>)}</div>}
        {narrow && activeView === 'trip' && !day && <div className="empty-state">
          <CalendarDays size={32} /><h3>还没有行程</h3><p>告诉旅伴目的地和天数，先做一份计划。</p>
          <button className="primary-button" onClick={() => chooseView('chat')}>去对话</button>
        </div>}
        {mapVisible && selectedActivity && (fromDetail || showTrip) && <button ref={mapReturn}
          aria-label={fromDetail ? '返回详情' : '查看详情'}
          className={`map-detail ${fromDetail ? 'primary-button' : 'secondary-button'}`}
          onClick={() => openDetail(selectedActivity.id, fromDetail ? detailView.current : 'map')}>
          <MapPin size={16} /><span>{selectedActivity.title}</span>{fromDetail ? '返回详情' : '查看详情'}
        </button>}
        <div className="map-tools" aria-label="地图工具">
          {day && <button className="tool-layer map-switch" onClick={() => { setView('map'); switchMap(!showTrip) }} aria-label={showTrip ? '返回位置视角' : '查看行程'}>
            {showTrip ? <LocateFixed size={21} /> : <MapPinned size={21} />}<span>{showTrip ? '位置' : '看行程'}</span>
          </button>}
          {showTrip && <button className={`tool-layer ${layers ? 'is-on' : ''}`} onClick={() => setLayers(!layers)} aria-pressed={layers} aria-label="切换地图图层"><Layers size={23} /><span>标注</span></button>}
          <div className="zoom-tools"><button onClick={() => setZoom(value => Math.min(1.6, +(value + .15).toFixed(2)))} disabled={zoom >= 1.6} aria-label="放大地图"><Plus size={23} /></button><button onClick={() => setZoom(value => Math.max(.85, +(value - .15).toFixed(2)))} disabled={zoom <= .85} aria-label="缩小地图"><Minus size={23} /></button><button onClick={resetMap} aria-label="重置地图视角"><Navigation size={21} /></button></div></div>
        {!day && homeTicket && bookingReminders}
        {day && <section className="itinerary-card" aria-label="当日行程">
          {bookingReminders}
          <div className={`day-cover ${isExample ? '' : 'day-cover--real'}`}>{isExample && <><Photo /><div className="day-cover-shade" /></>}<div className="day-cover-copy"><h2>{isExample ? day.title : `第 ${day.day} 天行程`}</h2><p>{isExample ? `第 ${day.day} 天 · ${day.subtitle}` : <>{trip?.departureDate && visitDate(day.day, trip.departureDate) + ' · '}{day.activities.length ? `${day.activities.length} 项活动` : '自由安排'}</>}</p></div>{preparationButton}{isExample && <span className="example-badge">示例行程</span>}</div>
          <div className="activities">
            {trip?.rail && day.day === 1 && <RailSummary trip={trip} count={days.length} direction="outbound" />}
            {trip && day.day > 1 && <LodgingLeg trip={trip} day={day} direction="departure" />}
            {day.activities.length === 0 && <div className="empty-day"><CalendarDays size={24} /><h3>自由安排</h3><p>这一天还没有活动，可以继续添加想去的地点。</p><button className="secondary-button" onClick={startEdit} disabled={agentWorking || applying || !!locating}>新增当天活动</button></div>}{day.activities.map((activity, index) => <div className="activity-entry" key={activity.id}><button className={`activity ${selectedActivity?.id === activity.id ? 'selected' : ''}`} aria-haspopup={narrow ? 'dialog' : undefined} onClick={event => narrow ? openDetail(activity.id, 'trip', event.currentTarget) : selectPlace(activity.id)}><span className="step-number">{index + 1}</span><span className="activity-copy"><span className="activity-heading"><time>{activity.time}</time><strong>{activity.title}</strong></span><span className="activity-duration"><Clock3 size={13} />{activity.duration}</span><span className="activity-description">{activity.description}</span>
            {ticketsFor(activity).map(item => <span key={item.id} className="activity-booking">{hasDraft ? '草稿待办' : '订票待办'} · {item.name} · {reminderLabel(item, day, trip?.departureDate)}</span>)}
            {trip && <><span className="activity-cost">{activity.cost ? `${formatCost(activity.cost.amountFen)} · 用户填写` : '活动费用未知'}</span></>}{trip && !activity.place && <span className="location-pending">地点已改，等待重新定位</span>}</span>{isExample ? <Photo className={`activity-thumb thumb-${index}`} src={index === 1 ? PHOTO_TWO : PHOTO} /> : thumbnail(activity, 'activity-thumb')}</button>
            {trip && activity.place && <button className="text-button guide-trigger" aria-label={`查看${activity.title}的预约攻略与实景`} aria-haspopup="dialog" onClick={event => openDetail(activity.id, 'trip', event.currentTarget)}>预约攻略与实景 <ChevronRight size={14} /></button>}
            {trip && <TripLeg previous={day.activities[index - 1]} activity={activity} mode={trip.transportMode ?? 'walking'} />}</div>)}
            {trip && day.day <= nights && (day.activities.length > 0 || day.day === 1) && <LodgingLeg trip={trip} day={day} direction="return" />}
            {trip?.rail && day.day === days.length && <RailSummary trip={trip} count={days.length} direction="inbound" />}
          </div>
          <div className="itinerary-summary"><MapPin size={18} /><span>{day.activities.length} 个地点 · 建议安排</span>{trip && nights > 0 && <button className="stay-link" type="button" disabled={agentWorking || applying || !!locating} onClick={() => { placeFocusRef.current = 'edit-lodging'; startEdit() }}>{stay ? nights + ' 晚住宿' : '安排住宿'}</button>}{hasDraft && <span className="draft-label">修改草稿</span>}</div>
          {trip && <p className="trip-cost-summary" aria-label="行程费用">{stay ? '活动小计' : '已知费用小计'} <strong>{formatCost(costSummary.amountFen)}</strong>{stay && <> · 房费 {stay.nightlyCost ? formatCost(stay.nightlyCost.amountFen * nights) : '待确认'}</>}<span>{costSummary.unknown ? `另有 ${costSummary.unknown} 项活动费用未知` : '活动费用均已填写'} · 全部天数，交通费另计</span></p>}
          <button className="edit-button" onClick={startEdit} disabled={agentWorking || applying || !!locating}><Pencil size={18} />{hasDraft ? '继续编辑草稿' : '编辑当天行程'}</button>
          {workspace.previousTrip && <button className="restore-trip-button" disabled={agentWorking || applying || hasDraft} onClick={() => void restoreTrip()}><RotateCcw size={14} />恢复上一版行程</button>}
        </section>}
        <section className="companion-area" aria-label="旅行对话">
          {(workspace.agentPending || workspace.agent && workspace.agent.status !== 'idle') && <div className="agent-progress" aria-label="Agent 任务进度"><div className="agent-status"><span role="status">{workspace.agentPending ? '规划 Agent 正在处理消息…' : workspace.agent?.status === 'running' ? '执行 Agent 正在查询…' : workspace.agent?.status === 'replanning' ? '规划 Agent 正在调整计划…' : workspace.agent?.status === 'completed' ? '任务已完成' : workspace.agent?.status === 'needs_input' ? '需要你补充信息' : workspace.agent?.status === 'cancelled' ? '任务已取消' : workspace.agent?.status === 'interrupted' ? '上次任务已中断' : '任务未完成'}</span>{agentWorking && <button className="text-button" onClick={() => void stopAgent()}>取消任务</button>}</div>{preferenceSummary && <p className="agent-preference-summary">本次规划偏好：{preferenceSummary}</p>}{workspace.agent?.plan?.length ? <details><summary>查看计划 · {workspace.agent.guide_calls ? `本地攻略 ${workspace.agent.guide_calls} 批 · 外部工具 ${workspace.agent.external_calls} 次` : `已调用工具 ${workspace.agent.tool_calls ?? 0} 次`}</summary>{!!workspace.agent.guide_calls && <p>本地查询 {workspace.agent.guide_lookups} 条 · 计入任务上限 {workspace.agent.tool_calls ?? 0} 次</p>}<ol>{workspace.agent.plan.map((step, index) => <li key={`${index}-${step}`}>{step}</li>)}</ol></details> : null}{workspace.agent?.error && <p className="inline-error">{workspace.agent.error}</p>}{workspace.agent?.status === 'interrupted' && <p>可重新发送需求继续，已保存的内容仍然保留。</p>}</div>}
          {chatOpen && <div className="chat-history"><div className="chat-heading"><span><Sparkles size={16} />旅伴对话 <small>双 Agent</small></span><button className="icon-button" aria-label="收起对话" onClick={() => setChatOpen(false)}><X size={17} /></button></div><div className="chat-messages">{workspace.messages.length === 0 ? <p className="chat-empty">{isExample ? '可以聊天、补充需求或查询旅行资料。当前展示的是示例行程。' : '例如：帮我安排杭州 3 天旅行，喜欢园林和美食，走路少一些。'}</p> : workspace.messages.map(message => <div key={message.id} className={`message message--${message.role}`}><small>{message.role === 'user' ? '你' : '旅伴'}</small><p>{message.content}</p>{message.role === 'assistant' && message.bookingGuides && <GuideReply receipt={message.bookingGuides} latest={message === workspace.messages.at(-1)} />}</div>)}<div ref={chatEnd} /></div></div>}
          <button className="travel-tip" disabled={sending} onClick={() => { setChatOpen(true); setInput(day ? '想把这一天安排得更轻松一些' : '帮我安排杭州 3 天旅行，喜欢园林和美食，走路少一些') }}><Lightbulb size={18} /><span>{day ? '想调整节奏？告诉旅伴，也可以直接编辑。' : '试试：杭州 3 天，园林、美食，走路少一些。'}</span><ChevronRight size={18} /></button>
          <form className="chat-composer" onSubmit={event => { event.preventDefault(); void sendMessage() }}><Sparkles size={23} className="composer-icon" /><input ref={chatInput} aria-label="旅行对话输入" readOnly={sending} onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat)) event.preventDefault() }} maxLength={4000} value={input} onChange={event => setInput(event.target.value)} placeholder={day ? '想怎么调整？告诉旅伴…' : '想去哪里，玩几天？'} onFocus={() => { if (workspace.messages.length > 0) setChatOpen(true) }} /><button className="send-button" aria-label="发送消息" type="submit" disabled={!input.trim() || sending || !!workspace.agentPending || !ready || loading || applying || !!locating}><Send size={21} /></button></form>
          <div className="companion-actions">
            <button onClick={() => { setChatOpen(!chatOpen) }}><MessageCircle size={15} />{chatOpen ? '收起对话' : `旅伴对话${workspace.messages.length ? ` · ${workspace.messages.filter(message => message.role === 'user').length}` : ''}`}</button>
            <button aria-haspopup="dialog" className="message-preference-button" data-changed={!!(chatDraft.off || chatDraft.includeAccessibility || chatDraft.stale)} disabled={sending || loading || !ready} onClick={() => setPanel('messagePreferences')}>本条偏好 · {chatDraft.off ? '不带' : chatDraft.stale ? '需核对' : chatDraft.includeAccessibility ? '常规及无障碍' : '常规'}</button>
            {day && <button onClick={startEdit} disabled={agentWorking || applying || !!locating}><Pencil size={15} />调整行程</button>}
            {chatDraft.lastAccessRevision && !agentWorking && !sending && <small>补答如需附带无障碍需求，请在本条偏好中重新勾选。</small>}
          </div>
        </section>
        {selectedActivity && <section className={`place-card ${isExample ? '' : 'place-card--real'}`} aria-label="选中地点"><div className="place-photo">{isExample ? <Photo /> : thumbnail(selectedActivity)}<button className={`favorite-button ${workspace.favorites.includes(selectedActivity.id) ? 'is-favorite' : ''}`} aria-label={workspace.favorites.includes(selectedActivity.id) ? '取消收藏地点' : '收藏地点'} aria-pressed={workspace.favorites.includes(selectedActivity.id)} onClick={() => favorite(selectedActivity.id)}><Heart size={24} /></button></div><div className="place-content"><h2>{selectedActivity.title}</h2><p>{selectedActivity.place?.address || selectedActivity.description}</p><div className="place-footer"><span className="place-chip"><MapPin size={12} />第 {Math.max(selectedIndex + 1, 1)} 站</span><button onClick={() => openDetail(selectedActivity.id, 'map')}>查看详情 <ArrowRight size={15} /></button></div></div></section>}
        <div className="map-footer"><span className="storage-indicator" title={connectionError || dataDir}><span className={`connection-dot ${ready ? 'online' : ''}`} />{loading ? '正在连接本地服务' : ready ? saving ? '正在保存到本机' : dirty ? '有未保存修改' : workspace.agent?.persisted === false ? '部分任务进度未保存' : current ? '已保存到本机' : '本地服务已连接' : '本地服务未连接'}{!ready && !loading && <button onClick={() => setPanel('settings')}>查看</button>}</span><span className="map-disclaimer" aria-live="polite"><Navigation size={11} />{exampleMap ? '概念预览 · 示意地图与示例行程，非实时数据' : showTrip ? visibleActivities.length ? '地点已查询 · 时间为建议，开放与预约请另行确认' : '当天自由安排' : !day ? '选择行程后，在地图上查看地点' : position ? '我的位置' : '北京 · 默认视角'}</span></div>
      </main>
    </div>
    {toast && <div className={`toast ${toast.error ? 'toast--error' : ''}`} role={toast.error ? 'alert' : 'status'}>{toast.error ? <ShieldCheck size={18} /> : <Check size={18} />}<span>{toast.message}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setToast(null)}><X size={16} /></button></div>}
    {panel === 'preparations' && current && trip && <PreparationList key={current.id} data={workspace}
      focusedId={homeTicket?.kind === 'preparation' ? homeTicket.id : undefined}
      onClose={() => setPanel(preparationsFromEditor.current && hasDraft ? 'edit' : null)}
      busy={saving || applying} blocked={!ready || agentWorking || sending || needsReload || hasInvalidInput}
      onSave={savePreparations} onApply={() => void applyDraft()} onDiscard={() => void discardDraft()}
      recovery={editorRecovery} feedback={<>{editorError}{conflictNotice}{hasDraft && bookingPreview}</>} />}
    {panel === 'export' && <Dialog title="导出行程" onClose={() => setPanel(null)} wide busy={applying || exportSaving}><TripExport hasDraft={hasDraft} onPrepare={prepareExport} onReload={reloadCurrentConversation} onSaving={setExportSaving} /></Dialog>}
    {panel === 'messagePreferences' && <MessagePreferences choice={chatDraft} canFill={!input} onClose={(choice, value) => {
      setChatDraft({ ...choice, input: value ?? input, messageId: value ? undefined : chatDraft.messageId })
      setPanel(null)
      if (value) { setView('chat'); requestAnimationFrame(() => chatInput.current?.focus()) }
    }} />}
    {panel === 'settings' && <Dialog title="设置与更新" onClose={closeSettings} busy={!!recovering || installing || profileState === 'saving'}>
      <div className="settings-content">
        <section><h3>本地数据</h3><p>会话和行程以 JSON 文件保存在本机，应用升级不会替换这些文件。</p><div className="path-field"><FolderOpen size={17} /><span>{dataDir}</span></div><div className="button-row"><button className="secondary-button" onClick={() => void selectDataDirectory()} disabled={!ready || saving || !!recovering}>选择数据目录</button><button className="text-button" onClick={() => void connect()} disabled={loading || !!recovering}>{loading ? '连接中…' : '重新连接服务'}</button></div>{connectionError && <p className="inline-error">{connectionError}</p>}</section>
        <TravelPreferences disabled={!!recovering || installing} onStateChange={setProfileState} onRevision={syncProfileRevision} />
        {recoverySection}
        <section>
          <h3>客户端更新 <span className="version">v{version}</span></h3>
          <p>发现新版本后由你确认下载，校验通过并保存当前内容后重启更新。</p>
          <button className="secondary-button" onClick={() => void checkUpdate()} disabled={checking || installing || !!recovering}>
            {checking ? <LoaderCircle size={16} className="spin" /> : <RotateCcw size={16} />}
            {checking ? '正在检查' : '检查更新'}
          </button>
          {update && <div className="update-result">
            {!update.configured ? <p>更新源尚未配置。发布仓库与签名配置完成后即可检查新版本。</p> : update.version ? <>
              <strong>发现新版本 v{update.version}</strong>
              <p className="release-notes">{update.body || '此版本没有附加更新说明。'}</p>
              <button className="primary-button" onClick={() => void runUpdate()} disabled={installing || !ready || !!recovering || profilePending}>
                {installing ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />}
                {!installing ? '保存并更新' : updatePhase === 'cancelled' ? '已取消更新，正在完成当前操作…'
                  : updatePhase === 'installing' ? '校验完成，正在安装并重启…' : saving ? '正在保存当前内容…'
                  : progress === null ? '正在下载并校验…' : `下载中 ${Math.round(progress)}%`}
              </button>
              {installing && <button className="text-button" disabled={updatePhase !== 'downloading'} onClick={() => void cancelDownload()}>取消下载</button>}
            </> : <p>当前已是最新版本。</p>}
          </div>}
          {updateFeedback && <p ref={updateFeedbackRef} role={updateFeedback.role} className={`update-feedback ${updateFeedback.role === 'alert' ? 'inline-error' : 'muted-note'}`}>
            {updateFeedback.message}
          </p>}
        </section>
        <ModelSettings disabled={!!recovering || installing || sending} />
        <details className="attributions"><summary>照片与界面说明</summary>
          <p>行程会自动配图。查找新图时，Wikimedia 会收到城市和地点全名。坐标只在本机核对。列表和地点卡片会裁切照片，详情中可查看完整缩略图、作者和许可。</p>
          <p>西湖照片来自 Wikimedia Commons：DXR（桥畔日落）与 Tyler Valentine（西湖暮色），CC BY-SA 4.0。以裁切方式展示，不能视为特定活动的现场照片。</p><a tabIndex={0} href="https://commons.wikimedia.org/wiki/File:Sunset_over_the_Zigzag_Bridge,_West_Lake,_Hangzhou_20090909_1.jpg" target="_blank" rel="noreferrer">桥畔日落来源</a><a tabIndex={0} href="https://commons.wikimedia.org/wiki/File:West_lake_twilight.jpg" target="_blank" rel="noreferrer">西湖暮色来源</a><a tabIndex={0} href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noreferrer">CC BY-SA 4.0</a><p>界面沿用 SuperTravel-Agent README 预览风格。地图使用 OpenStreetMap 底图。启动时请求一次设备定位，仅用于显示地图，未获定位时默认显示北京。底图服务会收到可见区域的图块请求，位置不会写入行程或发送给模型。选择示例行程可查看示意地图。地点连线仅表示访问顺序，不是导航路线。</p></details>
      </div>
    </Dialog>}
    {profileClose && <Dialog title="旅行画像尚未保存" onClose={() => finishProfileClose(false)}>
      <div className="settings-content">
        <p>关闭会丢失这次的修改。之前保存的画像会保留。</p>
        <div className="dialog-actions">
          <button className="secondary-button" onClick={() => finishProfileClose(false)}>继续编辑</button>
          <button className="text-button danger-text" onClick={() => finishProfileClose(true)}>放弃修改并关闭</button>
        </div>
      </div>
    </Dialog>}
    {panel === 'history' && <Dialog title="历史旅行" onClose={() => { openingTrip.current?.abort(); setPanel(null) }}><div className="history-list">
      {recoveryOptions.length > 0 && <button className="recovery-notice" onClick={() => setPanel('settings')}>有 {recoveryOptions.length} 个会话无法读取，前往设置查看恢复选项。</button>}
      {heldInputs.current.has(null) && <button className="history-item" disabled={!ready || saving || !!recovering} onClick={() => void openHistory(null)}>
        <span className="history-icon"><Pencil size={22} /></span><span><strong>我的新旅程</strong><small>待发草稿 · 仅本窗口</small></span><ChevronRight size={18} />
      </button>}
      {history.length === 0 ? <div className="empty-state"><History size={34} /><h3>旅行，从这里留下足迹</h3><p>保存第一份行程后，下次打开就能继续。</p><button className="primary-button" disabled={!ready || saving || !!recovering} onClick={() => void persist().then(() => notify('第一份行程已保存。')).catch(error => notify(describeError(error), true))}>保存当前行程</button></div> : history.map(item => <button className="history-item" key={item.id} disabled={saving || !!recovering} onClick={() => void openHistory(item.id)}><span className="history-icon"><Map size={22} /></span><span><strong>{item.title}</strong><small>{new Date(item.updated_at).toLocaleString('zh-CN')} · 本地会话</small></span>{current?.id === item.id ? <span className="current-label">当前</span> : <ChevronRight size={18} />}</button>)}
    </div></Dialog>}
    {panel === 'new' && <Dialog title="开始一段新旅程" busy={creating} onClose={() => setPanel(null)}><div className="new-trip-content"><p>先给这段旅程取个名字。</p><label className="field-label">会话名称<input autoFocus maxLength={80} value={newTitle} onChange={event => setNewTitle(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') void newConversation() }} /></label><p className="muted-note">创建空白会话，再告诉旅伴国内目的地、1～7 天行程和你的偏好。</p><button className="primary-button" disabled={!ready || creating || !newTitle.trim() || saving || !!recovering || applying || !!locating} onClick={() => void newConversation()}><Plus size={17} />创建本地会话</button></div></Dialog>}
    {panel === 'edit' && day && <Dialog className={routeAction || transportAction?.rail ? 'dialog--route-comparison' : ''} title={transportAction?.rail ? '往返交通' : placePicker?.lodging ? '安排住宿' : placePicker ? placePicker.activity ? '替换地点' : '新增地点' : activityAction ? activityAction.kind === 'move' ? '移动活动' : '删除活动' : transportAction ? (transportAction.leg ? '本段交通方式' : '整程交通方式') : routeAction ? '比较公交方案' : '编辑当天行程'} onClose={() => { if (placePicker || activityAction || transportAction || routeAction) closeEditorAction(); else setPanel(null) }} wide busy={applying || !!locating || preparingPlace || placeSaving}><div className="edit-content">
      {transportAction?.rail ? <>{editorRecovery}<RailEditor trip={trip!} days={days} conversation={transportAction.conversation} blocked={needsReload}
        onCancel={closeEditorAction} onConflict={error => showRevisionConflict(error, transportAction.conversation, true)}
        onSave={edit => saveDraftChange(transportAction.conversation, () => selectTrains(transportAction.conversation, edit), '往返交通已更新到草稿，请核对时间后应用修改。')} /></>
        : placePicker?.lodging ? <>{editorRecovery}<LodgingEditor trip={trip!} nights={nights} conversation={placePicker.conversation} blocked={needsReload}
        onCancel={closeEditorAction} onConflict={error => showRevisionConflict(error, placePicker.conversation, true)}
        onSave={edit => saveDraftChange(placePicker.conversation, () => setTripLodging(placePicker.conversation, edit), '住宿已更新到草稿，应用修改后生效。')} /></>
        : placePicker ? <PlacePicker conversation={placePicker.conversation} day={placePicker.day} destination={trip!.destination} activity={placePicker.activity}
          preparationCount={placePicker.activity && linkedPreparationCount(workspace, placePicker.activity.id)}
          restore={placePicker.restore} initialTime={placePicker.initialTime} onSelect={savePlaceSelection} onCancel={closeEditorAction} />
        : activityAction ? <>
          {activityAction.kind === 'delete' && <PreparationImpact data={workspace} activityId={activityAction.activity.id} />}
          <ActivityAction kind={activityAction.kind} conversation={activityAction.conversation} activity={activityAction.activity} days={days} initialTargetIndex={activityAction.initialTargetIndex} initialTargetDay={activityAction.initialTargetDay} onSave={saveActivityAction} onPark={() => parkActivity(activityAction.activity)} onCancel={closeEditorAction} />
        </>
        : transportAction ? <>{editorRecovery}<TripTransport days={days} currentMode={trip!.transportMode ?? 'walking'} leg={transportAction.leg} lodging={stay} blocked={needsReload} onSave={saveTransport} onConflict={error => showRevisionConflict(error, transportAction.conversation, true)} onCancel={closeEditorAction} /></>
        : routeAction ? <>{editorRecovery}<RouteComparison {...routeAction} blocked={needsReload} onSave={saveRouteSelection} onConflict={(error, selected) => showRevisionConflict(error, routeAction.conversation, selected)} onCancel={closeEditorAction} /></> : <>
      {!selectingRouteDay && !bookingEditor && editorRecovery}
      <div className="edit-notice"><Pencil size={17} /><span>正在编辑草稿。点击“应用修改”后才会替换已保存行程。</span></div>
      {trip && <p className="muted-note" id="activity-drag-help">拖动手柄调整当天顺序，或拖到其他日期标签；松开后确认日期、位置和时间，也可用移动按钮或键盘操作。</p>}
      {activityDrag.drag?.moving && <div className="activity-drag-preview" aria-hidden="true" style={{ left: Math.min(activityDrag.drag.x + 14, window.innerWidth - 230), top: Math.min(activityDrag.drag.y + 14, window.innerHeight - 58) }}><GripVertical size={16} /><span>{day.activities.find(item => item.id === activityDrag.drag!.activityId)?.title}<small>{activityDrag.drag.targetDay !== undefined ? `移到第 ${activityDrag.drag.targetDay} 天 · 松开后确认` : activityDrag.drag.beforeId === undefined ? '移到活动或日期标签 · Esc 取消' : '松开后确认位置和时间'}</small></span></div>}
      <fieldset ref={activityDrag.listRef} className="editor-form" disabled={needsReload || applying || !!locating || agentWorking || preparingPlace} aria-busy={applying || !!locating || preparingPlace}>
        {trip && <div className="field-label"><label htmlFor="departure-date">出发日期（北京时间，选填）</label>
          <input id="departure-date" placeholder="YYYY-MM-DD" value={invalidInputs.departureDate ?? trip.departureDate ?? ''} onChange={event => editDepartureDate(event.target.value)}
            aria-invalid={invalidInputs.departureDate !== undefined || undefined} aria-describedby={invalidInputs.departureDate !== undefined ? 'departure-date-error' : undefined} />
          {invalidInputs.departureDate !== undefined && <p id="departure-date-error" className="inline-error" role="alert">请填写有效的公历日期，例如 2028-02-29，或留空。</p>}
        </div>}
        {preparationButton}
        {trip && <div className="editor-transport"><div><strong>整程交通方式：{transportModes[trip.transportMode ?? 'walking']}</strong><p>跟随整程的路段使用此方式</p></div><button id="change-trip-transport" type="button" className="secondary-button" disabled={!ready || hasInvalidInput} onClick={() => void openTransportAction()}>切换交通方式</button></div>}
        {trip && <div className="editor-transport">
          <div><strong>往返交通</strong><p>{trip.rail ? [...trip.rail.outbound, ...trip.rail.inbound].map(leg => leg.number).join(' / ') + ' · 接驳各预留 ' + trip.rail.bufferMinutes + ' 分钟' : '查询列车、航班或城际大巴，去程和返程可分开选'}</p></div>
          <button id="edit-trains" type="button" className="secondary-button" disabled={!ready || hasInvalidInput || sending} onClick={() => void openTransportAction({ kind: 'rail' })}>{trip.rail ? '修改往返交通' : '查询往返交通'}</button>
        </div>}
        {trip && nights > 0 && <div className="editor-transport editor-lodging">
          <div><strong>{stay ? '住宿 · ' + stay.place.name : '安排住宿'}</strong>
            <p>{stayDates(trip, nights)}{stay && (stay.nightlyCost ? ' · 合计 ' + formatCost(stay.nightlyCost.amountFen * nights) : ' · 房费待确认')}</p>
          </div>
          <button id="edit-lodging" type="button" className="secondary-button" disabled={!ready || hasInvalidInput} onClick={() => void openPlacePicker({ lodging: true })}>{stay ? '修改住宿' : '选择住宿'}</button>
        </div>}
        <div className="editor-day-tabs">{days.map(item => <button key={item.day} data-drop-day={item.day === day.day ? undefined : item.day} className={`${day.day === item.day ? 'selected' : ''}${activityDrag.drag?.targetDay === item.day ? ' editor-day-drop-target' : ''}`} onClick={() => selectDay(item.day)}>第 {item.day} 天</button>)}</div>
        {trip && <button id="select-day-route" type="button" className="secondary-button" disabled={!ready || hasInvalidInput || sending} onClick={() => void openTransportAction({ kind: 'day' })}>选择可调整活动</button>}
        {trip && <div className="editor-place-toolbar"><span>选择真实地点，补充当天安排。</span><button id="add-trip-place" type="button" className="secondary-button" disabled={!ready || day.activities.length >= 8 || hasInvalidInput} onClick={() => void openPlacePicker()}>{preparingPlace ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}新增地点</button></div>}
        {trip && day.activities.length >= 8 && <p className="muted-note">当天已有 8 项活动，可替换现有地点。</p>}
        {!editError.activityId && editorError}
        {hasInvalidInput && invalidInputs.departureDate === undefined && !day.activities.some(activity => invalidInputs['time:' + activity.id] !== undefined || invalidInputs['cost:' + activity.id] !== undefined) && <p className="inline-error" role="alert">其他日期还有未保存的时间或费用，请返回对应日期修正后再应用。</p>}
        {day.activities.length === 0 && <div className="editor-empty-day"><h3>自由安排</h3><p>这一天暂时留白，点击“新增地点”继续安排。</p></div>}
        {day.activities.map((activity, index) => <div data-activity-id={activity.id} className={`editor-activity${activityDrag.drag?.activityId === activity.id ? ' editor-activity--dragging' : ''}${activityDrag.drag?.beforeId === activity.id ? ' editor-activity--drop-before' : ''}${activityDrag.drag?.beforeId === null && activityDrag.drag.targetDay === undefined && index === day.activities.length - 1 ? ' editor-activity--drop-after' : ''}`} key={activity.id}>
          <span className="editor-number">{index + 1}</span>
          <div className="editor-fields">
            <div className="editor-inline"><label className="field-label">时间<input id={'time-' + activity.id} type={trip ? 'text' : 'time'} placeholder="HH:mm" value={invalidInputs['time:' + activity.id] ?? activity.time} aria-invalid={invalidInputs['time:' + activity.id] !== undefined || undefined} aria-describedby={invalidInputs['time:' + activity.id] !== undefined ? 'time-error-' + activity.id : undefined} onChange={event => editActivityTime(activity, event.target.value)} /></label><label className="field-label name-field">地点<input maxLength={60} value={activity.title} onChange={event => editActivity(activity.id, { title: event.target.value })} /></label></div>
            {invalidInputs['time:' + activity.id] !== undefined && <p className="inline-error editor-time-error" id={'time-error-' + activity.id} role="alert">请按 15 分钟填写时间，例如 09:30。已保存的时间为 {activity.time}。</p>}
            {editError.activityId === activity.id && editorError}
            {trip && <div className="field-label duration-field"><label htmlFor={'duration-' + activity.id}>停留时长</label><select id={'duration-' + activity.id} value={activityMinutes(activity, 60)} onChange={event => editActivity(activity.id, { duration: '约 ' + event.target.value + ' 分钟' })}>{Array.from(new Set([activityMinutes(activity, 60), ...Array.from({ length: 48 }, (_, index) => (index + 1) * 15)])).sort((a, b) => a - b).map(minutes => <option key={minutes} value={minutes}>{minutes} 分钟{minutes % 15 ? '（原值）' : ''}</option>)}</select></div>}
            {trip && <label className="preference-enabled"><input type="checkbox" checked={!!activity.fixedStart} onChange={event => editActivity(activity.id, { fixedStart: event.target.checked })} />预约固定</label>}
            {trip && <div className="booking-tickets">
              {ticketsFor(activity).map(item => <button key={item.id} type="button" className="text-button" disabled={!ready || hasInvalidInput} aria-haspopup="dialog" onClick={event => openBookingEditor(event.currentTarget, activity, item)}>
                {item.name} · {reminderLabel(item, day, trip.departureDate)}
              </button>)}
              <button type="button" className="text-button" disabled={!activity.place || !ready || hasInvalidInput} aria-haspopup="dialog" onClick={event => openBookingEditor(event.currentTarget, activity)}>添加订票待办</button>
            </div>}
            {trip && <div className="editor-location"><span>{activity.place ? activity.place.address || '已定位' : '地点名称已改，请重新定位。'}</span><div className="editor-place-actions"><button id={'replace-trip-place-' + activity.id} type="button" className="text-button" disabled={!ready || hasInvalidInput} onClick={() => void openPlacePicker({ activity })}>替换地点</button><button type="button" className="text-button" disabled={!activity.title.trim() || !ready} onClick={() => void locateActivity(activity)}>{locating === activity.id ? '定位中…' : '重新定位'}</button></div></div>}
            {trip && linkedPreparationCount(workspace, activity.id) > 0 && <p className="muted-note">重新定位到其他地点时，准备事项会保留并暂停提醒。要一并转移，请用「替换地点」。</p>}
            {trip && <><TripLeg previous={day.activities[index - 1]} activity={activity} mode={trip.transportMode ?? 'walking'} onEditMode={index > 0 ? () => void openTransportAction({ kind: 'mode', previous: day.activities[index - 1]!, activity }) : undefined}
              onCompare={index > 0 && legTransportMode(activity, trip.transportMode) === 'transit' ? () => void openTransportAction({ kind: 'compare', previous: day.activities[index - 1]!, activity }) : undefined} actionsDisabled={!ready || preparingPlace || hasInvalidInput || sending || !activity.place || !day.activities[index - 1]?.place} />
              <ActivityCostInput id={'cost-' + activity.id} amountFen={activity.cost?.amountFen} invalid={invalidInputs['cost:' + activity.id]}
                onInvalid={value => setInvalidInput('cost:' + activity.id, value)} onSave={amountFen => {
                  setInvalidInput('cost:' + activity.id)
                  editActivity(activity.id, { cost: amountFen === null ? null : { amountFen, currency: 'CNY', source: 'user' } })
                }} /></>}
            <div className="field-label"><label htmlFor={`notes-${activity.id}`}>备注</label><textarea id={`notes-${activity.id}`} rows={2} maxLength={500} value={activity.description} onChange={event => editActivity(activity.id, { description: event.target.value })} /></div>
            {trip && <div className="editor-activity-actions"><button id={'park-trip-activity-' + activity.id} type="button" className="text-button" disabled={!ready || hasInvalidInput} onClick={() => void parkActivity(activity).catch(error => setPlaceError(describeError(error)))}><BookmarkPlus size={15} />暂时不去，移入候选</button><button id={'move-trip-activity-' + activity.id} type="button" className="text-button" disabled={!ready || hasInvalidInput} onClick={() => void openActivityAction('move', activity)}><ArrowRight size={15} />移动活动</button><button id={'delete-trip-activity-' + activity.id} type="button" className="text-button danger-text" disabled={!ready || hasInvalidInput} onClick={() => void openActivityAction('delete', activity)}><Trash2 size={15} />删除活动</button></div>}
          </div>
          <div className="reorder-buttons">{trip && <button id={'drag-trip-activity-' + activity.id} type="button" className="icon-button activity-drag-handle" aria-label={`拖动${activity.title}`} aria-describedby="activity-drag-help" title="拖动调整当天顺序或移到其他日期；按 Enter 或空格打开移动表单" disabled={dragDisabled} onPointerDown={event => activityDrag.start(event, activity.id)} onClick={event => { event.preventDefault(); if (event.detail === 0) void openActivityAction('move', activity, { focusId: 'drag-trip-activity-' + activity.id }) }}><GripVertical size={18} /></button>}<button className="icon-button" aria-label={`上移${activity.title}`} disabled={index === 0} onClick={() => moveActivity(activity.id, -1)}><ArrowUp size={16} /></button><button className="icon-button" aria-label={`下移${activity.title}`} disabled={index === day.activities.length - 1} onClick={() => moveActivity(activity.id, 1)}><ArrowDown size={16} /></button></div>
        </div>)}
        <p className="muted-note">{trip ? '改地点后需重新定位，费用可留空；应用时核查新接驳路线。查不到的耗时会标为未知，请自行确认。' : '当前编辑的是示例行程，地点位置不作为真实旅行依据。'}</p>
        {conflictNotice}
        {bookingPreview}
        <div className="dialog-actions"><button className="text-button" onClick={() => void discardDraft()}>放弃修改</button><button className="primary-button" disabled={!ready || !!recovering || !!routeConflict || hasInvalidInput} onClick={() => void applyDraft()}><Check size={17} />{applying ? '正在核查并应用…' : '应用修改'}</button></div>
      </fieldset></>}
    </div></Dialog>}
    {(panel === 'edit' || panel === 'detail') && bookingEditor && <BookingEditor {...bookingEditor} day={days.find(d => d.activities.some(a => a.id === bookingEditor.activity.id))} recovery={editorRecovery} departureDate={trip?.departureDate} onSave={saveBooking} onClose={() => setBookingEditor(null)} />}
    {panel === 'edit' && selectingRouteDay && day && current && <DayRouteSelection key={current.id + ':' + current.revision + ':' + day.day}
      day={day} conversation={current} recovery={editorRecovery} saving={placeSaving} onConflict={error => showRevisionConflict(error, current, true)} onClose={closeEditorAction}
      onSave={(option, matches) => saveDraftChange(current, () => selectDayRoute(current, option), '省时路线已保存到草稿，核对后可应用修改。', matches)} />}
    {panel === 'candidates' && <Dialog title={placePicker ? '搜索加入候选' : candidateAction ? candidateAction.kind === 'insert' ? '安排候选' : '删除候选' : '候选池'} onClose={() => { if (placePicker || candidateAction) closeEditorAction(); else setPanel(null) }} wide busy={applying || preparingPlace || placeSaving}><div className="candidate-content">
      {candidateAction?.kind === 'delete' && <PreparationImpact data={workspace} activityId={candidateAction.candidate.id} />}
      {placePicker ? <PlacePicker candidate conversation={placePicker.conversation} day={placePicker.day} destination={trip!.destination} initialTime={placePicker.initialTime} onSelect={savePlaceSelection} onCancel={closeEditorAction} /> : candidateAction ? <CandidateAction kind={candidateAction.kind} conversation={candidateAction.conversation} candidate={candidateAction.candidate} days={days} selectedDay={workspace.selectedDay} onSave={saveCandidateAction} onCancel={closeEditorAction} /> : <>
        <div className="candidate-version" role="status">{hasDraft ? '正在查看候选草稿 · 应用后更新正式候选池' : '正式候选池'} · {candidates.length} 个地点</div>
        <CandidatePool candidates={candidates} favorites={workspace.favorites} focusedId={focusedCandidate} disabled={!ready || !trip || agentWorking || sending || applying || preparingPlace || hasInvalidInput} onSearch={() => void openCandidateFlow('search')} onArrange={candidate => void openCandidateFlow('insert', candidate)} onDelete={candidate => void openCandidateFlow('delete', candidate)} onFavorite={favorite} />
        {!trip && <p className="muted-note">生成真实行程后，可以搜索候选并检查可插入时段。</p>}
        {agentWorking && <p className="muted-note">请等待任务结束或先取消任务，再修改候选。</p>}
        {hasInvalidInput && <p className="inline-error" role="alert">日程中还有未保存的输入，请返回编辑修正后再操作候选。</p>}
        {preparingPlace && <p className="activity-impact-status" role="status"><LoaderCircle size={17} className="spin" />正在保存当前修改…</p>}
        {placeError && <p className="inline-error" role="alert">{placeError}</p>}
        {hasDraft && <><p className="muted-note">应用或放弃会同时处理日程与候选草稿。</p>{conflictNotice}<div className="dialog-actions"><button className="text-button" disabled={applying || preparingPlace || agentWorking || sending} onClick={() => void discardDraft()}>放弃修改</button><button className="primary-button" disabled={!ready || applying || preparingPlace || agentWorking || sending || !!routeConflict || hasInvalidInput} onClick={() => void applyDraft()}><Check size={17} />{applying ? '正在核查并应用…' : '应用修改'}</button></div></>}
      </>}
    </div></Dialog>}
    {panel === 'photos' && <Dialog title="旅行中的片刻" onClose={() => setPanel(null)} wide><div className="photo-gallery"><figure><Photo /><figcaption>西湖桥畔的日落 · DXR</figcaption></figure><figure><Photo src={PHOTO_TWO} /><figcaption>西湖暮色 · Tyler Valentine</figcaption></figure><p>西湖风景参考，不代表当前行程的地点或实时实拍。授权及来源见“设置与更新”。</p></div></Dialog>}
    {panel === 'favorites' && <Dialog title="收藏的地点" onClose={() => setPanel(null)}><div className="favorites-list">{favoriteActivities.length === 0 ? <div className="empty-state"><Heart size={34} /><h3>把心动的地方留下</h3><p>点击地点卡片上的爱心，收藏你想去的地方。</p></div> : favoriteActivities.map(activity => <button className="favorite-item" key={activity.id} onClick={() => { const targetDay = days.find(item => item.activities.some(candidate => candidate.id === activity.id)); if (targetDay) { selectDay(targetDay.day); openDetail(activity.id, 'trip') } else { setFocusedCandidate(activity.id); setPlaceError(''); setPanel('candidates') } }}><MapPin size={21} /><span><strong>{activity.title}</strong><small>{candidates.some(candidate => candidate.id === activity.id) ? '候选 · ' : ''}{activity.description}</small></span><ChevronRight size={17} /></button>)}</div></Dialog>}
    {(panel === 'detail' || fromDetail) && selectedActivity && <Dialog key={JSON.stringify([current?.id, visitDay?.day, selectedActivity.id, selectedActivity.place?.id])} title={selectedActivity.title} className="place-detail"
      suspended={fromDetail} onClose={closeDetail}
      action={isExample || isLocated(selectedActivity) ? <button className="secondary-button" onClick={showDetailMap}><MapPinned size={17} />在地图查看</button> : null}>
      <div className="detail-content">{isExample && <Photo />}<p>{selectedActivity.description}</p><dl><div><dt>建议时间</dt><dd>{selectedActivity.time}</dd></div><div><dt>预计停留</dt><dd>{selectedActivity.duration}</dd></div>{selectedActivity.place && <div><dt>地点地址</dt><dd>{selectedActivity.place.address || '服务未提供地址'}</dd></div>}<div><dt>信息状态</dt><dd>{isExample ? '示例 · 实际开放与预约待确认' : selectedActivity.place ? isLocated(selectedActivity) ? '已定位 · 未查询实时余票' : '坐标待核实' : '地点已改，等待重新定位'}</dd></div></dl>
      {trip && !isLocated(selectedActivity) && <p className="muted-note">此活动暂无可用坐标，地图无法标记。可在编辑行程中重新定位。</p>}
      {trip && selectedActivity.place && visitDay && <>
        <PlacePhotos key={JSON.stringify([current?.id, hasDraft, visitDay.day, selectedActivity.id, trip.destination, selectedActivity.place])}
          city={trip.destination} place={selectedActivity.place} {...photoFor(selectedActivity.place)} />
        <BookingGuide city={trip.destination} activity={selectedActivity} date={visitDate(visitDay.day, trip.departureDate) || undefined}
          saved={(workspace.draftBookingGuides ?? workspace.bookingGuides)?.[selectedActivity.id]}
          disabled={!ready || agentWorking || sending || applying || !!locating || hasInvalidInput || needsReload}
          onAdd={suggestion => setBookingEditor({ id: crypto.randomUUID(), activity: selectedActivity, suggestion })} />
        {ticketsFor(selectedActivity).map(item => <p key={item.id}>我的订票待办 · {item.name} · {reminderLabel(item, visitDay, trip.departureDate)}
          {workspace.draftBookingActions?.some(edit => edit.id === item.id) && ' · 草稿，应用后生效'}</p>)}
        {!bookingEditor && editorRecovery}
      </>}
      <p className="muted-note">{isExample ? '照片为西湖风景参考，地图位置仅供界面演示，不作为导航或预订依据。' : '时间安排为旅行建议。地图用于查看地点，出行前请确认开放、预约和交通情况。'}</p><button className="secondary-button" onClick={() => favorite(selectedActivity.id)}><Heart size={17} />{workspace.favorites.includes(selectedActivity.id) ? '取消收藏' : '收藏这个地方'}</button></div></Dialog>}
  </div></ReactActivity>
    {replay === 'waiting' && <Dialog title="正在等待行程保存" onClose={() => setReplay(null)}>
      <p className="edit-content">保存成功后打开示例。关闭此窗口可留在工作台。</p>
    </Dialog>}
    {replay === 'playing' && <Replay ready={ready} creating={creating} onCreate={newConversation} onExit={() => setReplay(current ? 'checking' : null)} />}
    {(replay === 'checking' || replay === 'closing') && <Dialog title="返回工作台" onClose={() => setReplay(null)} busy>
      <p className="edit-content" role="status">{replay === 'checking' ? '正在核对行程版本…' : '正在保存行程…'}</p>
    </Dialog>}
    {replay === 'conflict' && <Dialog title="核对行程版本" onClose={() => setReplay(null)}>
      <div className="edit-content">{editorRecovery}</div>
    </Dialog>}
  </>
}
