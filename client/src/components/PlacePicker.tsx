import { useEffect, useRef, useState } from 'react'
import { Check, LoaderCircle, MapPin, Search } from 'lucide-react'
import { getTravelPreferences, searchTripPlaces } from '../api'
import { activityMinutes } from '../tripDetails'
import type { Activity, BookingDraftChange, ConversationSummary, PlaceCategory, PlaceSelection, PlaceSearchResult } from '../types'

type Props = {
  candidate?: boolean
  conversation: ConversationSummary
  day: number
  destination: string
  activity?: Activity
  preparationCount?: number
  restore?: BookingDraftChange
  initialTime: string
  onSelect: (selection: PlaceSelection) => Promise<void>
  onCancel: () => void
}

type SearchProps = {
  conversation: ConversationSummary
  initialQuery?: string
  lodging?: boolean
  restore?: BookingDraftChange
  disabled: boolean
  onChange: (place?: PlaceSearchResult) => void
  onConflict?: (error: unknown) => void
}

export function PlaceSearch({ conversation, initialQuery, restore, lodging, disabled, onChange, onConflict }: SearchProps) {
  const [query, setQuery] = useState(initialQuery ?? '')
  const [lodgingHint, setLodgingHint] = useState('')
  const queryRef = useRef<HTMLInputElement>(null)
  const [category, setCategory] = useState<PlaceCategory | ''>('')
  const [results, setResults] = useState<PlaceSearchResult[]>([])
  const [selected, setSelected] = useState('')
  const [searched, setSearched] = useState(false)
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState('')
  const requestRef = useRef<AbortController | null>(null)

  useEffect(() => () => requestRef.current?.abort(), [])
  useEffect(() => {
    if (!lodging) return
    const request = new AbortController()
    setLodgingHint('')
    getTravelPreferences(request.signal).then(({ preferences, error }) => {
      if (!request.signal.aborted && !error && preferences.enabled && preferences.lodgingPreference) {
        setLodgingHint(preferences.lodgingPreference)
      }
    }).catch(() => {}) // 画像不可用时仍可手动搜索。
    return () => request.abort()
  }, [lodging, conversation.id])

  function invalidateResults() {
    requestRef.current?.abort()
    requestRef.current = null
    setResults([]); setSelected(''); setSearched(false); setSearching(false); setError(''); onChange()
  }

  async function search() {
    if (query.trim().length < 2 || disabled) return
    invalidateResults()
    const controller = new AbortController()
    requestRef.current = controller
    setSearching(true)
    try {
      const response = await searchTripPlaces(conversation, query.trim(), lodging ? '住宿' : category || null, controller.signal, restore?.id)
      if (controller.signal.aborted || requestRef.current !== controller) return
      if (response.revision !== conversation.revision) throw new Error('草稿已变化，请返回编辑后重新搜索。')
      setResults(response.results); setSearched(true)
    } catch (reason) {
      if (!controller.signal.aborted && requestRef.current === controller) {
        onConflict?.(reason)
        setError(reason instanceof Error ? reason.message : '搜索没有完成，请重试。')
      }
    } finally {
      if (!controller.signal.aborted && requestRef.current === controller) setSearching(false)
    }
  }

  return <>
    <form onSubmit={event => { event.preventDefault(); void search() }}>
      <fieldset className="place-picker-fields" disabled={disabled}>
        <div className="place-search-row">
          <label className="field-label place-query">{lodging ? '搜索住宿' : '搜索地点'}<input ref={queryRef} autoFocus required minLength={2} maxLength={100} value={query} placeholder="输入至少两个字的名称或地址" onChange={event => { invalidateResults(); setQuery(event.target.value) }} onKeyDown={event => { if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault() }} /></label>
          {!lodging && <div className="field-label"><label htmlFor="place-picker-category">检索类别</label><select id="place-picker-category" value={category} onChange={event => { invalidateResults(); setCategory(event.target.value as PlaceCategory | '') }}><option value="">不限</option><option value="景点">景点</option><option value="餐饮">餐饮</option><option value="购物">购物</option></select></div>}
          <button className="secondary-button" type="submit" disabled={query.trim().length < 2 || searching}>{searching ? <LoaderCircle size={17} className="spin" /> : <Search size={17} />}{searching ? '搜索中…' : '搜索'}</button>
        </div>
        {lodging && lodgingHint && <button type="button" className="text-button" disabled={!!query || searching}
          onClick={() => { setQuery(lodgingHint); queryRef.current?.focus() }}>填入住宿偏好 {lodgingHint}</button>}
        <p className="muted-note">{lodging ? '输入酒店、民宿名称或想住的区域。请核对地址和门店，地图结果不含房价和空房信息。' : '类别用于补充搜索关键词，请根据名称和地址选择地点。'}</p>
      </fieldset>
    </form>
    {error && !disabled ? <p className="inline-error" role="alert">{error}</p> : <div className="place-search-status" role="status" aria-live="polite">
      {searching ? '正在查询真实地点…' : searched ? results.length ? '找到 ' + results.length + ' 个地点，请选择一个。' : '没有找到地点，请换个名称或补充地址后搜索。' : '搜索结果会显示名称、地址和地图供应商。'}
    </div>}
    {results.length > 0 && <fieldset className="place-results" disabled={disabled} aria-label="搜索结果">
      <legend className="sr-only">选择真实地点</legend>
      {results.map(result => <label className={'place-result ' + (selected === result.selection_id ? 'is-selected' : '')} key={result.selection_id}>
        <input type="radio" name="trip-place" value={result.selection_id} checked={selected === result.selection_id} onChange={() => { setSelected(result.selection_id); onChange(result) }} />
        <MapPin size={19} aria-hidden="true" />
        <span><strong>{result.name}</strong><small>{result.address || '服务未提供地址'}</small><span className="place-provider">{result.provider === 'baidu' ? '百度地图' : '高德地图'}</span></span>
      </label>)}
    </fieldset>}
  </>
}

