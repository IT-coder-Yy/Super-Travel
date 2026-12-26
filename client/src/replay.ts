import type { GuideSource } from './types'

// 仅保存离线展示字段。攻略是整理时补充的资料，不参与新行程匹配。
type Snapshot = Required<Pick<GuideSource, 'version' | 'source_title' | 'source_url' | 'checked_on'>> & {
  text: string; period: string; reviewBy: string
}
type Stop = {
  time: string; name: string; address: string; route?: string
  guide?: Snapshot
}
type Example = {
  version: 1
  id: string
  title: string
  city: string
  theme: string
  recorded: string
  steps: { order: number; title: string; text: string; done?: boolean }[]
  result: { date: string; start: string; stops: Stop[] }[]
  notes: string[]
}

const text = (value: unknown) => typeof value === 'string' && !!value.trim()

export function hasSnapshot(guide?: Snapshot): guide is Snapshot {
  return !!guide && text(guide.text) && text(guide.period) && text(guide.source_title)
    && text(guide.source_url) && guide.source_url.startsWith('https://') && text(guide.checked_on)
    && Number.isInteger(guide.version) && guide.version > 0 && text(guide.reviewBy)
}

function valid(value: unknown): value is Example {
  const item = value as Example | null
  return item?.version === 1 && text(item.id) && text(item.title) && text(item.recorded) && text(item.city) && text(item.theme)
    && Array.isArray(item.steps) && item.steps.length > 0 && Array.from(item.steps).every((step, i) =>
      step?.order === i + 1 && text(step.title) && text(step.text) && (step.done === undefined ? false : step.done) === (i === item.steps.length - 1))
    && Array.isArray(item.result) && item.result.length > 0 && Array.from(item.result).every(day =>
      text(day?.date) && text(day.start) && Array.isArray(day.stops) && day.stops.length > 0 && Array.from(day.stops).every(stop =>
        text(stop?.time) && text(stop.name) && text(stop.address) && (stop.route === undefined || text(stop.route))))
    && Array.isArray(item.notes) && item.notes.every(text)
}

export function readExamples(data: unknown): Example[] {
  if (!Array.isArray(data)) return []
  return data.filter(valid).filter((item, i, items) => items.findIndex(other => other.id === item.id) === i)
}

// 录制中的四项检索并行启动。按各自完成顺序摘要，略去排队事件。
function steps(research: string, costs: number): Example['steps'] {
  return [
    { order: 1, title: '整理需求', text: '梳理日期、人数、预算与偏好。' },
    { order: 2, title: '并行查询', text: research + '、餐饮、目的地资料。' },
    { order: 3, title: '编排路线', text: '按天安排参观、用餐与交通接驳。' },
    { order: 4, title: '核验地点与路线', text: '核对三天的路线及住宿、抵离接驳。' },
    { order: 5, title: '汇总预算', text: '有 ' + costs + ' 项费用待确认。' },
    { order: 6, title: '检查并交付', text: '校验行程，分章节列出安排、提示和来源。', done: true },
  ]
}

function stop(time: string, name: string, address: string, route?: string, guide?: Snapshot): Stop {
  return { time, name, address, route, guide }
}

