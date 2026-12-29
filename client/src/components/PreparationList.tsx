import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Circle, ListChecks, Pencil, Plus, Trash2 } from 'lucide-react'
import { bookingTime, currentCandidates, hasTripDraft, validReminderAmount, type Preparation, type WorkspaceData } from '../types'
import { visitDate } from './BookingDifference'
import { Dialog } from './Dialog'
import './preparations.css'

const activeItems = (data: WorkspaceData) => data.draftPreparations ?? data.preparations ?? []
const scopeKey = (item: Preparation) => item.replacedPlace ? 'replaced' : item.activityId ? 'activity:' + item.activityId : item.day ? 'day:' + item.day : 'trip'
export const linkedPreparationCount = (data: WorkspaceData, activityId: string) =>
  activeItems(data).filter(item => item.activityId === activityId).length

function targets(data: WorkspaceData) {
  const days = data.draft ?? data.days
  const departure = (data.draftTrip ?? data.trip)?.departureDate
  const dayName = (day: number) => `第 ${day} 天` + (departure ? ' · ' + visitDate(day, departure) : '')
  return [
    { key: 'trip', label: '全程', scheduled: true },
    ...days.map(({ day }) => ({ key: 'day:' + day, label: dayName(day), scheduled: true })),
    ...days.flatMap(({ day, activities }) => activities.map(item => ({
      key: 'activity:' + item.id, label: `${dayName(day)} · ${item.time} ${item.title}`, scheduled: true,
    }))),
    ...currentCandidates(data).map(item => ({ key: 'activity:' + item.id, label: '候选 · ' + item.title, scheduled: false })),
  ]
}

export function PreparationButton({ data, disabled, onOpen }: { data: WorkspaceData; disabled: boolean; onOpen: () => void }) {
  const items = activeItems(data)
  const progress = items.length ? `${items.filter(item => item.completed).length}/${items.length}` : ''
  return <button type="button" className="preparation-button" disabled={disabled} onClick={onOpen}
    aria-label={progress ? `准备清单，已完成 ${progress} 项` : undefined}>
    <ListChecks size={16} />准备清单{progress && <span>{progress}</span>}
  </button>
}

export function PreparationImpact({ data, activityId }: { data: WorkspaceData; activityId: string }) {
  const count = linkedPreparationCount(data, activityId)
  return count ? <p className="preparation-impact" role="status">关联的 {count} 项准备事项会保留。删除后提醒暂停，可在准备清单里重新关联。</p> : null
}

type FormProps = {
  item: Preparation
  isNew: boolean
  stale: boolean
  scopes: ReturnType<typeof targets>
  departure?: string | null
  onSave: (item: Preparation) => void
  onCancel: () => void
}

