import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Copy, Images, ZoomIn } from 'lucide-react'
import { previewPlacePhoto, queryPlacePhotos } from '../api'
import type { Place, PlacePhoto } from '../types'
import { Dialog } from './Dialog'

// Only successfully decoded, reviewed thumbnails are reused, in this window only.
const cache = new Map<string, string>()

function Credit({ photo }: { photo: PlacePhoto }) {
  const [feedback, setFeedback] = useState('')
  return <div className="photo-credit">
    <strong>{photo.caption}</strong>
    <span>{photo.author} ·{' '}
      <a href={photo.source_url} target="_blank" rel="noopener noreferrer">原作品</a> ·{' '}
      <a href={photo.license_url} target="_blank" rel="noopener noreferrer">{photo.license}</a></span>
    <span>核查于 {photo.checked_on} · 原图等比缩略</span>
    <button type="button" className="text-button" onClick={async () => {
      try { await navigator.clipboard.writeText(photo.source_url); setFeedback('已复制照片出处') }
      catch { setFeedback('请手动复制 ' + photo.source_url) }
    }}><Copy size={13} />复制照片出处</button>
    <span role="status">{feedback}</span>
  </div>
}

export function PlacePhotos({ city, place }: { city: string; place: Place }) {
  const { id, name, provider } = place
  const target = useMemo(() => ({ city, provider, place_id: id, name }), [city, provider, id, name])
  const [photos, setPhotos] = useState<PlacePhoto[]>()
  const [index, setIndex] = useState(-1)
  const [src, setSrc] = useState<string | null>()
  const [zoom, setZoom] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const current = photos?.[index]

  useEffect(() => {
    const controller = new AbortController()
    queryPlacePhotos(target, controller.signal).then(items => {
      if (!controller.signal.aborted) setPhotos(items)
    }).catch(() => {
      if (!controller.signal.aborted) setPhotos([])
    })
    return () => { controller.abort(); pending.current?.abort() }
  }, [target])

  async function show(next: number) {
    pending.current?.abort()
    setIndex(next)
    const photo = photos?.[next]
    if (!photo) return
    const cached = cache.get(photo.digest)
    setSrc(cached)
    if (cached) return
    const controller = new AbortController()
    pending.current = controller
    try {
      const data = await previewPlacePhoto(target, photo.digest, controller.signal)
      if (!controller.signal.aborted) setSrc(data.startsWith('data:image/jpeg;base64,') ? data : null)
    } catch {
      if (!controller.signal.aborted) setSrc(null)
    }
  }

  if (!photos?.length) return <p className="muted-note">{photos ? '暂无已核实的实景照片' : '正在匹配实景照片…'}</p>

  return <section className="place-photos" aria-label="实景照片">
    <div className="photo-controls">
      <button type="button" className="secondary-button" aria-expanded={!!current} onClick={() => void show(current ? -1 : 0)}>
        <Images size={16} />{current ? '收起实景' : '查看实景'}
      </button>
      {current && photos.length > 1 ? <>
        <button type="button" className="icon-button" aria-label="上一张实景" onClick={() => void show((index + photos.length - 1) % photos.length)}><ChevronLeft size={18} /></button>
        <span aria-live="polite">{index + 1} / {photos.length}</span>
        <button type="button" className="icon-button" aria-label="下一张实景" onClick={() => void show((index + 1) % photos.length)}><ChevronRight size={18} /></button>
      </> : <span>共 {photos.length} 张</span>}
    </div>
    {current ? <figure key={current.digest}>
      {src ? <button type="button" className="photo-view" aria-label="放大实景照片" onClick={() => setZoom(true)}>
        <img src={src} alt={current.caption} onLoad={() => cache.set(current.digest, src)}
          onError={() => { cache.delete(current.digest); setSrc(null) }} />
        <span><ZoomIn size={16} />放大</span>
      </button> : <div className="photo-status" role="status">{src === null ? '实景照片暂时无法加载，仍可查看出处。' : '正在加载实景照片…'}</div>}
      <figcaption><Credit photo={current} /></figcaption>
      {zoom && src && <Dialog title={current.caption} className="photo-zoom" onClose={() => setZoom(false)}>
        <div className="photo-scroll" tabIndex={0} aria-label="放大照片，可滚动查看"><img src={src} alt={current.caption} /></div>
        <Credit photo={current} />
      </Dialog>}
    </figure> : <details>
      <summary>照片出处与许可</summary>
      {photos.map(photo => <Credit key={photo.digest} photo={photo} />)}
    </details>}
  </section>
}
