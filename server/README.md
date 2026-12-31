# Server

Python 后端负责本地 API、会话存储、双 Agent 和只读工具接入。桌面应用管理自己的本地 sidecar；工具凭据服务由开发者单独启动。下列命令均在仓库根目录执行。

## 目录与职责

| 路径 | 职责 |
|---|---|
| `src/` | `.py` 文件与生成的 `assets/` 直接置于此处；逻辑包 `supertravel_server` 由 `pyproject.toml` 映射到该目录 |
| `src/main.py` | 命令行、回环端口、数据目录锁和父进程退出 |
| `src/app.py` | FastAPI 应用与路由组合 |
| `src/access.py` | 来源、访问令牌与请求大小校验 |
| `src/conversations.py` | 会话模型、原子保存、修订与备份恢复 |
| [`src/preferences.py`](src/preferences.py) | 旅行画像读写、版本冲突与每条消息可用的偏好 |
| `tests/` | 后端业务、存储和工具回归 |
| `scripts/` | 资源准备、PyInstaller 冻结、工具服务启动与验证 |
| `pyproject.toml`、`uv.lock`、`.python-version` | Python 3.13、运行/dev 依赖及锁定版本 |
| `.env.example` | 本机工具凭据模板，不填写真实值 |

## 依赖与启动

```powershell
uv sync --project server --locked
npm ci
npm run dev
```

根开发命令同时启动 Python 与 Vite，开发数据使用 `.local/dev-data`。只开发桌面时使用 `npm run desktop:dev`；桌面壳自行管理 Python，不与浏览器开发服务同时启动。可通过 `STA_PYTHON` 指定解释器，默认优先使用 `server/.venv`。

添加运行依赖使用 `uv add --project server 包名`，开发依赖使用 `uv add --project server --dev 包名`，一起提交 `pyproject.toml` 和 `uv.lock`。不再维护 requirements 文件。

pytest 将 `DeprecationWarning` 视为失败；更新依赖后运行完整后端与桥接回归，确认官方兼容修复生效。Starlette 的 TestClient 复用锁文件中已有的 HTTPX2，应用自身的 HTTPX 客户端保持独立。

## 旅行画像与消息

每个数据目录独立使用 `travel-profile.json`，不读写旧的 `travel-preferences.json` 或其备份。成功改写前保留一份 `.previous`。清空会保存停用的空画像，已有会话和行程保持原样。

- `GET /api/travel-preferences` 返回 `preferences` 和 `revision`。首次读取的版本是 `missing`，此时不建文件。读取异常时检查 `error`。只有 `repairable=true` 才能确认修复，保存时附 `repair=true`，先备份损坏原件。
- `PUT /api/travel-preferences` 提交 `expected_revision` 和[完整表单](src/preferences.py)，包括 `schema=1`、`enabled` 及所有偏好字段。金额按分保存，与消费档次互斥。版本冲突返回 409，重新读取后由用户确认。缺字段或格式错误返回 422，保存结果超过 16 KiB 返回 413，原件不可安全读写时返回 503。
- [发送消息](src/agent_service.py)沿用 `POST /api/conversations/{identifier}/messages`。相同 `message_id` 和正文重试不会重复启动任务。`preference_mode` 默认为 `default`，设为 `off` 跳过读取。预览后传 `preference_revision`，版本变化返回 409，不追加消息。单条无障碍授权还需 `include_accessibility=true`，不能与 `off` 同用。

普通消息在画像不可用时可不带偏好继续。执行和重规划沿用受理时的偏好，补答会重新读取。常住城市和住宿提示不自动传给模型。模型可能先看到常规偏好再判断文字退出，阻止首次附带应使用 `off`。

## 本地景点预约攻略

`query_booking_guides` 只读随包的[场馆资料](src/booking_guides.toml)。可在仓库根目录离线试查，无需启动模型、地图或工具服务。

```powershell
@'
from supertravel_server.booking_guides import BookingGuideQuery, query_booking_guides
query = BookingGuideQuery(city="北京", venues=[{"name": name, "visit_date": "2027-01-17"} for name in ("故宫", "中国国家博物馆")])
for item in query_booking_guides(query)["results"]:
    print(item)
'@ | & .\server\.venv\Scripts\python.exe -X utf8 -B -
```

