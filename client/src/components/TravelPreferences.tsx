import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ApiError, getTravelPreferences, saveTravelPreferences } from '../api'
import { Dialog } from './Dialog'
import { transportModes } from '../tripDetails'
import { preferenceOptions, type PreferenceChoice, type TravelPreferences as Preferences, type TravelPreferencesResponse } from '../types'

const defaults: Preferences = {
  schema: 1, enabled: false, budgetAmountFen: null, budgetTier: null, pace: null, dietaryNotes: '', companionMode: null,
  homeCity: '', interests: [], travelStyles: [], preferredTransport: null, lodgingPreference: null, avoidItems: [], accessibilityNeeds: [],
}
const paceLabels = { relaxed: '慢节奏', balanced: '适中', packed: '紧凑' }
const companionLabels = { solo: '独自', couple: '伴侣同行', family: '亲子', friends: '朋友同行', seniors: '带老人', business: '商务' }
const dietarySuggestions = ['清淡', '辣', '素食', '清真', '海鲜', '咖啡甜品']
const describeError = (reason: unknown) => reason instanceof Error ? reason.message : '操作没有完成，请重试。'

function parseBudget(input: string) {
  const value = input.trim()
  if (!value) return null
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return undefined
  const [yuan, cents = ''] = value.split('.')
  const amount = Number(yuan) * 100 + Number(cents.padEnd(2, '0'))
  return amount <= 100000000 ? amount : undefined
}

function sameProfile(a: Preferences, b: Preferences) {
  const sameList = (x: string[], y: string[]) => x.length === y.length && x.every((item, i) => item === y[i])
  return a.enabled === b.enabled && a.budgetAmountFen === b.budgetAmountFen && a.budgetTier === b.budgetTier
    && a.pace === b.pace && a.dietaryNotes === b.dietaryNotes && a.companionMode === b.companionMode
    && a.homeCity === b.homeCity && a.preferredTransport === b.preferredTransport && a.lodgingPreference === b.lodgingPreference
    && sameList(a.interests, b.interests) && sameList(a.travelStyles, b.travelStyles) && sameList(a.avoidItems, b.avoidItems)
    && sameList(a.accessibilityNeeds, b.accessibilityNeeds)
}

function preferenceValues(p: Preferences) {
  const values = []
  if (p.budgetAmountFen !== null) values.push('全程预算 ' + p.budgetAmountFen / 100 + ' 元')
  else if (p.budgetTier) values.push('消费档次 ' + p.budgetTier)
  if (p.pace) values.push('节奏 ' + paceLabels[p.pace])
  if (p.companionMode) values.push('同行方式 ' + companionLabels[p.companionMode])
  if (p.dietaryNotes.trim()) values.push('饮食偏好 ' + p.dietaryNotes.trim().replace(/[\r\n]+/g, ' '))
  if (p.interests.length) values.push('旅行兴趣 ' + p.interests.join('、'))
  if (p.travelStyles.length) values.push('旅行风格 ' + p.travelStyles.join('、'))
  if (p.preferredTransport) values.push('市内交通 ' + transportModes[p.preferredTransport])
  if (p.avoidItems.length) values.push('避免项 ' + p.avoidItems.join('、'))
  return values
}

function PreferenceGroup<T extends string>({ label, options, selected, onChange }: {
  label: string; options: readonly T[]; selected: T[]; onChange: (values: T[]) => void
}) {
  return <fieldset className="preference-group">
    <legend>{label}</legend>
    <div className="preference-tags">{options.map(item => (
      <label key={item}>
        <input type="checkbox" checked={selected.includes(item)} onChange={event => {
          onChange(options.filter(value => value === item ? event.target.checked : selected.includes(value)))
        }} />
        {item}
      </label>
    ))}</div>
  </fieldset>
}

async function readProfile(signal: AbortSignal) {
  const result = await getTravelPreferences(signal)
  const p = result?.preferences
  if (!p || result.revision === undefined || p.budgetTier === undefined || typeof p.homeCity !== 'string'
    || p.preferredTransport === undefined || p.lodgingPreference === undefined
    || ![p.interests, p.travelStyles, p.avoidItems, p.accessibilityNeeds].every(Array.isArray)) {
    throw new Error('请重新连接最新的本地服务，再打开设置。')
  }
  return result
}

