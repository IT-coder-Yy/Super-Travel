import { useCallback, useEffect, useRef, useState } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { readUpdateReadiness } from '../api'
import { checkForUpdate, discardUpdate, importUpdate, runDesktopUpdate, type UpdateCheck, type UpdateProgress } from '../desktop'

type UpdateFeedback = { role: 'alert' | 'status'; message: string }
type Operation = 'install' | 'prepare' | 'import' | 'discard'
const updateReason = (error: unknown) => error instanceof Error ? error.message : String(error)
const downloadedFrom: Partial<Record<UpdateProgress['source'], string>> = {
  mirror: '已从镜像', backup: '已从备用镜像', origin: '已从官方源', fallback: '已切换到官方源，',
}

// Native errors can contain paths and signed URLs. Show only known messages.
const errors: Record<string, string> = {
  UPDATE_CONFIG_INVALID: '更新配置无效，请联系维护者。',
  UPDATE_BUSY: '另一个更新操作尚未结束，请稍后重试。',
  UPDATE_AGENT_ACTIVE: '还有会话正在生成行程。请等待任务结束或取消任务后再重启。',
  UPDATE_SERVICE_UNAVAILABLE: '无法确认本地任务状态，已停止安装。请重新连接本地服务后重试。',
  UPDATE_SERVICE_STOP_FAILED: '本地服务未能正常退出，已停止安装。请重新连接服务后再试。',
  UPDATE_INSTALL_FAILED: '更新安装失败，请重新启动客户端后重试。',
  UPDATE_SIGNATURE_MISSING: '请将同名 .sig 签名文件和原安装包放在同一文件夹，然后重新导入。',
  UPDATE_READ: '无法读取更新包，请检查文件大小、位置和读取权限。',
  UPDATE_WRONG_PACKAGE: '更新包与当前应用、系统或处理器不匹配，请选择对应的原始发布包。',
  UPDATE_VERSION: '只能使用比当前版本更新的正式发布包，请重新检查版本。',
  UPDATE_INVALID_PACKAGE: '更新包签名或版本校验失败，当前版本保持不变。请重新获取原始更新包。',
  UPDATE_CACHE_WRITE: '无法写入暂存目录，请检查磁盘空间和写入权限后重试。',
  UPDATE_CACHE_INVALID: '暂存的更新包已丢失、损坏或发生变化，未安装。请重新下载或导入。',
}
const updateError = (reason: string, fallback: string) => Object.hasOwn(errors, reason) ? errors[reason] : fallback

// 启动检查未结束时，手动检查复用同一请求，避免桌面端拒绝并发检查。
let pendingCheck: Promise<UpdateCheck> | null = null
function requestUpdateCheck() {
  return pendingCheck ??= checkForUpdate().finally(() => { pendingCheck = null })
}

