import { useState } from 'react'
import { Copy } from 'lucide-react'

export function CopySource({ url, photo = false }: { url: string; photo?: boolean }) {
  const [feedback, setFeedback] = useState('')
  return <>
    <button type="button" className="text-button" onClick={async () => {
      try { await navigator.clipboard.writeText(url); setFeedback(photo ? '已复制照片出处' : '已复制') }
      catch { setFeedback('请手动复制 ' + url) }
    }}><Copy size={photo ? 13 : 14} />{photo ? '复制照片出处' : '复制出处'}</button>
    <span role="status">{feedback}</span>
  </>
}
