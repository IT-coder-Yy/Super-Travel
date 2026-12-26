import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, FastForward, MapPin, Pause, Play, RotateCcw, Route } from 'lucide-react'
import { examples, hasSnapshot } from '../replay'
import { Source } from './BookingGuide'
import { Dialog } from './Dialog'
import './Replay.css'

const stepMs = 2200

type Example = typeof examples[number]
type Prefill = { title: string; input: string }
type Props = {
  onExit: () => void
  onCreate: (draft: Prefill) => Promise<string | undefined>
  ready: boolean
  creating: boolean
}

export function Replay({ onExit, onCreate, ready, creating }: Props) {
  const [current, select] = useState(examples[0])
  const [draft, setDraft] = useState<Prefill>()
  const [error, setError] = useState<string>()
  function prepare() {
    setError(undefined)
    setDraft({ title: current.city + ' ' + current.result.length + ' 天旅行',
      input: `我想去${current.city}玩 ${current.result.length} 天，喜欢${current.theme}。` })
  }
  return <><Dialog title="行程示例" closeLabel="退出示例" onClose={onExit} className="replay">
    <div className="replay-catalog" role="group" aria-label="选择示例">
      <strong>只读{current && ` · ${current.recorded} 录制`}</strong>
      {examples.map(item => <button type="button" key={item.id} aria-pressed={item === current}
        onClick={() => select(item)}>{item.title}</button>)}
    </div>
    {current ? <Playback key={current.id} item={current} onPrepare={prepare} /> : <p className="empty-state" role="alert">暂无可播放的示例，请退出后继续使用工作台。</p>}
  </Dialog>
  {draft && <Dialog title="以此创建行程" busy={creating} onClose={() => setDraft(undefined)}>
    <div className="new-trip-content">
      <p>只带入目的地、天数和主题。确认后创建空白会话，发送需求后才开始规划。</p>
      <label className="field-label">会话名称<input maxLength={80} disabled={creating} value={draft.title}
        onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
      <label className="field-label">旅行需求<input autoFocus maxLength={4000} disabled={creating} value={draft.input}
        onChange={event => setDraft({ ...draft, input: event.target.value })} /></label>
      {!ready && <p className="muted-note">请先连接本地服务再创建会话。</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="text-button" disabled={creating} onClick={() => setDraft(undefined)}>取消</button>
        <button className="primary-button" disabled={!ready || creating || !draft.title.trim() || !draft.input.trim()}
          onClick={async () => setError(await onCreate(draft))}>{creating ? '正在创建…' : '确认创建'}</button>
      </div>
    </div>
  </Dialog>}</>
}

function Playback({ item, onPrepare }: { item: Example; onPrepare: () => void }) {
  const content = useRef<HTMLDivElement>(null)
  const [elapsed, setElapsed] = useState(0)
  const [speed, setSpeed] = useState(1)
  const [paused, setPaused] = useState(false)
  const duration = item.steps.length * stepMs
  const count = Math.floor(elapsed / stepMs)
  const done = elapsed >= duration
  const stops = item.result.flatMap(day => day.stops)
  useLayoutEffect(() => { if (done) content.current?.scrollTo(0, 0) }, [done])
  useEffect(() => {
    if (done || paused) return
    let previous = performance.now()
    const timer = window.setInterval(() => {
      const now = performance.now()
      const delta = (now - previous) * speed
      previous = now
      setElapsed(value => Math.min(duration, value + delta))
    }, 100)
    return () => window.clearInterval(timer)
  }, [done, paused, speed, duration])

  return <>
    <div className="replay-content" ref={content}>
      <section aria-label="规划步骤">
        <h3>录制步骤摘要</h3>
        <p className="replay-request">{item.city} · {item.result.length} 天 · {item.theme}</p>
        <ol className="replay-steps">
          {item.steps.map((step, i) => <li key={step.order} aria-current={count === i ? 'step' : undefined}>
            <span>{i < count ? <Check size={16} /> : step.order}</span>
            <div><b>{step.title}</b>{i < count && <p>{step.text}</p>}</div>
          </li>)}
        </ol>
      </section>
      <section className="replay-result" aria-label="行程结果">
        {done ? <>
          <div className="replay-heading">
            <h3><MapPin size={18} />录制时信息 · {stops.length} 站</h3>
            <button className="primary-button" onClick={onPrepare}>以此创建行程</button>
          </div>
          <p>预约攻略为整理时补充，仅供参考。</p>
          {!stops.some(stop => hasSnapshot(stop.guide)) && <p>本例未附预约攻略，预约要求待核实。</p>}
          {item.result.map((day, i) => <section className="replay-day" key={i}>
            <h4>第 {i + 1} 天 · {day.date}</h4>
            <p>{day.start}</p>
            {day.stops.map(({ time, name, address, route, guide }) => <div className="replay-stop" key={time}>
              <time>{time}</time>
              <div><b>{name}</b><p>{address}</p>
                {hasSnapshot(guide) && <aside>
                  <b>预约攻略 · 整理时补充</b>
                  {Date.now() > Date.parse(guide.reviewBy + 'T23:59:59.999+08:00') && <strong>历史信息，出行前请复核</strong>}
                  <p>{guide.text}</p><p>适用期 · {guide.period}</p>
                  <Source source={guide} offline />
                </aside>}
                {route && <small>↓ {route}</small>}
              </div>
            </div>)}
          </section>)}
          <h4>录制时待确认</h4>
          {item.notes.map(note => <p key={note}>{note}</p>)}
          <p>不含实时价格。请核对门票、景点开放时间、交通接驳、餐厅营业时间与排队情况。</p>
        </> : <div className="replay-preview">
          <Route size={48} strokeWidth={1.4} />
          <h3>{item.title}</h3><p>共 {stops.length} 站，播放完成后查看行程</p>
        </div>}
        <small>出行前请重新核实预约、价格、交通和开放情况。</small>
      </section>
    </div>
    <div className="replay-controls">
      <progress aria-label="播放进度" max={duration} value={elapsed} />
      <span role="status">{done ? '已完成' : paused ? '已暂停' : '播放中'} · {count}/{item.steps.length}</span>
      <button className="primary-button" aria-disabled={done} onClick={() => !done && setPaused(!paused)}>
        {paused && !done ? <><Play size={16} />继续</> : <><Pause size={16} />暂停</>}
      </button>
      <div role="group" aria-label="播放速度">{[1, 2].map(rate =>
        <button key={rate} aria-pressed={rate === speed} onClick={() => setSpeed(rate)}>{rate}×</button>)}</div>
      <button className={done ? 'primary-button' : 'text-button'} onClick={() => { content.current?.scrollTo(0, 0); setElapsed(0); setPaused(false) }}>
        <RotateCcw size={16} />重播
      </button>
      <button className="text-button" aria-disabled={done} onClick={() => setElapsed(duration)}><FastForward size={16} />跳到结果</button>
    </div>
  </>
}
