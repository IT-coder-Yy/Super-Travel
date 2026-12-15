import {
  CenteredTextSymbolizer, CircleSymbolizer, FlexSymbolizer, GroupSymbolizer, LineLabelPlacement,
  LineLabelSymbolizer, LineSymbolizer, OffsetTextSymbolizer, Padding, PolygonSymbolizer, createPattern, linear,
  type Filter, type LabelRule, type LabelSymbolizer, type PaintRule,
} from 'protomaps-leaflet'

// 纹理只画在实际林地和水域内。固定笔触让相同地块在拖动、缩放后保持一致。
function woodland() {
  return createPattern(256, 256, (_, ctx) => {
    let seed = 168
    const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
    const colors = ['#66996910', '#fffef319', '#66996914', '#e5ffc818']
    for (let i = 0; i < 245; i++) {
      const x = random() * 256, y = random() * 256, s = 6 + random() * 40
      ctx.fillStyle = colors[i % colors.length]
      for (const dx of [-256, 0, 256]) for (const dy of [-256, 0, 256]) {
        ctx.save()
        ctx.translate(x + dx, y + dy)
        ctx.beginPath()
        ctx.moveTo(-s, 0)
        ctx.bezierCurveTo(-s / 2, -s * .8, 0, -s * 1.5, s * .5, -s * .4)
        ctx.lineTo(s, 0)
        ctx.quadraticCurveTo(0, -s * .25, -s, s * .18)
        ctx.fill()
        ctx.restore()
      }
    }
    for (let i = 0; i < 39; i++) {
      ctx.save()
      ctx.translate(8 + random() * 240, 18 + random() * 232)
      const size = .25 + random() * .8
      ctx.scale(size, size)
      ctx.fillStyle = '#66996998'
      ctx.fillRect(-.8, -13, 1.6, 13)
      ctx.fillStyle = i % 2 ? '#6699695c' : '#66996973'
      ctx.beginPath()
      ctx.ellipse(0, -10, 5.5, 7.7, 0, 0, 2 * Math.PI)
      ctx.fill()
      ctx.restore()
    }
  })
}

function ripples() {
  return createPattern(256, 256, (_, ctx) => {
    ctx.fillStyle = '#ffffff55'
    for (const [x, y] of [[30, 61], [182, 36], [104, 154], [219, 201], [28, 232]]) {
      ctx.fillRect(x, y, 16, 1)
      ctx.fillRect(x + 8, y + 4, 5, 1)
      ctx.fillRect(x + 20, y, 4, 1)
    }
  })
}

function landmark(park: boolean): LabelSymbolizer {
  return { place(_, geom, feature) {
    const anchor = geom[0][0], h = park ? 13 : 20
    const draw = (ctx: CanvasRenderingContext2D) => {
      ctx.lineJoin = 'round'
      ctx.strokeStyle = '#ffffffce'
      if (park) {
        ctx.fillStyle = '#52886a'
        ctx.fillRect(-6, -6, 2, 13)
        ctx.fillRect(4, -6, 2, 13)
        const trees = new Path2D('M-5 -12L-13 3H3Z M5 -16L-5 3H15Z')
        ctx.fill(trees)
        ctx.stroke(trees)
        return
      }
      const tower = String(feature.props.name).endsWith('塔')
      const roof = new Path2D('M-20 -12Q-10 -11 0 -20Q10 -11 20 -12L15 -8H-15Z')
      ctx.fillStyle = '#70919c'
      ctx.fillRect(-17, 10, 34, 4)
      for (let i = 0; i < (tower ? 4 : 2); i++) {
        ctx.save()
        ctx.translate(0, 10 - i * (tower ? 8 : 12))
        ctx.scale((tower ? .65 : 1) - i * .08, tower ? .72 : 1)
        ctx.fillStyle = '#4c6577'
        ctx.fillRect(-12, -9, 24, 9)
        ctx.fillStyle = '#fff1d6'
        for (let x = -10; x < 10; x += 6) ctx.fillRect(x, -7, 3, 6)
        ctx.fillStyle = '#ae745d'
        ctx.fillRect(-12, -3, 24, 2)
        ctx.fillStyle = '#365770'
        ctx.stroke(roof)
        ctx.fill(roof)
        ctx.fillStyle = '#edbd75'
        ctx.fillRect(-1, -22, 2, 4)
        ctx.restore()
      }
    }
    return [{ anchor, bboxes: [{ minX: anchor.x - 18, minY: anchor.y - h - 3, maxX: anchor.x + 18, maxY: anchor.y + h - 4 }], draw }]
  } }
}