按 2026-12-24 核对的资料，示例中的故宫可预填北京时间 2027-01-10 20:00。中国国家博物馆的公告写明预约窗口和放票时刻，但没有明确说明窗口是否包含当天，因此仅展示文字。查分馆时请给出馆区，例如 `{"name": "上海博物馆", "branch": "东馆"}`。

- 本机接口 `POST /api/booking-guides/query` 沿用应用令牌。请求包含 `city` 和 `venues`（1～56 项），每项必填 `name`，可传 `place_id`、`branch`、`ticket`、`visit_date`（YYYY-MM-DD）。相同条件按首次出现顺序去重。
- `matched` 表示有对应的官方资料。预约结论看 `requirement` 和 `scope`，仅有入园信息时仍是待核实。暂停开放、免费或可现场购票都不能推断为免约。工具不查余票，不创建待办。
- `ambiguous` 时按 `missing` 补充条件，`options` 只列库中已有的馆区或票种。`pending` 只有场馆名录，`not_found` 未收录。过期、尚未生效、日期不适用、冲突或库不可用均返回待核实。
- 维护时先核实官方来源域名，再补入对应的 `[guide.rule]`，修订规则时保留编号、递增版本。北京时间按日判断。内部复核期限 `review_by` 与公告适用期 `valid_from`、`valid_through` 分开记录。目录部分损坏时 `skipped` 给出隔离数量，整库不可读时 `catalog` 为 `unavailable`。
- `admit_from`（含）和 `admit_until`（不含）约束入园时刻。`release_days` 与 `release_time` 需成对填写，只用于按到访日倒推北京时间的订票提醒。临时增票、例外和退改说明仅供展示。
- 单问预约由规划 Agent 标记 `booking_only=true`，执行 Agent 只查本地，不连接远端工具目录。规划行程时自动匹配已有地点，模型只收到排程需要的字段。按任务记录本地批次 `guide_calls`、去重查询条数 `guide_lookups` 和外部工具调用 `external_calls`（不含目录、模型请求）。自动匹配不占显式工具调用额度 `tool_calls`。
- 对话和行程只保留匹配条件与出处快照，详情按当前资料复核。正式行程和草稿分别保存依据。提醒可改可取消，存入草稿并应用后才生效。

## 本机工具服务

工具服务由使用者自行部署。它接收工具名称及查询参数，或用户主动查询的跨城交通条件。模型请求和本地会话不会经过它。工具密钥留在服务进程环境中，客户端只配置地址。

桌面默认连接 `http://127.0.0.1:8080`，安装包不会自动启动工具服务。安装项目依赖后，在仓库根目录准备自己的环境文件（字段见 [.env.example](.env.example)），再运行以下命令。

```powershell
$env:STA_DEV_ENV_FILE = ".local/tools.env"
npm run tools:dev
```

macOS/Linux 可使用 `STA_DEV_ENV_FILE=.local/tools.env npm run tools:dev`。按需填写地图、搜索和交通配置，至少填写一项。启动脚本只从该文件加载模板中列出的字段，不加载模型 Key。请勿将真实环境文件提交到 Git。服务默认只监听 `127.0.0.1:8080`，端口可用 `STA_TOOLS_PORT` 修改。客户端在「设置与更新 → 外部服务」中填写工具服务地址，仅允许 HTTPS 或回环 HTTP，不能包含用户名、密码、查询参数或片段。

当前没有已上线的公共服务，本机开发和发布不会自动部署服务器。本机模式的正式 tag 构建无需运行或访问这项工具服务；显式使用 HTTPS 服务时，CI 仍检查目录中的凭据状态和地点工具。`GET /healthz` 只用于进程健康检查；验证工具可用性仍需目录和真实只读查询。

如需调整 `STA_TOOLS_PORT`、`STA_TOOLS_PER_IP_MINUTE`、`STA_TOOLS_DAILY_LIMIT`、`STA_TOOLS_MAX_CONCURRENT`，请设置进程环境变量。启动脚本不会从凭据文件加载这些选项。服务没有内置用户身份验证，请限制到自己的设备或受控网络，并在供应商侧设置额度。

