import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Copy, Images, ZoomIn } from 'lucide-react'
import { ApiError, previewPlacePhoto, queryPlacePhotos, searchPlacePhoto, type OnlinePhoto } from '../api'
import type { Activity, Place, PlacePhoto } from '../types'
import { Dialog } from './Dialog'
import { isLocated } from './RealMap'

// Only successfully decoded, reviewed thumbnails are reused, in this window only.
const cache = new Map<string, string>()

type PhotoResult = Awaited<ReturnType<typeof searchPlacePhoto>> | 'error' | 'invalid' | undefined
type Lookup = { result: PhotoResult; setResult: (value: PhotoResult) => void }

async function loadPhoto(city: string, place: Place, signal: AbortSignal) {
  // Skip an effect discarded by React before it can start a request.
  await Promise.resolve()
  if (signal.aborted) return null
  const result = await searchPlacePhoto(city, place, signal)
  if (!result || signal.aborted) return null
  if (!result.src.startsWith('data:image/jpeg;base64,')) return 'error' as const
  const image = new Image()
  image.src = result.src
  await image.decode()
  return result
}

export function useTripPhotos(conversationId: string | undefined, city: string | undefined, activities: Activity[]) {
  const [results, setResults] = useState<Record<string, PhotoResult>>({})
  const pending = useRef(new Map<string, AbortController>())
  const key = (p: Place) => JSON.stringify([conversationId, city, p.provider, p.id, p.name, p.latitude, p.longitude, p.coordinateSystem])

  useEffect(() => {
    setResults({})
    return () => {
      for (const controller of pending.current.values()) controller.abort()
      pending.current.clear()
    }
  }, [conversationId, city])

  useEffect(() => {
    if (!conversationId || !city) return
    const places = new Map<string, Place>()
    for (const activity of activities) {
      if (activity.place && isLocated(activity)) places.set(key(activity.place), activity.place)
    }
    // Keep a completed request reserved until this render has its result.
    for (const [id, controller] of pending.current) {
      if (!places.has(id)) controller.abort()
      else if (results[id] === undefined) continue
      pending.current.delete(id)
    }
    for (const [id, place] of places) {
      if (pending.current.size >= 2) break
      if (results[id] !== undefined || pending.current.has(id)) continue
      const controller = new AbortController()
      pending.current.set(id, controller)
      loadPhoto(city, place, controller.signal).catch((error): PhotoResult =>
        error instanceof ApiError && error.status === 422 ? 'invalid' : 'error'
      ).then(result => {
        if (controller.signal.aborted) return
        setResults(items => ({ ...items, [id]: result }))
      })
    }
  })

  return (place?: Place): Lookup => {
    const id = place && key(place)
    return { result: id ? results[id] : undefined, setResult(value) {
      if (!id) return
      pending.current.get(id)?.abort()
      setResults(items => ({ ...items, [id]: value }))
    } }
  }
}

function Credit({ photo }: { photo: PlacePhoto | OnlinePhoto }) {
  const [feedback, setFeedback] = useState('')
  return <div className="photo-credit">
    <strong>{photo.caption}</strong>
    <span>{photo.author} ·{' '}
      <a href={photo.source_url} target="_blank" rel="noopener noreferrer">原作品</a> ·{' '}
      <a href={photo.license_url} target="_blank" rel="noopener noreferrer">{photo.license}</a></span>
    <span>{'checked_on' in photo ? '核查于 ' + photo.checked_on : '在线参考图 · 检索于 ' + photo.retrieved_on} · 原图等比缩略</span>
    <button type="button" className="text-button" onClick={async () => {
      try { await navigator.clipboard.writeText(photo.source_url); setFeedback('已复制照片出处') }
      catch { setFeedback('请手动复制 ' + photo.source_url) }
    }}><Copy size={13} />复制照片出处</button>
    <span role="status">{feedback}</span>
  </div>
}

