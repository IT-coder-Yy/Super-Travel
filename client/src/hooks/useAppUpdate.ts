import { useCallback, useEffect, useRef, useState } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { checkForUpdate, installUpdate, type UpdateCheck, type UpdatePhase } from '../desktop'

type UpdateFeedback = { role: 'alert' | 'status'; message: string }
const updateReason = (error: unknown) => error instanceof Error ? error.message : String(error)

// 启动检查未结束时，手动检查复用同一请求，避免桌面端拒绝并发检查。
let pendingCheck: Promise<UpdateCheck> | null = null
function requestUpdateCheck() {
  return pendingCheck ??= checkForUpdate().finally(() => { pendingCheck = null })
}

export function useAppUpdate(persist: () => Promise<void>, cancelUpdate: (attempt: string) => Promise<void>) {
  const [update, setUpdate] = useState<UpdateCheck | null>(null)
  const [updateFeedback, setUpdateFeedback] = useState<UpdateFeedback | null>(null)
  const [checking, setChecking] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase | 'cancelled'>('downloading')
  const download = useRef<{ attempt?: string; cancelled?: boolean }>({})
  const checkFeedback = useRef(false)

  useEffect(() => {
    if (!isTauri()) return
    let disposed = false
    void requestUpdateCheck().then(result => { if (!disposed) setUpdate(result) }).catch(() => undefined)
    return () => { disposed = true }
  }, [])

  const clearUpdateFeedback = useCallback(() => {
    checkFeedback.current = false
    setUpdateFeedback(null)
  }, [])
  function showError(message: string) { setUpdateFeedback({ role: 'alert', message }) }

  async function checkUpdate() {
    clearUpdateFeedback()
    checkFeedback.current = true
    setChecking(true)
    setUpdate(null)
    try {
      setUpdate(await requestUpdateCheck())
    } catch (error) {
      if (!checkFeedback.current) return
      // 原生错误可能带有更新源地址，只展示可操作的提示。
      showError(updateReason(error) === 'UPDATE_CONFIG_INVALID' ? '更新配置无效，请联系维护者。' : '暂时无法检查更新，请检查网络连接后重试。')
    } finally {
      setChecking(false)
    }
  }

  async function runUpdate() {
    clearUpdateFeedback()
    download.current = {}
    setInstalling(true)
    setProgress(null)
    setUpdatePhase('downloading')
    try {
      await persist()
    } catch {
      showError('当前内容未能保存，已停止更新。请先保存行程后重试。')
      setInstalling(false)
      return
    }
    // 保存和注册进度监听都需要等待。只有真正发起安装命令后才向原生端发送取消。
    function checkCancelled() {
      if (download.current.cancelled) throw new Error('UPDATE_CANCELLED')
    }
    try {
      checkCancelled()
      await installUpdate((percent, phase) => { setProgress(percent); setUpdatePhase(phase) }, () => {
        checkCancelled()
        download.current.attempt = crypto.randomUUID()
        return download.current.attempt
      })
    } catch (error) {
      const reason = updateReason(error)
      if (download.current.cancelled || reason === 'UPDATE_CANCELLED') setUpdateFeedback({ role: 'status', message: '下载已取消。' })
      else if (!download.current.attempt) showError('未能启动更新，请稍后重试。')
      else if (reason === 'UPDATE_INSTALL_FAILED') showError('更新安装失败，请重新启动客户端后重试。')
      else showError('更新包下载或校验失败，当前版本保持不变。请稍后重试。')
      setInstalling(false)
    } finally {
      download.current = {}
    }
  }

  async function cancelDownload() {
    const { attempt } = download.current
    if (!attempt) {
      download.current.cancelled = true
      setUpdatePhase('cancelled')
      return
    }
    try { await cancelUpdate(attempt) }
    catch {
      if (download.current.attempt === attempt) showError('未能取消下载，请查看当前更新进度。')
    }
  }

  return { update, checking, installing, progress, updatePhase, updateFeedback, clearUpdateFeedback, checkUpdate, runUpdate, cancelDownload }
}
