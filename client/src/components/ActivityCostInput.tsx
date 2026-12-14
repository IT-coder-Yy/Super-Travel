import { useRef, useState } from 'react'

export function ActivityCostInput({ id, amountFen, invalid, onInvalid, onSave, nightly }: {
  id: string; amountFen?: number; invalid?: string; nightly?: boolean; onInvalid: (value: string) => void; onSave: (amount: number | null) => void
}) {
  const label = nightly ? '每晚房费（元）' : '活动费用（元）'
  const field = useRef<HTMLInputElement>(null)
  const [typing, setTyping] = useState<string | null>(null)
  function edit(value: string) {
    setTyping(value)
    if (!value) { onSave(null); return }
    const amount = Number(value)
    if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(amount) ||
      amount < 0 || amount > 1_000_000 || Number(amount.toFixed(2)) !== amount) { onInvalid(value); return }
    onSave(Math.round(amount * 100))
  }
  return <>
    <label className="field-label cost-field">{label}<input id={id} ref={field} aria-label={label} inputMode="decimal" placeholder="未知，请留空"
      aria-invalid={invalid !== undefined || undefined} value={invalid ?? typing ?? (amountFen == null ? '' : amountFen / 100)}
      onChange={event => edit(event.target.value)} onBlur={() => setTyping(null)} />
      <span>{invalid !== undefined ? '费用请填写 0～1000000 元，最多两位小数。' : nightly ? '填每晚所有房间的总价，免费填 0。' : '按用户填写计入小计；确认免费填 0。'}</span></label>
    {invalid !== undefined && <button type="button" className="text-button" onClick={() => { edit(''); field.current?.focus() }}>清空费用</button>}
  </>
}
