import { useEffect, useRef, useState } from 'react'
import { ApiError, createConversation, discardTripDraft, listConversations, listRecoveryOptions, readConversation, recoverConversation, saveConversation } from '../api'
import { getBackendConnection } from '../desktop'
import { createWorkspace, hasTripDraft, isWorkspaceData, type Conversation, type ConversationSummary, type RecoveryOption, type WorkspaceData } from '../types'

type WriteMode = 'save' | 'discard'
const describeError = (error: unknown) => error instanceof Error ? error.message : '操作没有完成，请重试。'
function workspaceJSON(data: WorkspaceData) {
  // 旧会话可能带有空的订票草稿，服务端落盘时省略这个字段。
  if (!hasTripDraft(data) && data.draftBookingActions?.length === 0) data = { ...data, draftBookingActions: undefined }
  // 草稿攻略依据和准备事项的原地点由服务端维护，不属于客户端提交的修改。
  return JSON.stringify({ ...data, draftBookingGuides: undefined, draftPreparationPlaces: undefined }, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
}

export function useConversations(notify: (message: string, error?: boolean) => void, onRecovered: () => void, onFirstSave: (id: string) => void) {
  const [workspace, setWorkspace] = useState<WorkspaceData>(createWorkspace)
  const dataRef = useRef(workspace)
  const currentRef = useRef<Conversation | null>(null)
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())
  const connectionRef = useRef<Promise<void> | null>(null)
  const dirtyRef = useRef(false)
  const [current, setCurrent] = useState<ConversationSummary | null>(null)
  const [history, setHistory] = useState<ConversationSummary[]>([])
  const [recoveryOptions, setRecoveryOptions] = useState<RecoveryOption[]>([])
  const [scanning, setScanning] = useState(false)
  const [recovering, setRecovering] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [loading, setLoading] = useState(true)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [dataDir, setDataDir] = useState('连接后显示本地数据目录')

  function change(next: WorkspaceData, isDirty = true) {
    const nextDays = next.draft ?? next.days
    if (next.selectedDay !== 0 && !nextDays.some(item => item.day === next.selectedDay)) next = { ...next, selectedDay: nextDays[0]?.day ?? 1 }
    dataRef.current = next; dirtyRef.current = isDirty; setWorkspace(next); setDirty(isDirty)
  }
  function setDocument(document: Conversation | null) { currentRef.current = document; setCurrent(document) }

  async function writeWorkspace(next: WorkspaceData, expected = next, mode: WriteMode = 'save'): Promise<void> {
    const base = currentRef.current
    let document
    if (!base) document = await createConversation(next.trip ? `${next.trip.destination}之旅` : '我的新旅程', next)
    else {
      try { document = mode === 'discard' ? await discardTripDraft(base) : await saveConversation(base, next) }
      catch (error) {
        if (error instanceof ApiError && error.status < 500) throw error
        const observed = await readConversation(base.id).catch(() => null)
        if (!observed || observed.id !== base.id || observed.revision <= base.revision) throw error
        // Only acknowledge the attempted write if the whole saved workspace matches.
        const written = mode === 'discard' ? { ...next, selectedDay: base.data.selectedDay, favorites: base.data.favorites } : next
        if (observed.revision !== base.revision + 1 || observed.title !== base.title || workspaceJSON(observed.data) !== workspaceJSON(written)) {
          throw new ApiError('保存应答中断，行程已有其他修改，请重新读取后核对。', 409, 'revision_conflict')
        }
        document = observed
      }
      if (document.id !== base.id || document.revision !== base.revision + 1) throw new Error('保存返回的行程版本有误，请重新读取。')
      if (mode === 'discard' && (!isWorkspaceData(document.data) || hasTripDraft(document.data))) throw new Error('放弃草稿的结果无法确认，请重新读取。')
    }
    if (currentRef.current?.id !== base?.id || currentRef.current?.revision !== base?.revision) throw new Error('行程已变化，请重新核对保存结果。')
    if (!base) onFirstSave(document.id)
    setDocument(document)
    if (dataRef.current === expected) {
      if (mode === 'discard') {
        // 放弃只清除草稿。尚未保存的收藏和日期选择仍走正常的自动保存。
        const { selectedDay, favorites } = next
        const pending = selectedDay !== document.data.selectedDay || JSON.stringify(favorites) !== JSON.stringify(document.data.favorites)
        change({ ...document.data, selectedDay, favorites }, pending)
      } else if (next !== expected || next.draftBookingGuides !== document.data.draftBookingGuides) {
        change({ ...next, draftBookingGuides: document.data.draftBookingGuides }, false)
      } else { dirtyRef.current = false; setDirty(false) }
    }
    setHistory(items => [document, ...items.filter(item => item.id !== document.id)])
  }

  async function persist(next: WorkspaceData = dataRef.current, expected = next, mode: WriteMode = 'save'): Promise<void> {
    if (connectionRef.current) throw new Error('本地会话仍在加载，请稍后再保存。')
    if (!ready) throw new Error('本地服务尚未连接，当前修改还没有保存。请在设置中重新连接。')
    setSaving(true)
    const operation = queueRef.current.catch(() => undefined).then(() => writeWorkspace(next, expected, mode))
    queueRef.current = operation
    try { await operation } finally { if (queueRef.current === operation) setSaving(false) }
  }


  function connect(): Promise<void> {
    // StrictMode and reconnect callers share one load; readiness includes the saved conversation.
    if (connectionRef.current) return connectionRef.current
    setReady(false); setLoading(true); setConnectionError('')
    const operation = (async () => {
      try {
        const connection = await getBackendConnection()
        const [items, damaged] = await Promise.all([listConversations(), listRecoveryOptions()])
        setRecoveryOptions(damaged)
        setDataDir(connection.dataDir); setHistory(items)
        if (!currentRef.current && !dirtyRef.current && items.length > 0) {
          const latest = await readConversation(items[0]!.id)
          // A user may have selected a history entry while the initial read was pending.
          if (!currentRef.current && !dirtyRef.current) {
            if (!isWorkspaceData(latest.data)) throw new Error('本地会话格式不兼容，原文件已保留。请创建新会话或恢复备份。')
            setDocument(latest); change(latest.data, false)
          }
        }
        setReady(true)
      } catch (error) { setReady(false); setConnectionError(describeError(error)) }
      finally { connectionRef.current = null; setLoading(false) }
    })()
    connectionRef.current = operation
    return operation
  }


  async function scanRecovery() {
    setScanning(true)
    try {
      const [items, damaged] = await Promise.all([listConversations(), listRecoveryOptions()])
      setHistory(items); setRecoveryOptions(damaged)
    } catch (error) { notify(describeError(error), true) }
    finally { setScanning(false) }
  }
  async function restoreConversation(option: RecoveryOption) {
    if (!option.token) return
    setRecovering(option.id)
    try {
      const operation = queueRef.current.catch(() => undefined).then(async () => {
        if (currentRef.current?.id !== option.id && dirtyRef.current) await writeWorkspace(dataRef.current)
        const document = await recoverConversation(option.id, option.token!)
        if (!isWorkspaceData(document.data)) throw new Error('备份已恢复，但内容与当前界面不兼容。损坏原件已另存保留。')
        setDocument(document); change(document.data, false)
        onRecovered()
      })
      queueRef.current = operation
      await operation
      await scanRecovery()
      notify('会话已从备份恢复。损坏原件保留在数据目录的 recovered-originals 文件夹。')
    } catch (error) { notify(describeError(error), true); await scanRecovery() }
    finally { setRecovering(null) }
  }
  useEffect(() => { void connect() }, [])

  return {
    workspace, dataRef, currentRef, queueRef, dirtyRef,
    current, history, setHistory, recoveryOptions, scanning, recovering,
    ready, loading, dirty, saving, dataDir, connectionError,
    change, setDocument, persist, connect, scanRecovery, restoreConversation
  }
}
