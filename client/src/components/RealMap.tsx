import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import type { Activity, Place, TripDay } from '../types'
import { mountMapTiles, type TileStatus } from './mapTiles'
import './RealMap.css'

const beijing: L.LatLngTuple = [39.916, 116.39]
const markerSize = 34

export function useMapLocation() {
  const [position, setPosition] = useState<L.LatLngTuple>()
  useEffect(() => {
    // 只在本次启动读取一次。权限被拒绝或超时，地图保留北京视角。
    const timer = window.setTimeout(() => {
      navigator.geolocation?.getCurrentPosition(({ coords: { latitude, longitude } }) => {
        if (Math.abs(latitude) <= 85 && Math.abs(longitude) <= 180) setPosition([latitude, longitude])
      }, null, { enableHighAccuracy: true, timeout: 8000 })
    }, 0)
    return () => clearTimeout(timer)
  }, [])
  return position
}

export function isLocated(activity: { place?: Place }) {
  return activity.place?.coordinateSystem === 'wgs84' &&
    Number.isFinite(activity.place.latitude) && Math.abs(activity.place.latitude) <= 85 &&
    Number.isFinite(activity.place.longitude) && Math.abs(activity.place.longitude) <= 180
}

type Props = {
  days: TripDay[]
  lodging?: Place
  activities: Activity[]; selected: string; zoom: number; layers: boolean; onSelect: (id: string) => void
  fitKey: string; showTrip: boolean; position?: L.LatLngTuple
}