function PreparationForm({ item, isNew, stale, scopes, departure, onSave, onCancel }: FormProps) {
  const [name, setName] = useState(item.name)
  const [scope, setScope] = useState(scopeKey(item))
  const [enabled, setEnabled] = useState(item.reminder?.enabled ?? false)
  const [amount, setAmount] = useState(String(item.reminder?.amount ?? 1))
  const [unit, setUnit] = useState(item.reminder?.unit ?? 'days')
  const [clock, setClock] = useState(item.reminder?.time ?? (item.activityId || item.replacedPlace ? '' : '20:00'))
  const target = scopes.find(option => option.key === scope)
  const activityId = scope.startsWith('activity:') ? scope.slice('activity:'.length) : undefined
  const byHour = !!activityId && unit === 'hours'
  const validAmount = validReminderAmount(amount)
  const validTime = byHour || (activityId && !clock) || bookingTime.test(clock)
  const valid = !stale && !!target && !!name.trim() && (!enabled || validAmount && validTime)
  return <form className="preparation-form" onSubmit={event => {
    event.preventDefault()
    if (valid) onSave({
      id: item.id, name: name.trim(), completed: item.completed,
      ...(activityId ? { activityId } : scope.startsWith('day:') ? { day: Number(scope.slice(4)) } : {}),
      ...(enabled ? { reminder: { enabled, amount: Number(amount), unit: byHour ? 'hours' : 'days', ...(!byHour && clock ? { time: clock } : {}) } } : {}),
    })
  }}>
    <div className="field-label"><label htmlFor="preparation-name">准备事项</label>
      <textarea id="preparation-name" autoFocus rows={3} maxLength={2000} value={name} placeholder="例如带好身份证和充电器" onChange={event => setName(event.target.value)} />
    </div>
    <label className="field-label">关联范围
      <select value={scope} onChange={event => {
        setScope(event.target.value)
        if (isNew && !enabled && !activityId && event.target.value.startsWith('activity:')) setClock('')
        if (!event.target.value.startsWith('activity:') && !clock) setClock('20:00')
      }}>
        {!target && <option value={scope} disabled>{item.replacedPlace ? '原地点已替换' : '原安排已移除'}，请重新关联</option>}
        {scopes.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
      </select>
    </label>
    <label className="preference-enabled"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />在应用内提醒我</label>
    {enabled && scope !== 'replaced' && <>
      <div className="place-timing-fields">
        <label className="field-label">提前量<input inputMode="numeric" value={amount} aria-invalid={!validAmount || undefined} onChange={event => setAmount(event.target.value)} /></label>
        <label className="field-label">提前单位<select value={byHour ? 'hours' : 'days'} onChange={event => setUnit(event.target.value as 'hours' | 'days')}>
          <option value="days">天</option>{activityId && <option value="hours">小时</option>}
        </select></label>
      </div>
      {!byHour && <label className="field-label">提醒钟点（北京时间{activityId && '，留空跟随活动时刻'}）
        <input placeholder="例如 20:00" value={clock} aria-invalid={!validTime || undefined} onChange={event => setClock(event.target.value)} />
      </label>}
      {!validAmount && <p role="alert" className="inline-error">提前量请填写正整数。</p>}
      {!validTime && <p role="alert" className="inline-error">请填写有效的 24 小时制钟点，例如 20:00。</p>}
      <p className="muted-note">{!target?.scheduled ? '排入日程后再提醒。' : !departure ? '填好出发日期并应用后开始提醒。'
        : scope === 'trip' ? '从出发日往前算。' : '改期后会跟随新安排。'}{item.completed && '已完成的事项不会提醒。'}</p>
    </>}
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onCancel}>取消</button>
      <button type="submit" className="primary-button" disabled={!valid}>{isNew ? '存入草稿' : '保存到草稿'}</button></div>
  </form>
}

type Props = {
  data: WorkspaceData
  focusedId?: string
  blocked: boolean
  busy: boolean
  onSave: (items: Preparation[]) => Promise<void>
  onClose: () => void
  onApply: () => void
  onDiscard: () => void
  recovery: ReactNode
  feedback: ReactNode
}

