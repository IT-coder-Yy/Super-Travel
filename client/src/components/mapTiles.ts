import L from 'leaflet'
import { Labelers, leafletLayer, type View } from 'protomaps-leaflet'
import { travelMapStyle } from './travelMapStyle'

const planet = 'https://tiles.openfreemap.org/planet'
const osm = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors'
const options = { maxZoom: 19, noWrap: true, keepBuffer: 0, updateWhenIdle: true, updateWhenZooming: false }
export type TileStatus = 'loading' | 'ready' | 'error'

async function vectorLayer(map: L.Map, signal: AbortSignal, fallback: () => void) {
  // OpenFreeMap 定期更新数据版本，始终从 TileJSON 读当前地址，只允许使用同一地图服务。
  const response = await fetch(planet, { signal })
  if (!response.ok) throw new Error('地图服务不可用')
  const url = (await response.json()).tiles?.[0]
  if (typeof url !== 'string' || !url.startsWith(planet + '/') || !url.includes('{z}/{x}/{y}')) throw new Error('地图地址无效')
  await document.fonts.load('16px "Yozai Regular"').catch(() => {})
  signal.throwIfAborted()
  if (!document.createElement('canvas').getContext('2d')) throw new Error('不支持画布绘制')
  const layer = leafletLayer({
    ...options, ...travelMapStyle(), url, maxDataZoom: 14,
    attribution: '<a href="https://openfreemap.org" target="_blank" rel="noopener noreferrer">OpenFreeMap</a> ' +
      '<a href="https://openmaptiles.org" target="_blank" rel="noopener noreferrer">&copy; OpenMapTiles</a> ' + osm,
  })
  // 大屏上同时可见的图块可能超过库默认的 16 块，避免边缘地名被反复淘汰和重绘。
  layer.labelers = new Labelers(layer.scratch, layer.labelRules, 64, layer.onTilesInvalidated)
  // 绘图库会吞掉请求错误。只有当前视窗仍需的图块失败，才切换备用底图。
  const view: View = layer.views.get('')
  const getTile = view.getDisplayTile.bind(view)
  view.getDisplayTile = async coords => {
    try {
      const tile = await getTile(coords)
      if (tile.data.size) return tile
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
    }
    // Leaflet 在小数缩放时取最近的整数级图块，当前视窗使用缩放后的像素。
    const zoom = map.getZoom()
    if (!signal.aborted && coords.z === Math.round(zoom)) {
      const size = layer.getTileSize().multiplyBy(map.getZoomScale(zoom, coords.z))
      const corner = L.point(coords.x, coords.y).scaleBy(size)
      if (map.getPixelBounds().overlaps(L.bounds(corner, corner.add(size)))) fallback()
    }
    throw new DOMException('图块已失效', 'AbortError')
  }
  return layer as unknown as L.GridLayer
}

export function mountMapTiles(map: L.Map, status: (next: TileStatus) => void) {
  const controller = new AbortController()
  let layer: L.GridLayer | undefined
  let timer: number
  let failed = false

  function mount(next: L.GridLayer) {
    layer = next
    layer.on('loading', () => {
      failed = false
      status('loading')
      clearTimeout(timer)
      timer = window.setTimeout(controller.signal.aborted ? fail : fallback, 12_000)
    })
    layer.on('tileerror', fail)
    layer.on('load', () => {
      clearTimeout(timer)
      status(failed ? 'error' : 'ready')
    })
    layer.addTo(map)
  }
  function fail() {
    failed = true
    status('error')
  }
  function remove() {
    controller.abort()
    clearTimeout(timer)
    layer?.remove().off()
  }
  function fallback() {
    if (controller.signal.aborted) return
    remove()
    mount(L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      ...options, attribution: osm, crossOrigin: 'anonymous', referrerPolicy: 'strict-origin-when-cross-origin',
    }))
  }

  status('loading')
  timer = window.setTimeout(fallback, 6500)
  vectorLayer(map, controller.signal, fallback).then(next => {
    if (!controller.signal.aborted) mount(next)
  }).catch(fallback)
  return remove
}