const ink = '#455148', teal = '#277c82', paper = '#fffcf5'
const labelProps = ['name:zh-Hans', 'name:zh', 'name']
function label(size: number, fill = ink) {
  return { font: `${size}px "Yozai Regular", "Microsoft YaHei", sans-serif`, labelProps, fill, stroke: '#fffffff5', width: 2.5 }
}

const lakeText = new CenteredTextSymbolizer({ ...label(30, '#fff'), stroke: '#277c8245', width: 1.5 })
const lake: LabelSymbolizer = {
  place(layout, geom, feature) {
    // 同一片湖面可能横跨多块地图，只在一处写湖名。
    const middle = geom[0][Math.floor(geom[0].length / 2)]
    return lakeText.place(layout, [[middle]], feature)?.map(item => ({
      ...item, deduplicationKey: String(feature.props.name), deduplicationDistance: 530,
    }))
  },
}

function dot(size: number, fill = ink) {
  return new GroupSymbolizer([
    new CircleSymbolizer({ radius: 3.5, fill, stroke: '#fff', width: 2 }),
    new OffsetTextSymbolizer({ ...label(size, fill), offsetX: 7 }),
  ])
}

function road(size: number) {
  return new LineLabelSymbolizer({ ...label(size, '#715e4f'), repeatDistance: 420, maxLabelChars: 12, position: LineLabelPlacement.Center })
}

function kinds(list: string): Filter {
  const classes = list.split(' ')
  return (_, { props }) => classes.includes(String(props.class))
}

