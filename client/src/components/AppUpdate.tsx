import { useEffect, useRef } from 'react'
import { Download, FolderOpen, LoaderCircle, RotateCcw } from 'lucide-react'
import type { useAppUpdate } from '../hooks/useAppUpdate'

const sources = {
  mirror: '正在从镜像下载',
  backup: '主镜像未能提供可信更新包，已切换到备用镜像',
  fallback: '镜像未能提供可信更新包，已切换到官方源',
  origin: '正在从官方源下载',
  cache: '正在使用本机暂存包',
  verified: '更新包已通过校验',
}

export function AppUpdate({ state, version, recovering, saving, restartBlocked }: {
  state: ReturnType<typeof useAppUpdate>
  version: string
  recovering: boolean
  saving: boolean
  restartBlocked: string
}) {
  const {
    update, checking, installing, operation, progress, cancelled, updateFeedback,
    canImport, starting, checkUpdate, runUpdate, cancelDownload, managePackage,
  } = state
  const feedback = useRef<HTMLParagraphElement>(null)
  const source = progress?.source
  useEffect(() => { feedback.current?.scrollIntoView({ block: 'nearest' }) }, [updateFeedback, source])
  const staging = operation === 'prepare'
  const active = staging || operation === 'install'
  const busy = checking || installing || recovering
  const label = cancelled ? '已取消更新，正在完成当前操作…'
    : progress?.phase === 'installing' ? '校验完成，正在安装并重启…'
    : progress?.phase === 'storing' ? '正在暂存更新包…'
    : saving && !staging ? '正在保存当前内容…'
    : update?.prepared ? '正在重新校验暂存包…'
    : progress?.percent == null ? '正在下载并校验…' : `下载中 ${Math.round(progress.percent)}%`
  return <section>
    <h3>客户端更新 <span className="version">v{version}</span></h3>
    {!update?.prepared && <>
      <p>可以先下载，稍后保存行程并重启更新。</p>
      <button className="secondary-button" onClick={() => void checkUpdate()} disabled={busy}>
        {checking ? <LoaderCircle size={16} className="spin" /> : <RotateCcw size={16} />}
        {checking ? '正在检查' : '检查更新'}
      </button>
      {canImport && <>
        <button className="text-button" disabled={busy || starting} onClick={() => void managePackage('import')}>
          <FolderOpen size={14} /> {operation === 'import' ? '正在导入…' : '导入签名包'}
        </button>
        <p className="muted-note">{starting ? '启动检查结束后可导入本地更新包。' : '选择 Windows 的 .exe、Mac 的 .app.tar.gz 或 Linux 的 .AppImage。同名 .sig 签名文件须放在同一目录。导入后不会自动安装。'}</p>
      </>}
    </>}
    {update && <div className="update-result">
      {!update.configured ? <p>更新源尚未配置。发布仓库与签名配置完成后即可检查新版本。</p>
        : update.invalid ? <>
          <p>暂存包未通过复核，无法安装。请重新下载或导入。</p>
          {update.prepared && <button className="text-button" disabled={busy} onClick={() => void managePackage('discard')}>移除暂存包</button>}
        </> : update.version ? <>
        <strong>{update.prepared ? '已暂存更新' : '发现新版本'} v{update.version}</strong>
        {update.prepared
          ? <p>暂存包已通过校验，尚未确认是否为最新版本。保存并重启前会再次校验。关闭设置可继续使用当前版本。</p>
          : <p className="release-notes">{update.body || '此版本没有附加更新说明。'}</p>}
        {!update.prepared && !active && <p>{update.backupMirror ? '优先从镜像下载，失败后依次尝试备用镜像和官方源。'
          : update.mirror ? '优先从镜像下载，失败后切换到官方源。' : '从官方源下载。'}</p>}
        {restartBlocked && !active && <p className="muted-note">{restartBlocked}</p>}
        <button className="primary-button" onClick={() => void runUpdate()} disabled={busy || !!restartBlocked}>
          {operation === 'install' ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />}
          {operation === 'install' ? label : update.prepared ? '保存并重启更新' : '保存并更新'}
        </button>
        {update.prepared
          ? <button className="text-button" disabled={busy} onClick={() => void managePackage('discard')}>移除暂存包</button>
          : <button className="text-button" disabled={busy} onClick={() => void runUpdate(true)}>{staging ? label : '仅下载，稍后重启'}</button>}
        {active && !update.prepared && <button className="text-button" disabled={cancelled || !!progress && progress.phase !== 'downloading'} onClick={() => void cancelDownload()}>取消下载</button>}
      </> : <p>当前已是最新版本。</p>}
    </div>}
    {updateFeedback ? <p ref={feedback} role={updateFeedback.role} className={`update-feedback ${updateFeedback.role === 'alert' ? 'inline-error' : 'muted-note'}`}>
      {updateFeedback.message}
    </p> : active && source && <p ref={feedback} role="status" className="update-feedback muted-note">{sources[source]}</p>}
  </section>
}