export function useAppUpdate(persist: () => Promise<void>, cancelUpdate: (attempt: string) => Promise<void>) {
  const [update, setUpdate] = useState<UpdateCheck | null>(null)
  const [updateFeedback, setUpdateFeedback] = useState<UpdateFeedback | null>(null)
  const [checking, setChecking] = useState(false)
  const [starting, setStarting] = useState(isTauri)
  const [operation, setOperation] = useState<Operation | null>(null)
  const [progress, setProgress] = useState<UpdateProgress | null>(null)
  const [cancelled, setCancelled] = useState(false)
  const download = useRef<{ attempt?: string; cancelled?: boolean }>({})
  const checkFeedback = useRef(false)

  useEffect(() => {
    if (!isTauri()) return
    let disposed = false
    void requestUpdateCheck().then(result => { if (!disposed) setUpdate(result) })
      .catch(() => undefined).finally(() => { if (!disposed) setStarting(false) })
    return () => { disposed = true }
  }, [])

  const clearUpdateFeedback = useCallback(() => {
    checkFeedback.current = false
    setUpdateFeedback(null)
  }, [])
  function showError(message: string) { setUpdateFeedback({ role: 'alert', message }) }
  function showStatus(message: string) { setUpdateFeedback({ role: 'status', message }) }

  async function checkUpdate() {
    clearUpdateFeedback()
    checkFeedback.current = true
    setChecking(true)
    setUpdate(null)
    try {
      setUpdate(await requestUpdateCheck())
    } catch (error) {
      if (checkFeedback.current) showError(updateError(updateReason(error), '暂时无法检查更新，请检查网络连接后重试。'))
    } finally {
      setChecking(false)
    }
  }

  async function managePackage(action: 'import' | 'discard') {
    clearUpdateFeedback()
    setOperation(action)
    try {
      if (action === 'discard') {
        await discardUpdate()
        setUpdate(null)
        showStatus('已移除暂存包，原安装文件保留。')
      } else {
        const imported = await importUpdate()
        if (imported) {
          setUpdate(imported)
          showStatus('签名和版本已校验。确认重启前不会安装。')
        }
      }
    } catch (error) {
      showError(updateError(updateReason(error), '未能处理更新包，请确认文件可读后重试。'))
    } finally {
      setOperation(null)
    }
  }

  async function runUpdate(stageOnly = false) {
    if (!update?.version || operation || checking || (stageOnly && update.prepared)) return
    clearUpdateFeedback()
    download.current = {}
    setOperation(stageOnly ? 'prepare' : 'install')
    setProgress(null)
    setCancelled(false)
    if (!stageOnly) {
      try {
        await persist()
      } catch {
        showError('当前内容未能保存，已停止更新。请先保存行程后重试。')
        setOperation(null)
        return
      }
      // Switching conversations does not stop background planning in older ones.
      const status = download.current.cancelled ? null : await readUpdateReadiness().catch(() => null)
      if (download.current.cancelled || status?.ready !== true) {
        if (download.current.cancelled) showStatus('下载已取消。')
        else showError(status?.ready === false ? errors.UPDATE_AGENT_ACTIVE : errors.UPDATE_SERVICE_UNAVAILABLE)
        setOperation(null)
        return
      }
    }
    try {
      let route = ''
      const result = await runDesktopUpdate(update, stageOnly, progress => {
        if (progress.phase === 'downloading') route = downloadedFrom[progress.source] ?? ''
        setProgress(progress)
      }, () => {
        if (download.current.cancelled) throw new Error('UPDATE_CANCELLED')
        download.current.attempt = crypto.randomUUID()
        return download.current.attempt
      })
      if (stageOnly) {
        if (!result?.prepared || result.version !== update.version) throw new Error('UPDATE_CACHE_INVALID')
        setUpdate(result)
        setOperation(null)
        showStatus(`${route}下载完成并通过校验。可以继续使用，准备好后再重启。`)
      }
    } catch (error) {
      const reason = updateReason(error)
      if (reason === 'UPDATE_CACHE_INVALID') setUpdate({ ...update, version: null, invalid: true })
      if (download.current.cancelled || reason === 'UPDATE_CANCELLED') showStatus('下载已取消。')
      else if (!download.current.attempt) showError('未能启动更新，请稍后重试。')
      else showError(updateError(reason, '更新包下载或校验失败，当前版本保持不变。请稍后重试。'))
      setOperation(null)
    } finally {
      download.current = {}
    }
  }

  async function cancelDownload() {
    const { attempt } = download.current
    if (!attempt) {
      download.current.cancelled = true
      setCancelled(true)
      return
    }
    try { await cancelUpdate(attempt) }
    catch {
      if (download.current.attempt === attempt) showError('未能取消下载，请查看当前更新进度。')
    }
  }

  return {
    update, checking, installing: operation !== null, operation, progress, cancelled, updateFeedback,
    canImport: isTauri() && update?.configured !== false, starting,
    clearUpdateFeedback, checkUpdate, runUpdate, cancelDownload, managePackage,
  }
}