// OpenMapTiles 的道路、水系和地名均使用真实几何。按优先级避让地名，放大后再补上次要标注。
export function travelMapStyle() {
  const paintRules: PaintRule[] = [], labelRules: LabelRule[] = []
  function area(dataLayer: string, classes: string, fill: string, options: ConstructorParameters<typeof PolygonSymbolizer>[0] = {}, minzoom = 0) {
    paintRules.push({ dataLayer, minzoom, filter: classes ? kinds(classes) : undefined, symbolizer: new PolygonSymbolizer({ fill, ...options }) })
  }
  function line(classes: string, color: string, width: number | ((z: number) => number), minzoom: number, dash?: number[]) {
    paintRules.push({ dataLayer: 'transportation', minzoom, filter: kinds(classes),
      symbolizer: new LineSymbolizer({ color, width, lineCap: 'round', lineJoin: 'round', dash, dashWidth: width, dashColor: color }) })
  }
  const trees = woodland()
  area('landuse', 'residential', '#f1e7d6')
  area('landuse', 'commercial retail industrial', '#f2dfcd')
  area('landuse', 'school university hospital', '#f1f1ea')
  area('landcover', 'grass scrub farmland wetland', '#d5e2b9')
  area('landuse', 'park recreation_ground golf_course playground', '#c5ddae')
  area('landcover', 'grass', '', { pattern: trees, opacity: .5 }, 13)
  area('landcover', 'wood', '#adcfa3')
  area('landcover', 'wood', '', { pattern: trees }, 12)
  area('building', '', '#ebdecb', { opacity: .8 }, 15)
  paintRules.push({ dataLayer: 'waterway', filter: kinds('river canal'),
    symbolizer: new LineSymbolizer({ color: '#92d5d1', width: linear([[9, 1.5], [14, 3], [17, 9]]) }) })
  area('water', '', '#9adad6', { stroke: '#82c8c4', width: .9 })
  area('water', '', '', { pattern: ripples() }, 12)
  line('ferry', '#ffffffdd', 1.35, 11, [3, 4])
  line('pier', paper, 1.8, 14)
  line('path', '#ffffff88', linear([[14, .7], [16, 1.6], [18, 3]]), 14)
  line('service', '#ffffffd5', linear([[14, 1.1], [16, 2.7], [19, 9]]), 14)
  line('minor', paper, linear([[12, .8], [14, 2], [16, 4], [19, 13]]), 12)
  for (const [classes, base, color] of [['secondary tertiary', 3.9, paper], ['primary trunk motorway', 5.2, '#ffe1a8']] as const) {
    const width = (z: number) => Math.max(1, base * 2 ** ((z - 14) * .34))
    line(classes, '#dfcdb7', z => width(z) + 1.5, 9)
    line(classes, color, width, 9)
  }

  function name(dataLayer: string, classes: string, minzoom: number, padding: number, symbolizer: LabelSymbolizer,
    include?: (title: string, rank: number, translations: number) => boolean, maxzoom = 19) {
    const matches = kinds(classes)
    labelRules.push({ dataLayer, minzoom, maxzoom, symbolizer: new Padding(padding, symbolizer),
      filter: (z, feature) => {
        if (!matches(z, feature)) return false
        const p = feature.props
        const title = String(p['name:zh-Hans'] ?? p['name:zh'] ?? p.name ?? '')
        return !!title && (!include || include(title, Number(p.rank), Object.keys(p).filter(key => key.startsWith('name:')).length))
      } })
  }
  name('place', 'country state city town', 2, 14, new CenteredTextSymbolizer(label(20)), undefined, 12)
  name('water_name', 'lake ocean sea', 10, 15, lake, (title, _, n) => n > 16 && title.length < 9)
  name('poi', 'attraction castle place_of_worship', 14, 22, new FlexSymbolizer([landmark(false), new CenteredTextSymbolizer(label(15))]),
    (title, _, n) => n > 8 && title.length <= 9 && /(塔|寺|宫|庙|城楼)$/.test(title))
  name('poi', 'park', 14, 14, new FlexSymbolizer([landmark(true), new CenteredTextSymbolizer(label(14))]), (title, _, n) => n > 5 && title.length <= 8)
  name('poi', 'museum attraction', 14, 17, dot(14), (title, _, n) => n > 6 && title.length <= 9)
  name('place', 'city town suburb', 12, 17, new CenteredTextSymbolizer(label(16)), t => t.length <= 6 && !t.endsWith('街道'), 16)
  name('mountain_peak', 'peak', 12, 19, dot(13), (title, rank) => title.length <= 6 && rank <= 1)
  name('place', 'island', 13, 11, new CenteredTextSymbolizer(label(13)))
  name('poi', 'railway', 13, 19, dot(13, teal), t => t.length <= 8)
  name('transportation_name', 'primary secondary trunk motorway', 12, 15, road(13))
  name('transportation_name', 'tertiary', 14, 17, road(12))
  name('poi', 'attraction museum', 15, 18, dot(13), (title, rank) => title.length < 7 && rank < 3)
  name('place', 'village hamlet', 13, 16, new CenteredTextSymbolizer(label(13, '#715e4f')), t => t.length <= 5 && !t.endsWith('社区'))
  name('water_name', 'lake bay', 15, 13, new CenteredTextSymbolizer(label(14, teal)), (title, _, n) => n <= 16 && title.length < 10)
  name('place', 'quarter', 16, 18, new CenteredTextSymbolizer(label(12, '#715e4f')))
  name('transportation_name', 'minor', 16, 8, road(12))
  return { backgroundColor: '#f4ecde', paintRules, labelRules }
}