// 保存的回执丢失时只核对磁盘上的结果，不能再发一次写请求。
async function saveOrVerify(next: Preferences, revision: string, repair: boolean, signal: AbortSignal) {
  try {
    const saved = await saveTravelPreferences(next, revision, repair, signal)
    if (!saved?.revision || saved.revision === 'missing' || saved.error || !sameProfile(saved.preferences, next)) throw new Error('保存回执不完整。')
    return saved
  } catch (reason) {
    if (signal.aborted || (reason instanceof ApiError && (reason.status < 500 || reason.code))) throw reason
    const latest = await readProfile(signal).catch(() => null)
    if (!latest?.revision) throw new ApiError('暂时无法确认是否保存，请重新读取后核对。', 409)
    if (!latest.error && latest.revision !== 'missing' && sameProfile(latest.preferences, next)) return latest
    if (latest.revision === revision) throw new Error('保存未完成，原画像未变。')
    throw new ApiError('旅行画像已更改，请重新读取后核对。', 409)
  }
}

export type ProfileState = 'clean' | 'dirty' | 'saving'
type Confirmation = 'clear' | 'reload' | 'repair' | 'budget'
const prompts = {
  budget: { text: '切换预算方式会清空原来填写的金额或档次。保存画像后生效。', cancel: '取消切换', action: '确认切换' },
  clear: { text: '确认清空并停用这份画像？尚未保存的输入也会丢失，已有行程会保留。', cancel: '取消清空', action: '确认清空偏好' },
  reload: { text: '重新读取会替换你在这里填写的内容。要放弃这些输入吗？', cancel: '保留输入', action: '确认重新读取' },
  repair: { text: '原画像已损坏。确认后会先备份损坏的原件，再用当前填写的内容创建画像。', cancel: '取消修复', action: '确认修复并保存' },
}
type Props = { disabled: boolean; onStateChange: (state: ProfileState) => void; onRevision: (revision: string | null) => void }

