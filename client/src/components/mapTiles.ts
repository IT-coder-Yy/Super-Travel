import L from 'leaflet'
import { Labelers, leafletLayer, type View } from 'protomaps-leaflet'
import { travelMapStyle } from './travelMapStyle'

const planet = 'https://tiles.openfreemap.org/planet'
const osm = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors'
const options = { maxZoom: 19, noWrap: true, keepBuffer: 0, updateWhenIdle: true, updateWhenZooming: false }
export type TileStatus = 'loading' | 'ready' | 'error'

async function vectorLayer(signal: AbortSignal, fallback: () => void) {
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
  // 绘图库会吞掉瓦片请求错误并画空白画布。在数据源处识别失败，忽略正常缩放产生的取消。
  const view: View = layer.views.get('')
  const source = view.tileCache.source
  view.tileCache.source = { async get(coords, size) {
    try {
      const tile = await source.get(coords, size)
      if (tile.size) return tile
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
    }
    fallback()
    return new Map()
  } }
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
      ...options, attribution: osm, referrerPolicy: 'strict-origin-when-cross-origin',
    }))
  }

  status('loading')
  timer = window.setTimeout(fallback, 6500)
  vectorLayer(controller.signal, fallback).then(next => {
    if (!controller.signal.aborted) mount(next)
  }).catch(fallback)
  return remove
}