export function PlacePicker({ candidate = false, conversation, day, destination, activity, preparationCount = 0, restore, initialTime, onSelect, onCancel }: Props) {
  const [selected, setSelected] = useState('')
  const [inheritPreparations, setInheritPreparations] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [time, setTime] = useState(activity?.time ?? initialTime)
  const originalDuration = String(activityMinutes(activity, 60))
  const [duration, setDuration] = useState(originalDuration)
  const [description, setDescription] = useState(activity?.description ?? '')
  const savingRef = useRef(false)

  async function save() {
    if (savingRef.current || !selected) return
    const minutes = Number(duration)
    if (!candidate && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || (time !== (restore?.visit.time ?? activity?.time) && Number(time.slice(3)) % 15 !== 0))) {
      setError('开始时间请按 15 分钟设置，例如 09:00、09:15。'); return
    }
    if (!Number.isInteger(minutes) || minutes < 15 || minutes > 720 || (duration !== originalDuration && minutes % 15 !== 0)) {
      setError('停留时长请填写 15～720 分钟，并按 15 分钟递增。'); return
    }
    savingRef.current = true; setSaving(true); setError('')
    try {
      await onSelect({ selection_id: selected, day, activity_id: activity?.id ?? null, time, duration_minutes: minutes, description,
        ...(inheritPreparations ? { inherit_preparations: true } : {}) })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '草稿没有保存，请重试。')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return <div className="place-picker">
    <p className="place-picker-context">{candidate ? destination + ' · 加入候选，暂不排期' : '第 ' + day + ' 天 · ' + destination + (activity ? ' · 替换“' + activity.title + '”' : ' · 新增活动')}</p>
    <PlaceSearch conversation={conversation} restore={restore} initialQuery={restore?.visit.placeName ?? activity?.title} disabled={saving}
      onChange={place => { setSelected(place?.selection_id ?? ''); setInheritPreparations(false); setError('') }} />
    <form onSubmit={event => { event.preventDefault(); void save() }} noValidate>
      <fieldset className="place-picker-fields place-schedule" disabled={saving}>
        <div className="place-timing-fields">
          {!candidate && <label className="field-label">开始时间<input type="time" required step={900} value={time} onChange={event => setTime(event.target.value)} /></label>}
          <label className="field-label">停留时长（分钟）<input type="number" required min={15} max={720} step={15} value={duration} onChange={event => setDuration(event.target.value)} /></label>
        </div>
        <div className="field-label"><label htmlFor="place-picker-notes">活动备注</label><textarea id="place-picker-notes" rows={2} maxLength={500} value={description} onChange={event => setDescription(event.target.value)} placeholder="可选，写下这次活动的安排" /></div>
        {selected && preparationCount > 0 && <div className="preparation-impact">
          <p>原活动关联了 {preparationCount} 项准备事项。换到其他地点时，默认保留事项并暂停提醒，可在清单里重新关联。</p>
          <label className="preference-enabled"><input type="checkbox" checked={inheritPreparations} onChange={event => setInheritPreparations(event.target.checked)} />将这些准备事项转到新地点，提醒随新安排调整</label>
        </div>}
        <p className="muted-note">{candidate ? '候选暂不占用行程时间，也不计入行程费用。应用修改后保存到正式候选池。' : <>新设时间按 15 分钟递增。{activity ? '更换为其他地点后，原费用将清空；未改动的备注会保留。' : '新增活动的费用先标为未知。'}保存到草稿后，仍需应用修改才会更新正式行程。</>}</p>
        {error && <p className="inline-error" role="alert">{error}</p>}
        <div className="dialog-actions"><button type="button" className="text-button" onClick={onCancel}>{candidate ? '返回候选池' : '返回编辑'}</button><button type="submit" className="primary-button" disabled={!selected}>{saving ? <LoaderCircle size={17} className="spin" /> : <Check size={17} />}{saving ? '正在保存…' : candidate ? '加入候选草稿' : '保存到草稿'}</button></div>
      </fieldset>
    </form>
  </div>
}