export function TravelPreferences({ disabled, onStateChange, onRevision }: Props) {
  const [source, setSource] = useState<TravelPreferencesResponse | null>(null)
  const [preferences, setPreferences] = useState<Preferences>(defaults)
  const [budget, setBudget] = useState('')
  const [tierMode, setTierMode] = useState(false)
  const [busy, setBusy] = useState<'load' | 'save' | 'clear' | null>('load')
  const [confirm, setConfirm] = useState<Confirmation | null>(null)
  const [budgetError, setBudgetError] = useState('')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [notice, setNotice] = useState('')
  const requestRef = useRef<AbortController | null>(null)
  const budgetModeRef = useRef<HTMLSelectElement>(null)
  const budgetRef = useRef<HTMLInputElement>(null)
  const tierRef = useRef<HTMLSelectElement>(null)
  const dietaryRef = useRef<HTMLTextAreaElement>(null)
  const cityRef = useRef<HTMLInputElement>(null)
  const saveRef = useRef<HTMLButtonElement>(null)
  const clearRef = useRef<HTMLButtonElement>(null)
  const reloadRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const focusAfter = useRef<HTMLElement | 'budget' | null>(null)

  const amount = parseBudget(budget)
  // 与服务端按 Unicode 码点计数保持一致，避免原生 maxLength 截掉一半表情。
  const dietaryLength = Array.from(preferences.dietaryNotes).length
  const dietaryTooLong = dietaryLength > 1000
  const draft = { ...preferences, budgetAmountFen: amount ?? null, homeCity: preferences.homeCity.trim() }
  const cityTooLong = Array.from(draft.homeCity).length > 40
  const dirty = !!source && (amount === undefined || !sameProfile(draft, source.preferences))
  const state: ProfileState = busy === 'save' || busy === 'clear' ? 'saving' : dirty ? 'dirty' : 'clean'
  const filled = preferenceValues(draft).length + [draft.homeCity, draft.lodgingPreference, draft.accessibilityNeeds.length].filter(Boolean).length

  useLayoutEffect(() => onStateChange(state), [state, onStateChange])
  useLayoutEffect(() => () => onStateChange('clean'), [onStateChange])

  function accept(result: TravelPreferencesResponse) {
    onRevision(result.revision)
    setSource(result)
    setPreferences(result.preferences)
    setTierMode(result.preferences.budgetTier !== null)
    setBudget(result.preferences.budgetAmountFen === null ? '' : String(result.preferences.budgetAmountFen / 100))
    setConflict(false)
    setBudgetError('')
    setError('')
  }

  async function load() {
    if (requestRef.current) return
    const controller = new AbortController()
    requestRef.current = controller
    setBusy('load')
    setConfirm(null)
    setError('')
    try {
      const result = await readProfile(controller.signal)
      if (controller.signal.aborted) return
      if (dirty && !result.revision) throw new Error(result.error || '最新画像暂不可用，输入仍保留。')
      if (source && result.revision) focusAfter.current = 'budget'
      accept(result)
    } catch (reason) {
      if (!controller.signal.aborted) setError('读取旅行偏好失败。' + describeError(reason))
    } finally {
      if (requestRef.current === controller) { requestRef.current = null; setBusy(null) }
    }
  }
  useEffect(() => {
    void load()
    return () => { requestRef.current?.abort(); requestRef.current = null }
  }, [])
  useEffect(() => {
    if (confirm) cancelRef.current?.focus()
    else if (!busy && focusAfter.current) {
      const target = focusAfter.current === 'budget' ? tierRef.current ?? budgetRef.current : focusAfter.current
      target?.focus()
      focusAfter.current = null
    } else if (!busy && conflict) reloadRef.current?.focus()
  }, [confirm, busy, conflict, tierMode])

  function edit(patch: Partial<Preferences>) {
    setPreferences(value => ({ ...value, ...patch }))
    setNotice('')
    if (!conflict) setError('')
    setConfirm(null)
  }

  function cancelConfirmation() {
    const triggers = { budget: budgetModeRef, clear: clearRef, reload: reloadRef, repair: saveRef }
    if (confirm) focusAfter.current = triggers[confirm].current
    setConfirm(null)
  }

  function switchBudget() {
    setTierMode(!tierMode)
    setBudget('')
    setBudgetError('')
    edit({ budgetAmountFen: null, budgetTier: null })
    focusAfter.current = 'budget'
  }

  async function save(clear = false) {
    if (disabled || !source?.revision || busy || requestRef.current || conflict || (!dirty && !clear)) return
    if (clear && source.revision === 'missing') {
      accept(source)
      setConfirm(null)
      setNotice('输入已清空，尚未创建旅行画像。')
      focusAfter.current = 'budget'
      return
    }
    let next = defaults
    if (!clear) {
      if (amount === undefined) {
        setBudgetError('预算请填写 0～1000000 元，最多两位小数。未确定时请留空。')
        budgetRef.current?.focus()
        return
      }
      if (dietaryTooLong) { dietaryRef.current?.focus(); return }
      if (cityTooLong) { cityRef.current?.focus(); return }
      if (source.repairable && confirm !== 'repair') { setConfirm('repair'); return }
      next = draft
    }
    const controller = new AbortController()
    requestRef.current = controller
    setBusy(clear ? 'clear' : 'save')
    setConfirm(null)
    setError('')
    setNotice('')
    try {
      const result = await saveOrVerify(next, source.revision, confirm === 'repair', controller.signal)
      if (controller.signal.aborted) return
      accept(result)
      if (clear) focusAfter.current = clearRef.current
      setNotice(clear ? '旅行偏好已清空并停用。' : result.preferences.enabled ? '旅行偏好已保存并启用。' : '旅行偏好已保存，当前未启用。')
    } catch (reason) {
      if (controller.signal.aborted) return
      const stale = reason instanceof ApiError && reason.status === 409
      if (stale) onRevision(null)
      setConflict(stale)
      if (!stale) focusAfter.current = clear ? clearRef.current : saveRef.current
      setError(describeError(reason) + (stale ? ' 输入仍保留。' : ' 输入仍保留，请重试。'))
    } finally {
      if (requestRef.current === controller) { requestRef.current = null; setBusy(null) }
    }
  }

  const locked = disabled || !!busy
  const canReload = !busy && (!source?.revision || conflict || !!source.error)
  const title = !source?.revision ? '常用旅行偏好' : source.repairable ? '修复旅行画像' : source.revision === 'missing' ? '创建旅行画像' : '编辑旅行画像'
  const status = busy === 'load' ? '正在读取旅行偏好…' : busy === 'save' ? '正在保存旅行偏好…' : busy === 'clear' ? '正在清空旅行偏好…' : notice
  const feedback = <>
    {(error || source?.error) && <p className="inline-error" role="alert">{error || source?.error}</p>}
    {canReload && <button ref={reloadRef} type="button" className="secondary-button" disabled={disabled} onClick={() => dirty || conflict ? setConfirm('reload') : void load()}>重新读取旅行偏好</button>}
  </>
  const confirmation = confirm && <div className="preference-clear" role="group" aria-labelledby="profile-confirm" onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); cancelConfirmation() }
  }}>
    <p id="profile-confirm">{confirm === 'clear' && source?.revision === 'missing' ? '清空本次输入？不会创建旅行画像。' : prompts[confirm].text}</p>
    <div className="button-row">
      <button ref={cancelRef} type="button" className="secondary-button" onClick={cancelConfirmation}>{prompts[confirm].cancel}</button>
      <button type="button" className="text-button danger-text" disabled={locked} onClick={() => {
        if (confirm === 'budget') switchBudget()
        else if (confirm === 'reload') void load()
        else void save(confirm === 'clear')
      }}>{prompts[confirm].action}</button>
    </div>
  </div>

  return <section className="travel-preferences" aria-label="常用旅行偏好">
    <div className="profile-header">
      <h3>{title}</h3>
      {source?.revision && <div className="profile-summary" aria-live="polite">
        {dirty && <span className="profile-pending">未保存</span>}
        <span>已填 {filled}/11 项</span>
        <span className="profile-state" data-enabled={source.preferences.enabled}>{source.preferences.enabled ? '已启用' : '未启用'}</span>
      </div>}
    </div>
    <p>各项都可留空。保存并启用后，模型会先收到常规偏好再判断消息用途，普通聊天也可能带上。发送前可选“本条不带偏好”。当前任务和已有行程不变。</p>
    {!source?.revision && feedback}
    <form onSubmit={event => { event.preventDefault(); if (!confirm) void save() }} noValidate>
      <fieldset className="model-fields" disabled={locked || !source?.revision} aria-label="常用旅行偏好表单" aria-busy={!!busy}>
        <label className="preference-enabled"><input type="checkbox" checked={preferences.enabled} onChange={event => edit({ enabled: event.target.checked })} />启用常用旅行偏好</label>
        <div className="preference-options">
          <div className="field-label">
            <label htmlFor="travel-budget-mode">预算方式</label>
            <select ref={budgetModeRef} id="travel-budget-mode" value={tierMode ? 'tier' : 'amount'}
              onChange={() => budget || preferences.budgetTier ? setConfirm('budget') : switchBudget()}>
              <option value="amount">按金额</option><option value="tier">按消费档次</option>
            </select>
          </div>
          {tierMode ? <div className="field-label">
            <label htmlFor="travel-budget-tier">消费档次</label>
            <select ref={tierRef} id="travel-budget-tier" value={preferences.budgetTier ?? ''} aria-describedby="travel-budget-help"
              onChange={event => edit({ budgetTier: event.target.value as Preferences['budgetTier'] || null })}>
              <option value="">未设置</option>{preferenceOptions.budgetTier.map(item => <option key={item}>{item}</option>)}
            </select>
          </div> : <div className="field-label">
            <label htmlFor="travel-budget">全程预算目标（元）</label>
            <input ref={budgetRef} id="travel-budget" inputMode="decimal" value={budget} placeholder="未确定请留空" aria-invalid={!!budgetError || undefined}
              aria-describedby={budgetError ? 'travel-budget-help travel-budget-error' : 'travel-budget-help'}
              onChange={event => { setBudget(event.target.value); setBudgetError(''); edit({}) }} />
          </div>}
        </div>
        <p id="travel-budget-help" className="preference-help">{tierMode ? '档次只表达消费倾向，不会换算成具体金额。' : '可填 0～1000000 元，最多两位小数。预算只作规划参考。'}</p>
        {budgetError && <p id="travel-budget-error" className="inline-error" role="alert">{budgetError}</p>}
        {confirm === 'budget' && confirmation}
        <div className="preference-options">
          <div className="field-label"><label htmlFor="travel-pace">旅行节奏</label><select id="travel-pace" value={preferences.pace ?? ''} onChange={event => edit({ pace: event.target.value as Preferences['pace'] || null })}><option value="">未设置</option>{Object.entries(paceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
          <div className="field-label"><label htmlFor="travel-companion">同行方式</label><select id="travel-companion" value={preferences.companionMode ?? ''} onChange={event => edit({ companionMode: event.target.value as Preferences['companionMode'] || null })}><option value="">未设置</option>{Object.entries(companionLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
        </div>
        <p className="preference-help">同行方式只作参考，具体人数会另行确认。</p>
        <div className="field-label">
          <label htmlFor="travel-dietary">饮食偏好</label>
          <textarea ref={dietaryRef} id="travel-dietary" rows={2} value={preferences.dietaryNotes} placeholder="例如清淡、不吃辣"
            aria-describedby="travel-dietary-help" aria-invalid={dietaryTooLong || undefined} onChange={event => edit({ dietaryNotes: event.target.value })} />
        </div>
        <p id="travel-dietary-help" className={dietaryTooLong ? 'inline-error' : 'preference-help'} role={dietaryTooLong ? 'alert' : undefined}>
          {dietaryTooLong ? '饮食偏好最多 1000 字，请减少 ' + (dietaryLength - 1000) + ' 字。' : dietaryLength + ' / 1000 字'}
        </p>
        <div className="preference-tags" role="group" aria-label="饮食快捷文字">
          {dietarySuggestions.map(item => {
            const notes = preferences.dietaryNotes
            const addition = (notes && !/[\s、，,；;。]$/.test(notes) ? '、' : '') + item
            const full = dietaryLength + Array.from(addition).length > 1000
            return <button type="button" key={item} disabled={notes.includes(item) || full}
              onClick={() => { edit({ dietaryNotes: notes + addition }); dietaryRef.current?.focus() }}>{item}</button>
          })}
        </div>
        <h4>喜欢怎么玩</h4>
        <PreferenceGroup label="旅行兴趣" options={preferenceOptions.interests} selected={preferences.interests} onChange={interests => edit({ interests })} />
        <PreferenceGroup label="旅行风格" options={preferenceOptions.travelStyles} selected={preferences.travelStyles} onChange={travelStyles => edit({ travelStyles })} />
        <h4>出行与住宿</h4>
        <label className="field-label">常住城市
          <input ref={cityRef} value={preferences.homeCity} placeholder="只填城市，如苏州" aria-invalid={cityTooLong || undefined}
            aria-describedby="home-city-help" onChange={event => edit({ homeCity: event.target.value })} />
        </label>
        <p id="home-city-help" className={cityTooLong ? 'inline-error' : 'preference-help'} role={cityTooLong ? 'alert' : undefined}>
          {cityTooLong ? '常住城市最多 40 字。' : '仅供本地填入出发地，填入并发送消息后模型才会收到城市。'}
        </p>
        <div className="preference-options">
          <div className="field-label">
            <label htmlFor="travel-transport">市内交通</label>
            <select id="travel-transport" value={preferences.preferredTransport ?? ''} onChange={event => edit({ preferredTransport: event.target.value as Preferences['preferredTransport'] || null })}>
              <option value="">未设置</option>{Object.entries(transportModes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div className="field-label">
            <label htmlFor="travel-lodging">住宿偏好</label>
            <select id="travel-lodging" value={preferences.lodgingPreference ?? ''} onChange={event => edit({ lodgingPreference: event.target.value as Preferences['lodgingPreference'] || null })}>
              <option value="">未设置</option>{preferenceOptions.lodgingPreference.map(item => <option key={item}>{item}</option>)}
            </select>
          </div>
        </div>
        <p className="preference-help">新行程未指定交通方式时，参考所选方式。住宿偏好仅在多日行程中提示搜索词，需自行搜索和选店。</p>
        <h4>需要避开或核实的条件</h4>
        <PreferenceGroup label="避免项" options={preferenceOptions.avoidItems} selected={preferences.avoidItems} onChange={avoidItems => edit({ avoidItems })} />
        <PreferenceGroup label="无障碍需求" options={preferenceOptions.accessibilityNeeds} selected={preferences.accessibilityNeeds} onChange={accessibilityNeeds => edit({ accessibilityNeeds })} />
        <p className="preference-help">无障碍需求默认只保存在本机。要提供给模型，请在发送前到“本条偏好”单独勾选。</p>
        <div className="button-row">
          <button ref={saveRef} type="submit" className="primary-button" disabled={!dirty || conflict || !!confirm}>保存旅行偏好</button>
          <button ref={clearRef} type="button" className="text-button" disabled={conflict || !!source?.repairable || (source?.revision === 'missing' && !dirty)} onClick={() => { setConfirm('clear'); setNotice('') }}>清空旅行偏好</button>
        </div>
      </fieldset>
    </form>
    {status && <p className="profile-notice" role="status">{status}</p>}
    {source?.revision && feedback}
    {confirm !== 'budget' && confirmation}
  </section>
}

export function MessagePreferences({ choice, canFill, onClose }: {
  choice: PreferenceChoice
  canFill: boolean
  onClose: (choice: PreferenceChoice, input?: string) => void
}) {
  const [off, setOff] = useState(!!choice.off)
  const [accessRevision, setAccessRevision] = useState(choice.includeAccessibility ? choice.revision : undefined)
  const [profile, setProfile] = useState<TravelPreferencesResponse>()
  const [error, setError] = useState('')
  const [load, setLoad] = useState(choice.stale ? 0 : 1)
  useEffect(() => {
    if (off || !load) return
    const request = new AbortController()
    setProfile(undefined)
    setError('')
    readProfile(request.signal).then(result => {
      if (!request.signal.aborted) setProfile(result)
    }).catch(() => {
      if (!request.signal.aborted) setError('暂时无法读取画像。请重读或选“本条不带偏好”。')
    })
    return () => request.abort()
  }, [off, load])

  const p = profile?.preferences
  const loadedRevision = profile?.revision
  const values = p?.enabled ? preferenceValues(p) : []
  const outdated = !load || !!(profile && accessRevision && accessRevision !== loadedRevision)

  function finish(input?: string) {
    const stale = !off && (outdated || !!error || !!profile?.error || !loadedRevision)
    const revision = off ? undefined : loadedRevision ?? choice.revision
    onClose({ off, revision, stale, includeAccessibility: !stale && !!accessRevision && accessRevision === revision }, input)
  }

  return <Dialog title="本条偏好" onClose={() => finish()}>
    <div className="settings-content message-preferences">
      <div className="button-row">
        <label className="preference-enabled"><input type="radio" name="preference-mode" checked={!off} onChange={() => setOff(false)} />使用常规偏好</label>
        <label className="preference-enabled"><input type="radio" name="preference-mode" checked={off} onChange={() => { setAccessRevision(undefined); setOff(true) }} />本条不带偏好</label>
      </div>
      {off ? <p>本条不会附带设置里的偏好。消息正文、已有对话和行程仍会提供给模型。</p>
        : outdated ? <p role="alert" className="inline-error">需要核对最新画像，消息尚未发送。请重新读取偏好，核对后重新勾选要附带的内容。也可选择本条不带偏好。</p>
        : error || profile?.error ? <p role="alert" className="inline-error">{error || profile?.error}</p>
        : !profile || !p ? <p role="status">正在读取旅行画像…</p>
        : !p.enabled ? <p>常用旅行偏好未启用。本条不会附带偏好。</p>
        : <>
          {values.length ? <>
            <p>以下常规偏好会和消息一起发给模型。只在消息里写“不用偏好”仍会发送。{canFill ? '可点选一项填入空白输入框。' : '输入框已有文字，不会替换。'}</p>
            <div className="preference-options" role="group" aria-label="本条常规偏好" tabIndex={canFill ? undefined : 0}>
              {values.map(value => <button key={value} className="secondary-button" disabled={!canFill} onClick={() => finish(value)}>{value}</button>)}
            </div>
          </> : <p>{!p.accessibilityNeeds.length && (p.homeCity || p.lodgingPreference) ? '仅有本地提示，不会自动附带。' : '还没有填写常规偏好。'}</p>}
          {p.homeCity && <div className="button-row">
            <p>常住城市 {p.homeCity}。{canFill ? '填入后可编辑，发送才会提供给模型。' : '输入框已有文字，不会替换。'}</p>
            <button className="secondary-button" disabled={!canFill} onClick={() => finish('从' + p.homeCity + '出发')}>填入出发地</button>
          </div>}
          {p.accessibilityNeeds.length > 0 && loadedRevision && <div className="message-accessibility">
            <p id="accessibility-details">{p.accessibilityNeeds.join('、')}。勾选才会发给模型，补答时请重新勾选。</p>
            <label className="preference-enabled">
              <input type="checkbox" aria-describedby="accessibility-details" checked={accessRevision === loadedRevision}
                onChange={event => setAccessRevision(event.target.checked ? loadedRevision : undefined)} />
              本条另带无障碍需求
            </label>
          </div>}
        </>}
      <p>仅对本条有效。发送成功后恢复常规，回复追问时可重新选择。</p>
      <div className="button-row">
        {!off && <button className="text-button" onClick={() => { setAccessRevision(undefined); setLoad(load + 1) }}>重新读取偏好</button>}
        <button className="primary-button" onClick={() => finish()}>完成</button>
      </div>
    </div>
  </Dialog>
}