export function PlacePhotos({ city, place, result, setResult }: { city: string; place: Place } & Lookup) {
  const { id, name, provider } = place
  const target = useMemo(() => ({ city, provider, place_id: id, name }), [city, provider, id, name])
  const [reviewed, setReviewed] = useState<PlacePhoto[]>()
  const [selection, setSelection] = useState<string | null>()
  const [preview, setPreview] = useState<string | null>()
  const [zoom, setZoom] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const found = typeof result === 'object' ? result : undefined
  const located = isLocated({ place })
  const loading = located && result === undefined
  const catalog = reviewed ?? []
  const photos = found && !catalog.some(p => p.digest === found.photo.digest || p.source_url === found.photo.source_url)
    ? [...catalog.slice(0, 2), found.photo] : catalog
  const foundPhotoIndex = photos.findIndex(photo => photo.digest === found?.photo.digest)
  // A late local lookup must not change which work the user opened or collapsed.
  const index = selection === undefined ? foundPhotoIndex : photos.findIndex(photo => photo.digest === selection)
  const current = photos[index]
  const src = index === foundPhotoIndex ? found?.src : loading && index === 0 && !preview ? undefined : preview

  useEffect(() => {
    const controller = new AbortController()
    queryPlacePhotos(target, controller.signal).then(items => {
      if (!controller.signal.aborted) setReviewed(items)
    }).catch(() => {
      if (!controller.signal.aborted) setReviewed([])
    })
    return () => { controller.abort(); pending.current?.abort() }
  }, [target])

  async function show(next: number) {
    pending.current?.abort()
    const photo = photos[next]
    setSelection(photo?.digest ?? null)
    if (!photo || next === foundPhotoIndex || !('checked_on' in photo)) return
    // The automatic lookup already downloads the first reviewed thumbnail.
    const cached = cache.get(photo.digest)
    if (loading && next === 0) { setPreview(cached ?? null); return }
    setPreview(cached)
    if (cached) return
    const controller = new AbortController()
    pending.current = controller
    try {
      const data = await previewPlacePhoto(target, photo.digest, controller.signal)
      if (!controller.signal.aborted) setPreview(data.startsWith('data:image/jpeg;base64,') ? data : null)
    } catch {
      if (!controller.signal.aborted) setPreview(null)
    }
  }

  if (!reviewed && !found) return <p className="muted-note">正在匹配实景照片…</p>
  if (!photos.length && !located) return <p className="muted-note">暂无已核实的实景照片</p>

  return <section className="place-photos" aria-label="实景照片">
    {located && !found && <div className="photo-controls photo-search-status" role="status">
      {result === undefined ? '正在查找实景…' : result === 'invalid' ? '城市或地点信息不适合在线查找'
        : result === 'error' ? '在线查找暂时不可用' : '未找到可靠的实景照片'}
      {result !== undefined && result !== 'invalid' && <button type="button" className="text-button" disabled={index === 0 && preview === undefined} onClick={() => setResult(undefined)}>重试在线查找</button>}
    </div>}
    {photos.length > 0 && <div className="photo-controls">
      <button type="button" className="secondary-button" aria-expanded={!!current} onClick={() => void show(current ? -1 : Math.max(0, foundPhotoIndex))}>
        <Images size={16} />{current ? '收起实景' : '查看实景'}
      </button>
      {current && photos.length > 1 ? <>
        <button type="button" className="icon-button" aria-label="上一张实景" onClick={() => void show((index + photos.length - 1) % photos.length)}><ChevronLeft size={18} /></button>
        <span aria-live="polite">{index + 1} / {photos.length}</span>
        <button type="button" className="icon-button" aria-label="下一张实景" onClick={() => void show((index + 1) % photos.length)}><ChevronRight size={18} /></button>
      </> : <span>共 {photos.length} 张</span>}
    </div>}
    {current ? <figure key={current.digest}>
      {src ? <button type="button" className="photo-view" aria-label="放大实景照片" onClick={() => setZoom(true)}>
        <img src={src} alt={current.caption} onLoad={() => {
          if (!('checked_on' in current)) return
          cache.set(current.digest, src)
          if (located && !found) setResult({ photo: current, src })
        }}
          onError={() => { cache.delete(current.digest); setPreview(null) }} />
        <span><ZoomIn size={16} />放大</span>
      </button> : <div className="photo-status" role="status">{src === null ? '实景照片暂时无法加载，仍可查看出处。' : '正在加载实景照片…'}</div>}
      <figcaption><Credit photo={current} /></figcaption>
      {zoom && src && <Dialog title={current.caption} className="photo-zoom" onClose={() => setZoom(false)}>
        <div className="photo-scroll" tabIndex={0} aria-label="放大照片，可滚动查看"><img src={src} alt={current.caption} /></div>
        <Credit photo={current} />
      </Dialog>}
    </figure> : photos.length > 0 && <details>
      <summary>照片出处与许可</summary>
      {photos.map(photo => <Credit key={photo.digest} photo={photo} />)}
    </details>}
  </section>
}