export function PreparationList({ data, focusedId, blocked, busy, onSave, onClose, onApply, onDiscard, recovery, feedback }: Props) {
  const [action, setAction] = useState<{ kind: 'add' | 'edit' | 'remove'; item: Preparation }>()
  const [error, setError] = useState('')
  const [writing, setWriting] = useState(false)
  const saving = useRef(false)
  const addButton = useRef<HTMLButtonElement>(null)
  const focus = useRef(focusedId)
  const items = activeItems(data)
  const scopes = targets(data)
  const departure = (data.draftTrip ?? data.trip)?.departureDate
  const pending = items.filter(item => !item.completed).length
  const existing = action && items.find(item => item.id === action.item.id)
  const stale = action && (action.kind === 'add' ? !!existing : JSON.stringify(existing) !== JSON.stringify(action.item))
  useEffect(() => { if (recovery) setError('') }, [recovery])
  useLayoutEffect(() => {
    if (action || writing || busy || blocked || !focus.current) return
    // 等 StrictMode 重开弹窗，期间用户已移动焦点就不再抢回。
    const origin = document.activeElement
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById('preparation-' + focus.current) ?? addButton.current
      if (document.activeElement === origin) target?.focus()
      focus.current = undefined
    })
    return () => cancelAnimationFrame(frame)
  }, [action, writing, busy, blocked])
  function cancel() {
    if (action) { focus.current = action.item.id; setAction(undefined); setError('') }
    else onClose()
  }
  async function save(item: Preparation, remove = false) {
    if (saving.current || busy || blocked || stale) return
    saving.current = true
    setWriting(true); setError('')
    try {
      const next = remove ? items.filter(entry => entry.id !== item.id) : action?.kind === 'add' ? [...items, item]
        : items.map(entry => entry.id === item.id ? item : entry)
      await onSave(next)
      focus.current = item.id
      setAction(undefined)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。')
    } finally { setWriting(false); saving.current = false }
  }
  return <Dialog title="准备清单" className="preparation-dialog" busy={busy || writing} onClose={cancel}>
    <div className="edit-content">
      {recovery}
      {!recovery && error && <p role="alert" className="inline-error">{error}</p>}
      {stale && <p role="alert" className="inline-error">{action.kind === 'add'
        ? '这条事项已存入清单。请取消并核对最新内容。'
        : '这条事项已在别处修改或删除。请复制需要保留的文字，再取消并核对最新清单。'}</p>}
      <fieldset className="editor-form" disabled={busy || writing || blocked}>
        {action ? action.kind === 'remove' ? <div>
          <p>确定删除「{action.item.name}」？应用修改后，清单和提醒会一起更新。</p>
          <div className="dialog-actions">
            <button type="button" autoFocus className="text-button" onClick={cancel}>取消删除</button>
            <button type="button" className="primary-button danger-button" disabled={stale} onClick={() => void save(action.item, true)}>确认删除</button>
          </div>
        </div> : <PreparationForm item={action.item} isNew={action.kind === 'add'} stale={!!stale} scopes={scopes} departure={departure}
          onSave={item => void save(item)} onCancel={cancel} /> : <>
          <div className="preparation-heading">
            <div><strong>{pending} 项待准备</strong><small>已完成 {items.length - pending} 项</small></div>
            <button ref={addButton} type="button" className="secondary-button" onClick={() => {
              setError(''); setAction({ kind: 'add', item: { id: crypto.randomUUID(), name: '', completed: false } })
            }}><Plus size={16} />添加准备事项</button>
          </div>
          <p className="muted-note">{hasTripDraft(data) ? '正在查看草稿。应用或放弃会同时处理清单、日程、候选和订票待办。' : '清单改动先存入草稿，应用后更新提醒。'}</p>
          {focusedId && !items.some(item => item.id === focusedId) && <p className="preparation-impact" role="status">
            {data.preparations?.some(item => item.id === focusedId) ? '草稿已删除该事项。应用修改后，首页提醒也会移除。' : '这条提醒已失效，请核对最新清单。'}
          </p>}
          {!items.length && <p className="preparation-empty">把要带的物品、出发前要办的事记在这里，也可以关联到某天或某个活动。</p>}
          {items.map(item => {
            const target = scopes.find(option => option.key === scopeKey(item))
            const rule = item.reminder
            return <section className="preparation-item" key={item.id} aria-label={item.name}>
              <button type="button" className="preparation-toggle" id={'preparation-' + item.id}
                aria-label={item.completed ? '撤销完成' : '标记完成'} aria-pressed={item.completed}
                onClick={() => void save({ ...item, completed: !item.completed })}>
                {item.completed ? <Check size={18} /> : <Circle size={18} />}
              </button>
              <div>
                <strong>{item.name}</strong>
                <small>{item.completed && '已完成 · '}{target?.label ?? (item.replacedPlace ? '原地点「' + item.replacedPlace + '」已替换，请编辑并重新关联' : '原安排已移除，请编辑并重新关联')}</small>
                {!item.completed && rule?.enabled && <small>{!target?.scheduled ? '提醒暂停' : <>提前 {rule.amount} {rule.unit === 'hours' ? '小时' : '天 · ' + (rule.time ?? '活动时刻')}提醒{!departure && ' · 待补出发日期'}</>}</small>}
              </div>
              <button type="button" className="text-button" aria-label="编辑准备事项" onClick={() => { setError(''); setAction({ kind: 'edit', item }) }}><Pencil size={16} /></button>
              <button type="button" className="text-button danger-text" aria-label="删除准备事项" onClick={() => { setError(''); setAction({ kind: 'remove', item }) }}><Trash2 size={16} /></button>
            </section>
          })}
          {feedback}
          {hasTripDraft(data) && <div className="dialog-actions">
            <button type="button" className="text-button" onClick={onDiscard}>放弃修改</button>
            <button type="button" className="primary-button" onClick={onApply}>应用修改</button>
          </div>}
        </>}
      </fieldset>
    </div>
  </Dialog>
}