export const examples = readExamples([
  {
    version: 1, id: 'hangzhou', title: '杭州三日人文慢游', recorded: '2026-10-05',
    city: '杭州', theme: '人文历史和当地美食，节奏慢一些',
    steps: steps('住宿、往返交通', 15),
    result: [
      {
        date: '2026-10-10', start: '杭州站出发 · 公交 40 分钟 · 7251 米',
        stops: [
          stop('12:30–14:00', '楼外楼(杭州西湖风景名胜区店)', '西湖街道孤山路30号(近平湖秋月)', '公交 34 分钟 · 6274 米'),
          stop('14:45–16:15', '河坊街', '浙江省杭州市上城区', '公交 34 分钟 · 6748 米'),
          stop('17:00–18:30', '杭州西湖风景名胜区-文澜阁', '孤山路25号(近中山公园)', '公交 26 分钟 · 4588 米'),
          stop('19:00–20:30', '知味观(湖滨总店)', '仁和路83-1号(龙翔桥地铁站C口步行210米)', '公交 27 分钟 · 2338 米，回住宿点'),
        ],
      },
      {
        date: '2026-10-11', start: '住宿点出发 · 公交 68 分钟 · 8880 米',
        stops: [
          stop('09:00–10:15', '灵隐寺', '法云弄1号', '公交 57 分钟 · 6525 米', {
            text: '经杭州灵隐飞来峰景区入寺，普通游客免票也要分时实名预约。微信或支付宝进入“杭州灵隐飞来峰”小程序，提前 7 天 08:00 开约，至少提前一天办理。按场次携带登记证件原件核验，可在原渠道取消。优待人群另有规定。',
            period: '2025-12-01 起，未注明截止日', version: 3, checked_on: '2026-12-22', reviewBy: '2027-03-22',
            source_title: '杭州西湖景区《关于杭州灵隐飞来峰景区实行免票的通告》',
            source_url: 'https://www.hzzx.gov.cn/cshz/content/2025-11/19/content_9126907.htm',
          }),
          stop('11:30–13:00', '桂语山房(满觉陇店)', '满觉陇路1号', '公交 47 分钟 · 5660 米'),
          stop('14:00–15:30', '中国茶叶博物馆(龙井馆区)', '满觉陇路翁家山268号', '公交 70 分钟 · 11727 米'),
          stop('17:30–19:00', '四灶儿·地道杭帮菜(西湖景区·吴山广场店)', '延安路22号(吴山古玩城对面)', '步行 6 分钟 · 458 米，回住宿点'),
        ],
      },
      {
        date: '2026-10-12', start: '住宿点出发 · 公交 55 分钟 · 13294 米',
        stops: [
          stop('10:30–11:30', '中国京杭大运河博物馆', '金华路34号运河文化广场1号', '公交 34 分钟 · 3939 米'),
          stop('12:15–13:45', '朱富贵火锅(杭州拱墅万达店)', '祥符街道万达广场4层', '公交 34 分钟 · 3700 米'),
          stop('14:30–16:00', '拱宸桥', '桥弄街1号', '公交 36 分钟 · 5350 米'),
          stop('17:30–19:00', '四灶儿·地道杭帮菜(湖墅南路店)', '湖墅南路258号', '公交 66 分钟 · 23974 米，前往杭州南站'),
        ],
      },
    ],
    notes: [
      '第 3 天为周一。中国京杭大运河博物馆标注周一闭馆，法定节假日除外。',
      '去程 Z281 上海松江 08:54 至杭州 10:36，返程 K834 杭州南 20:54 至上海松江 22:51。班次、票价与余票需重查。',
      '规划住宿点为可见时光·望达斯旅舍(杭州西湖湖滨河坊街店)，价格、库存与预订状态待确认。',
      '浙江省博物馆未赶上交通窗口。第 2 天的岳王庙和第 3 天的良渚博物院受营业、交通时间限制。',
      '第 1 天的西湖风景名胜区、第 2 天的中国茶叶博物馆候选、第 3 天的京杭大运河杭州景区与用餐或交通冲突，未排入行程。',
      '出发前查询最新天气，按降雨、气温和季节调整穿着与行程。',
    ],
  },
  {
    version: 1, id: 'chengdu', title: '成都三日美食漫游', recorded: '2026-10-05',
    city: '成都', theme: '品尝当地美食',
    steps: steps('往返交通、住宿', 17),
    result: [
      {
        date: '日期待定', start: '住宿点出发 · 公交 37 分钟 · 8014 米',
        stops: [
          stop('09:00–10:15', '武侯祠', '武侯祠大街231号', '公交 44 分钟 · 5192 米'),
          stop('11:00–12:00', '杜甫草堂', '草堂路28号成都杜甫草堂博物馆内', '步行 13 分钟 · 839 米'),
          stop('12:15–13:45', '陈麻婆豆腐(旗舰店)', '青华路10号附10-12号', '公交 36 分钟 · 4774 米'),
          stop('14:30–16:00', '金沙遗址博物馆', '金博路与青羊大道交叉口西220米', '公交 42 分钟 · 7022 米', {
            text: '金沙遗址博物馆全馆暂停开放，包括园区、遗迹馆和陈列馆。闭馆期请另作安排，恢复开放及预约办法以新公告为准。',
            period: '2025-12-05 至 2027-04-30', version: 2, checked_on: '2026-12-22', reviewBy: '2027-04-30',
            source_title: '成都金沙遗址博物馆《12月5日，暂别金沙》闭馆及退票说明',
            source_url: 'https://www.jinshasitemuseum.com/seardetail/4708',
          }),
          stop('16:45–18:15', '成都蜀锦织绣博物馆', '草堂东路18号锦绣工场古玩城3号楼', '公交 41 分钟 · 6366 米'),
          stop('19:00–20:30', '饕林餐厅(春熙路店)', '学道街81号中电大厦F1层', '步行 11 分钟 · 789 米，回住宿点'),
        ],
      },
      {
        date: '日期待定', start: '住宿点出发 · 公交 77 分钟 · 15481 米',
        stops: [
          stop('09:00–10:15', '成都大熊猫繁育研究基地', '熊猫大道1375号', '公交 95 分钟 · 16794 米', {
            text: '成都基地普通日票须通过基地微信公众号或官方小程序实名预约，可提前 14 天订票，售完即止。按所订日期及上下午场次入园一次，成人票可持登记证件原件核验。优待票另有规定，不适用于都江堰熊猫谷。',
            period: '常规日票，未注明统一起止日期', version: 2, checked_on: '2026-12-22', reviewBy: '2027-03-22',
            source_title: '成都大熊猫繁育研究基地《票务信息》',
            source_url: 'https://www.panda.org.cn/yd/service/ticket/',
          }),
          stop('12:00–13:30', '蓉城小馆(人民公园店)', '横陕西街3号', '步行 6 分钟 · 404 米'),
          stop('13:45–15:15', '人民公园', '小南街8号(人民公园地铁站B口步行250米)', '公交 34 分钟 · 9295 米'),
          stop('17:30–19:00', '陶德砂锅(东立国际店)', '羊子山路68号东立国际A区2楼', '公交 29 分钟 · 7107 米，回住宿点'),
        ],
      },
      {
        date: '日期待定', start: '住宿点出发 · 公交 56 分钟 · 11465 米',
        stops: [
          stop('09:00–10:15', '三和老爷车博物馆', '机场路新加坡工业园区新园南一路2号', '公交 57 分钟 · 17153 米'),
          stop('11:15–12:15', '海合安成都极地海洋公园', '天府新区海洋路68号', '公交 44 分钟 · 13157 米'),
          stop('13:00–14:30', '龙户人家串串香火锅(成都新街里店)', '荟锦路166号2楼', '公交 72 分钟 · 12224 米'),
          stop('15:45–17:15', '华阳文博馆', '天府新区华阳街道南湖公园内附6栋', '公交 86 分钟 · 22604 米'),
          stop('18:45–20:15', '骆孃孃老火锅(春熙路店)', '东大街上东大街段326号(群光广场对面)'),
        ],
      },
    ],
    notes: [
      '日期暂未确定，未查询具体往返班次、票价与余票。',
      '规划住宿点为 POSHPACKER拖板鞋青年旅舍旅行民宿(成都太古里春熙路地铁站店)，价格、库存与预订状态待确认。',
      '第 2 天的成都博物馆和第 3 天的锦里古街与用餐或交通冲突，第 2 天的成都动物园受营业、交通时间限制，均保留为候选。',
    ],
  },
] satisfies Example[])
