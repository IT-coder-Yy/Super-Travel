import { useEffect, useState } from 'react'
import { BookOpen, ExternalLink } from 'lucide-react'
import { queryBookingGuides } from '../api'
import type { Activity, GuideReceipt, GuideResult, GuideSource, GuideVisit } from '../types'
import type { BookingSuggestion } from './BookingEditor'
import { CopySource } from './CopySource'

const pending: Record<string, string> = {
  ambiguous: '请核对场馆、馆区或票种', conflict: '当地公告有冲突', unavailable: '本地攻略暂不可用',
  expired: '攻略已过期', not_yet_valid: '规则尚未生效', out_of_range: '参观日期不适用',
  pending: '尚未核实预约规则', not_found: '本地暂未收录这个地点',
}

function useGuides(city: string, venues: GuideVisit[]) {
  const body = JSON.stringify({ city, venues })
  const [response, setResponse] = useState<{ body: string; results: GuideResult[] }>()
  useEffect(() => {
    const controller = new AbortController()
    queryBookingGuides(body, controller.signal).then(({ results }) => {
      if (!controller.signal.aborted) setResponse({ body, results })
    }).catch(() => {
      if (!controller.signal.aborted) setResponse({ body, results: [] })
    })
    return () => controller.abort()
  }, [body])
  return response?.body === body ? response.results : undefined
}

export function Source({ source, offline }: { source: Omit<GuideSource, 'query'>; offline?: boolean }) {
  const url = source.source_url
  if (!url?.startsWith('https://')) return null
  return <div className="guide-source">
    <span>核查于 {source.checked_on} · 版本 {source.version}</span>
    {offline ? <span>{source.source_title}</span>
      : <a tabIndex={0} href={url} target="_blank" rel="noopener noreferrer">{source.source_title} <ExternalLink size={13} /></a>}
    <CopySource key={url} url={url} />
  </div>
}

function historical(saved: GuideSource | undefined, row?: GuideResult) {
  return !!saved?.source_url && (row?.status !== 'matched' || saved.id !== row.id || saved.version !== row.version ||
    saved.checked_on !== row.checked_on || saved.source_url !== row.source_url)
}

function Rule({ row, saved }: { row?: GuideResult; saved?: GuideSource }) {
  if (saved && historical(saved, row)) return <>
    <strong>历史依据 · 待复核</strong>
    <div>原攻略已更新、过期或暂不可用。请核对官方最新说明。</div>
    <Source source={saved} />
  </>
  if (row?.status !== 'matched') {
    let reason = pending[row?.status ?? 'unavailable']
    if (row?.missing?.includes('visit_date')) reason = '请补充到访日期以核对公告适用期'
    if (row?.status === 'not_found' && row.query.ticket) reason = '本地暂未收录这个票种的预约规则'
    return <>
      <strong>{row?.query.ticket && row.query.ticket + ' · '}预约待核实</strong>
      <div>{reason}。{Object.values(row?.options ?? {}).flat().join('、')}</div>
    </>
  }
  return <>
    <strong>{row.requirement}</strong>
    <div>{row.scope}</div>
    <div>预约渠道　{row.channel ?? '待核实'}</div>
    <div>放票说明　{row.release ?? (row.release_time ? `提前 ${row.release_days} 天 ${row.release_time}（北京时间）` : '暂无固定放票说明')}</div>
    {(row.admit_from || row.admit_until) && <div>入园时段　{[row.admit_from && row.admit_from + ' 起', row.admit_until && row.admit_until + ' 前'].filter(Boolean).join('，')}</div>}
    {row.admission && <div>入园须知　{row.admission}</div>}
    {row.special && <div>特殊情况　{row.special}</div>}
    {row.refund && <div>退改说明　{row.refund}</div>}
    <Source source={row} />
  </>
}

function ReceiptRules({ city, items }: GuideReceipt) {
  const unique = [...new Map(items.map(item => [JSON.stringify(item.query), item])).values()]
  const rows = useGuides(city, unique.map(item => item.query))
  if (!rows) return <span role="status">正在核对本地攻略…</span>
  return <>{unique.map((item, index) => <section key={index} className="booking-guide">
    <b>{[item.query.name, item.query.branch, item.query.ticket, item.query.visit_date].filter(Boolean).join(' · ')}</b>
    <Rule row={rows[index]} saved={item} />
  </section>)}</>
}

export function GuideReply({ receipt, latest }: { receipt: GuideReceipt; latest: boolean }) {
  const [open, setOpen] = useState(latest && receipt.items.length === 1)
  return <details className="guide-reply" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看本地预约攻略</summary>
    {open && <ReceiptRules {...receipt} />}
  </details>
}

function releaseFor(row: GuideResult | undefined, date?: string) {
  const days = row?.release_days, time = row?.release_time
  if (!time || days == null || !['必须预约', '部分需要'].includes(row.requirement)) return { label: '没有可用的固定放票时刻，可手填提醒。' }
  if (!Number.isSafeInteger(days) || days < 1) return { label: '此放票规则无法用整天提前量表示，可手填提醒。' }
  let label = '待补出发日期'
  if (date) {
    const release = new Date(Date.parse(date + 'T00:00:00Z') - days * 86_400_000)
    if (!(release.getUTCFullYear() >= 1)) return { label: '无法计算放票日期，可手填提醒。' }
    const day = release.toISOString().slice(0, 10)
    if (Date.parse(day + 'T' + time + ':00+08:00') <= Date.now()) return { label: '已过放票时刻，请先核实余票，可手填提醒。' }
    label = day + ' ' + time + '（北京时间）'
  }
  return { label, amount: days, time }
}

type Props = {
  activity: Activity; city: string; date?: string; saved?: GuideSource; disabled: boolean
  onAdd: (suggestion: BookingSuggestion) => void
}

export function BookingGuide({ activity, city, date, saved, disabled, onAdd }: Props) {
  const { name, id } = activity.place!
  const previous = saved?.query.place_id === id && saved.query.name === name && saved.query.visit_date === date ? saved : undefined
  const rows = useGuides(city, [previous?.query ?? { name, place_id: id, visit_date: date }])
  const row = rows?.[0]
  const current = historical(previous, row) ? undefined : row
  const release = releaseFor(current, date)
  const conflict = (current?.admit_from && activity.time < current.admit_from) || (current?.admit_until && activity.time >= current.admit_until)
  return <section className="booking-guide" aria-label="预约攻略">
    <h3><BookOpen size={17} />本地攻略</h3>
    {rows ? <Rule row={row} saved={previous} /> : <span role="status">正在核对本地攻略…</span>}
    {conflict && <strong>当前到访时间不在入园时段内，请核对日程。</strong>}
    <div>请以官方临时公告和实际余票为准。查到攻略不代表已预约。</div>
    {current?.requirement !== '无需预约' && current?.requirement !== '暂停开放' && <>
      {rows && <div className="guide-release">{release.amount && '建议提醒　'}{release.label}</div>}
      <button type="button" className="secondary-button" disabled={disabled} aria-haspopup="dialog" onClick={event => {
        // WebKit 触控不会自动聚焦按钮。先记住入口，关闭订票窗口时才能回到这里。
        event.currentTarget.focus({ preventScroll: true })
        const { amount, time } = releaseFor(current, date)
        onAdd({ name: (name + '门票').slice(0, 200), amount, time })
      }}>{release.amount ? '添加订票提醒' : '手填订票提醒'}</button>
    </>}
  </section>
}