## 航班和城际大巴

在工具服务的环境文件中配置以下任一种来源，重启工具服务后在客户端测试连接。连接测试只读交通配置状态，不查班次。航班和大巴不出现在模型工具目录中。点击查询时，去程和返程分别请求，最多产生两次上游调用。请先确认数据使用权、计费和余额。

| 可选配置 | 用途 |
| --- | --- |
| `JUHE_FLIGHT_API_KEY` | [聚合数据航班](https://www.juhe.cn/docs/api/id/818)按城市代码和日期查直达时刻。仅支持[当前城市表](src/intercity_sources.py)中的城市。 |
| `JISU_BUS_API_KEY` | [极速数据汽车班次](https://www.jisuapi.com/api/bus/)按城市对查时刻，无法确认具体日期是否发车及到达时间。 |
| `STA_INTERCITY_URL` 和 `STA_INTERCITY_TOKEN` | 自有或获授权的班次接口。填完整的 POST 地址（HTTPS 或回环 HTTP）和 Bearer 令牌原文。两项配套使用，任一项非空就优先用于两种交通方式。配置不全或调用失败均不转用其他供应商。 |

内置来源只显示参考时刻，票价原值不计入行程费用。要把航班或大巴加入行程，自有接口须能核实指定日期的直达班次和余票。工具服务会发送 `Authorization: Bearer <令牌>` 和以下结构的请求体。

```json
{"mode":"flight","origin":"南京","destination":"杭州","date":"2027-01-08"}
```

接口原样返回四个查询字段。以下展示一条虚构的响应，实际核验时刻和出发日期须随查询变化。

```json
{
  "mode":"flight","origin":"南京","destination":"杭州","date":"2027-01-08",
  "status":"ready","source":"示例票务","checkedAt":"2027-01-07T12:00:00+08:00",
  "legs":[{"number":"XX1001","fromStation":"示例出发机场","toStation":"示例到达机场",
    "depart":"2027-01-08 08:00","arrive":"2027-01-08 09:10",
    "seat":"经济舱","remaining":"有","fareFen":48000}]
}
```

- `mode` 为 `flight` 或 `bus`。两地用不同的中文城市名，去掉末尾的「市」。每次只查一个方向，不传模型输入、会话或乘客资料。
- `ready` 表示已核实有票，`sold_out` 表示已核实无票。两者都须提供 `source`（1～60 字的来源名称）和带时区的 ISO 8601 核验时间 `checkedAt`。时间不能在未来，距现在须不足 5 分钟。没有匹配班次用 `empty` 并注明来源。无法核验用 `unverified`，上游不可用用 `unavailable`，超额用 `quota`。只有 `ready` 返回非空 `legs`。
- 最多返回 500 个班次。班次号为 1～12 位大写字母或数字。起止站名各 1～60 字。出发、到达使用北京时间 `YYYY-MM-DD HH:mm`，出发日须匹配查询日，耗时大于 0 且不超过 48 小时。席别 1～12 字，余票为字符串「有」或 1～99999 的正整数字符串。可选票价 `fareFen` 按人民币分填写正整数，未知时省略。请勿附加凭据、订票链接或额外字段。
- 客户端每方向最多展示 3 个方案，核验超时需重查。仅保存用户选定班次及来源、时间等快照，不锁票。具体校验见[请求和响应](src/intercity.py)与[班次格式](src/rail.py)。

## 工具协议与限额

| 端点 | 行为 |
| --- | --- |
| `GET /healthz` | `{ "ok": true }`，不访问上游 |
| `GET /v1/status` | `{ "providers": [...] }`，读取内存状态 |
| `GET /v1/tools` | `{ "tools": [...], "providers": [...] }`；目录最多每 5 分钟刷新 |
| `POST /v1/call` | 接受 `{ "name": "...", "arguments": {} }`，返回 `{ "result": ..., "providers": [...] }` |
| `POST /v1/intercity` | 接受上文四个查询字段，共用调用限额。直接返回查询字段及状态。内置来源的 `reference` 只提供参考时刻，未配置为 `not_configured`。 |

配置交通来源后，状态和目录会额外返回 `intercity`，其中 `flight`、`bus` 分别标记来源或配置状态。仅配置交通时，模型工具目录可以为空。

失败返回非 2xx 和 `{ "error": { "code": "...", "retryable": false, "message": "固定安全提示" } }`。公共状态不会包含其他客户端的 `lastCall`。服务不接受任意转发地址、请求头或工具凭据，参数必须通过已发现工具的 JSON Schema 校验；每个请求最多 16 KiB，读取正文最多 10 秒。

默认每 IP 每分钟 20 次调用请求、全局每天 1000 次、最多 4 个同时调用；超限返回 429，不调用上游。日额度按 UTC 日重置。通过准入的无效请求和失败请求也计数，避免通过无效参数绕过入口保护。

这些限额保存在单进程内存中，重启会重置；本地工具启动脚本固定使用 1 worker。

默认关闭请求访问日志，不记录查询内容。固定异常提示与已有凭据脱敏同时使用，不能依靠客户端隐藏共享密钥。

## PDF 资源

字体和表情图片由脚本下载，不保存在 Git 中。`npm run dev`、`npm run desktop:dev` 会在启动前检查；桌面正式构建和 CI 也会自动准备。首次需联网下载固定版本并校验摘要，后续复用本地完整资源；下载中断或文件损坏可重试，不会把未校验的半文件当作可用资源。

手动准备（所有平台使用同一条命令）：

```powershell
npm run assets:prepare
```

生成文件在 `server/src/assets/`，源下载缓存在 `.local/pdf-assets/`，均被 Git 忽略。首次无网且资源缺失时，开发界面仍可启动，但 PDF 导出会提示资源不可用；联网运行上述命令并重启开发服务后重试。正式打包遇到不完整资源会停止，成功生成的安装包内含全部资源，安装后离线导出。

资源使用 [Noto Sans SC](https://github.com/google/fonts/tree/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/notosanssc)（SIL OFL 1.1，固定 400 字重）、[Jigmo 2025-09-12](https://kamichikoichi.github.io/jigmo/)（CC0 1.0，标准 CJK 回退子集）和 [Twemoji 17.0.3](https://github.com/jdecked/twemoji/tree/b6b55fef1e8636b540a6d016a4729ca8cdf2e60b)（Twitter and contributors，图形 CC BY 4.0）。脚本同步获取许可证并生成来源说明，随安装包分发；含 emoji 的 PDF 保留署名。支持范围取决于固定字库及完整 emoji 序列，未支持字符会明确报错。

## 验证与打包

```powershell
npm run test:backend
npm run test:assets
node --test server/scripts/tools-dev.test.mjs
```

后端测试入口会先准备 PDF 资源，再运行 `server/tests/` 和 `client/tests/native/`。PyInstaller 在临时构建目录中按逻辑包名组织源码，将资源收进 `supertravel_server/assets/`；正式构建和原生验收共用冻结函数，源码仍保持扁平目录。桌面构建入口为 `npm run desktop:build`，详见[客户端说明](../client/README.md)。

高德 MCP 清单遇到连接或超时失败时，在原超时预算内最多重试一次；不自动重试业务调用。最终失败保留基础地图 API，并在工具状态中显示 MCP 故障，清单沿用工具服务既有的 5 分钟缓存；缓存到期后重新测试连接会重新发现。

## 整程和单段交通方式草稿

`POST /api/conversations/{id}/trip/transport` 接受 `expected_revision` 和 `mode: walking | driving | transit`，返回现有会话结构。它基于已有草稿或正式行程更新 `draftTrip.transportMode`，只清除与该段有效方式不匹配的路线及其参考报价，保留单段指定，以及用户活动、时间、费用、备注、候选和收藏。选择与保存不调用模型或地图；相同方式不写入新修订。旧 JSON 沿用原有整程方式，缺少整程方式时按步行读取。

`POST /api/conversations/{id}/trip/routes/transport` 接受 `expected_revision`、目标 `activity_id` 和 `mode`。`walking`、`driving` 或 `transit` 将这一段固定为指定方式，`null` 恢复跟随整程。选择保存在草稿目标活动的可选字段 `incomingTransportOverride`，绑定行程日和前一个活动 ID。

应用复用 `/trip/apply`：复用仍有效的同方式路线，其余单次最多 12 次业务核查尝试（失败或不支持的地点对也计数），单段 12 秒、总计 30 秒。次数是业务尝试上限，并非 HTTP 请求数或计费次数；不新增业务重试或跨供应商兜底。超预算、配额不足、不可用路线明确为未知，不作为零耗时。已知硬冲突返回 422 并保留正式版和已存草稿；修订冲突返回 409，保存失败不能当作成功。整程指各日相邻活动接驳，不包含往返目的地及跨日抵离。

## 交通参考信息

`incomingRoute.transit` 是可选字段，包含当前方案 `segments`（`mode`、可选 `lineName` / `departureStop` / `arrivalStop`）、可选 `transferCount` 和 `fare`（整数 `amountFen`、`currency: CNY`）。百度读取选定 `routes` 项的 `price`，高德读取选定 `transits` 项的 `cost`（默认查询仍取首项）；只取同一方案的分段，每组可替代线路仅取第一条，不累加分段票价。有效总票价（含 0）在界面和导出原样展示，并注明“仅供参考，以实际结果为准”；缺失值仍显示未知，有效耗时仍保留。

`incomingRoute.taxiEstimates` 是可选数组（最多 8 项），每项含非负整数 `amountFen`、`currency: CNY`、`kind: estimate` 及可选 `label`（时段，100 字）/ `note`（计价备注，500 字）。百度读取同次响应 `result.taxi.detail[].total_price/desc` 和 `taxi.remark`，高德读取 `route.taxi_cost`；不拼入其他响应、备选方案或道路收费。有效零金额原样展示并注明“仅供参考，以实际结果为准”；非法值按暂无可用估算处理。缺字段/null 表示旧记录未查询，空数组表示本次无可用估算；步行不附加出租车估算。展示和导出不另发查询，公交与出租车是替代选项，不相加。

字段随现有路线记录保存、草稿应用、上一版恢复及 Markdown/PDF 正式导出；旧 JSON 无需迁移。接驳凭据校验仍比较完整服务端记录，客户端和模型不能自行附加票价；交通参考价不进入用户填写的活动费用小计。


## 公交单段比较与选用

- `POST /api/conversations/{id}/trip/routes/options`：`{expected_revision, activity_id}`。以目标活动和当日前一活动为接驳段，该段有效方式必须为 `transit`，可以来自整程默认或该段的明确选择。复用供应商坐标与现有路线服务，单次业务查询最多 12 秒、不新增重试；同一响应按返回顺序取前 3 个有效、规范化后可区分的顶层方案，返回 `{revision, options: [{option_id, route}], reason?}`，不写会话。缺少原始坐标、无有效方案或供应商失败时返回空列表及原因，不补造结果、不跨供应商拼接。
- `POST /api/conversations/{id}/trip/routes/select`：`{expected_revision, option_id}`，返回现有 Conversation。客户端不能传路线、坐标或价格正文。票据仅在内存保存，每会话最新一组、5 分钟；绑定修订、日期、相邻活动 ID、完整地点、公交方式和工具实例。重新查询替换旧组，配置变化/重启失效，成功选用即消费；写盘失败不消费，可重试。查询结束及选用前均检查修订与忙碌状态。

用户选中的方案带有可选字段 `incomingRoute.selection: "user"`，不持久化比较列表或票据，不改变 schema 1。旧 JSON 继续按原规则读取。选用只保存现有草稿；即使所选耗时与日程冲突也可先保存，应用仍执行原有时间校验。未过期且日期、相邻活动身份、完整地点、方式均不变的用户方案在应用和普通聊天续改中原样保留，同一地点对的不同日期可分别选用；模型不能伪造选用标记。

用户选用证据超过 24 小时，应用返回 `409 route_selection_expired`，保留草稿并要求重新比较选择；不会静默改为首方案。日期/地点/相邻活动/方式变化清除失效证据，移入候选剥离路线。Markdown/PDF 标为“用户选用方案”，其他默认记录仍标首方案；同次响应的 `taxiEstimates` 保持独立，不属于公交方案价格。查询的 5 分钟票据与路线的 24 小时新鲜度不等同于未来出游日的班次或价格保证。