export function RealMap({ days, lodging, activities, selected, zoom, layers, onSelect, fitKey, showTrip, position }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const map = useRef<L.Map | null>(null)
  const [retry, setRetry] = useState(0)
  const markers = useRef<L.LayerGroup | null>(null)
  const select = useRef(onSelect)
  const previousZoom = useRef(zoom)
  const moved = useRef(false)
  const savedView = useRef<{ key: string; center: L.LatLng; zoom: number } | null>(null)
  const [status, setStatus] = useState<TileStatus>('loading')
  select.current = onSelect
  const points: { id: string | null; title: string; place?: Place }[] = lodging ? [...activities, { id: null, title: lodging.name, place: lodging }] : activities
  const located = points.filter(isLocated)
  // 空白日只借用整趟行程的范围，不显示其他日期的标记。
  const area = showTrip && !located.some(point => point.id !== null)
    ? [...days.flatMap(day => day.activities).filter(isLocated), ...located] : located
  // 同坐标只错开图标，地理坐标和行程数据保持不变。
  const stayOffset = showTrip && lodging && activities.some(({ place }) =>
    place?.latitude === lodging.latitude && place.longitude === lodging.longitude) ? markerSize + 6 : 0
  const boundsKey = showTrip ? area.map(activity => `${activity.id}:${activity.place!.latitude}:${activity.place!.longitude}`).join('|') : ''
  const viewport = { area, position, showTrip, stayOffset, key: `${fitKey}:${boundsKey}` }
  const view = useRef(viewport)
  view.current = viewport

  function padding(offset = view.current.stayOffset) {
    const size = map.current!.getSize()
    // 给日期栏、行程卡片、聊天框和水滴标记留出空间。
    if (window.innerWidth <= 760) {
      return { paddingTopLeft: L.point(32 + offset, Math.min(146, size.y * .34)), paddingBottomRight: L.point(68, Math.min(120, size.y * .32)) }
    }
    const compact = window.innerWidth <= 1060
    const chatTop = document.querySelector('.companion-area')!.getBoundingClientRect().top
    const bottom = container.current!.getBoundingClientRect().bottom - chatTop
    // 位置蓝点居中，无需为行程的水滴标记额外留高，避免被展开的计划遮住。
    const top = (window.innerHeight <= 540 ? 128 : 156) - (view.current.showTrip ? 0 : markerSize)
    return {
      paddingTopLeft: L.point((compact ? 374 : Math.min(430, size.x * .39)) + offset, top),
      paddingBottomRight: L.point(compact ? 224 : 290, Math.min(bottom + 16, size.y - top - markerSize)),
    }
  }

  function fit() {
    const instance = map.current
    if (!instance) return
    // 隐藏期间切日、换地点或重置过地图时，按新行程取景。
    if (savedView.current?.key === view.current.key) {
      instance.setView(savedView.current.center, savedView.current.zoom, { animate: false })
      return
    }
    savedView.current = null
    const { area, position, showTrip } = view.current
    if (showTrip && area.length) {
      const points = area.map(activity => L.latLng(activity.place!.latitude, activity.place!.longitude))
      instance.fitBounds(L.latLngBounds(points), { ...padding(), maxZoom: 15, animate: false })
    } else if (!showTrip || instance.getZoom() === undefined) {
      instance.setView(position ?? beijing, 15, { animate: false })
      if (position) instance.panInside(position, { ...padding(), animate: false })
    }
    moved.current = false
  }

  useEffect(() => {
    const animate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const instance = L.map(container.current!, { zoomControl: false, zoomSnap: 0.25, minZoom: 3, maxZoom: 19, attributionControl: true,
      fadeAnimation: animate, zoomAnimation: animate, markerZoomAnimation: animate })
    map.current = instance
    instance.attributionControl.setPrefix(false)
    fit()
    markers.current = L.layerGroup().addTo(instance)
    instance.on('movestart', () => { moved.current = true })
    const companion = document.querySelector('.companion-area')!
    const observer = new ResizeObserver(entries => {
      const resized = entries.some(entry => entry.target === container.current)
      // 展开计划时重新取景，聊天或手动拖动、缩放时保持当前视角。
      const refit = !moved.current && !companion.querySelector('.chat-history')
      if (resized) instance.invalidateSize({ animate: false })
      if (refit || (resized && view.current.showTrip)) fit()
      savedView.current = null
    })
    observer.observe(container.current!)
    observer.observe(companion)
    return () => {
      observer.disconnect()
      if (moved.current) savedView.current = { key: view.current.key, center: instance.getCenter(), zoom: instance.getZoom() }
      instance.remove()
      map.current = null; markers.current = null
    }
  }, [])

  useEffect(() => mountMapTiles(map.current!, setStatus), [retry])

  useEffect(() => {
    const instance = map.current
    if (!instance || showTrip || !position) return
    // 迟到的定位不能把用户已经拖动或缩放的地图拉回去。
    if (!moved.current) fit()
    const dot = L.marker(position, {
      icon: L.divIcon({ className: 'device-position', iconSize: [18, 18] }),
      interactive: false, keyboard: false, title: '我的位置',
    }).addTo(instance)
    return () => { dot.remove() }
  }, [position, showTrip])

  useEffect(() => {
    const group = markers.current
    if (!group) return
    group.clearLayers()
    if (!showTrip) return
    located.forEach(activity => {
      const id = activity.id
      const offset = id === null ? stayOffset : 0
      const icon = document.createElement('div')
      const number = document.createElement('span')
      number.className = 'real-map-marker-number'
      number.textContent = id === null ? '住' : String(activities.findIndex(item => item.id === id) + 1)
      icon.append(number)
      if (layers && !offset) {
        const label = document.createElement('span')
        label.className = 'real-map-marker-label'
        label.textContent = activity.title
        icon.append(label)
      }
      const marker = L.marker([activity.place!.latitude, activity.place!.longitude], {
        icon: L.divIcon({ html: icon, className: `real-map-marker ${id === null ? 'is-lodging' : id === selected ? 'is-selected' : ''}`, iconSize: [markerSize, markerSize],
          iconAnchor: [markerSize / 2 + offset, 42], popupAnchor: [-offset, -42] }),
        title: activity.title, zIndexOffset: id === selected ? 1000 : 0,
      }).addTo(group)
      const element = marker.getElement()!
      if (id === null) {
        const info = document.createElement('div')
        info.textContent = [activity.title, activity.place?.address].filter(Boolean).join(' · ')
        element.setAttribute('aria-label', '查看住宿' + activity.title)
        marker.bindPopup(() => {
          // 打开时按当前窗口给行程卡、右侧工具和弹窗边距留位。
          const { paddingTopLeft } = padding(0)
          const { options } = marker.getPopup()!
          options.autoPanPaddingTopLeft = paddingTopLeft
          options.maxWidth = Math.min(300, map.current!.getSize().x - paddingTopLeft.x - 120)
          return info
        }, { autoPanPaddingBottomRight: [72, 16] })
        return
      }
      marker.on('click', () => select.current(id))
      element.setAttribute('aria-label', `查看${activity.title}`)
      element.addEventListener('keydown', event => {
        if (event.key === ' ') { event.preventDefault(); select.current(id) }
      })
    })
  }, [activities, lodging, selected, layers, showTrip])

  useEffect(() => { previousZoom.current = zoom; fit() }, [boundsKey, fitKey])
  useEffect(() => {
    const instance = map.current
    if (!instance || previousZoom.current === zoom) return
    instance.setZoom(instance.getZoom() + Math.sign(zoom - previousZoom.current), { animate: false })
    previousZoom.current = zoom
  }, [zoom])
  useEffect(() => {
    if (!showTrip || savedView.current) return
    const point = located.find(activity => activity.id === selected)?.place
    if (point && map.current) map.current.panInside([point.latitude, point.longitude], { ...padding(), animate: false })
  }, [selected, boundsKey, showTrip])

  return <div className="map-canvas real-map">
    <div ref={container} className="real-map-surface" role="region" aria-label="真实地理地图，可拖动缩放并选择行程地点" />
    {status !== 'ready' && <div className={`real-map-status ${status === 'error' ? 'is-error' : ''}`} role="status">
      {status === 'error' ? <>底图暂时无法完整加载。<button onClick={() => setRetry(count => count + 1)}>重试地图</button></> : '正在加载地图…'}
    </div>}
    {showTrip && points.length > located.length && <p className="real-map-unlocated" role="status">{points.length - located.length} 个地点待定位，暂未显示在地图上。</p>}
  </div>
}
