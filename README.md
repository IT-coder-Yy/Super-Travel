# Super-Travel

SuperTravel 是一款旅行规划桌面应用，使用 Tauri 2、React 和 Python 构建。双 Agent 协作规划行程，会话以 JSON 保存在本机，支持三平台签名更新。当前源码版本为 **0.1.6**。[下载最新正式版](https://github.com/IT-coder-Yy/Super-Travel/releases/latest)。

**从 0.1.5 升级**　请先保存修改并备份数据。原有会话、行程和未应用的草稿可继续使用。旧版的常用旅行偏好和备份会保留在原处，新旅行画像不会自动导入它们。请在「设置与更新」中重新填写需要沿用的预算、旅行节奏、饮食偏好和同行方式，启用后保存。

界面按 [原项目 README 的 C1 Glacier White Preview](https://github.com/IT-coder-Yy/SuperTravel-Agent#preview) 重新实现。主分支支持真实地点行程生成、地图展示、草稿修改和本地保存；新会话从空白开始，旧示例会话仍明确标注。

0.1.3 已完成 Windows x64、macOS Apple Silicon/Intel、Linux x64 原生业务界面验收及 0.1.2 → 0.1.3 升级验证；全部 12 项公开发布资产已下载并核验。后续源码的构建状态以对应 PR 的 GitHub Actions 检查为准。

![0.1.1 示例工作台参考界面](docs/preview.png)

截图来自本工程实际运行页面。照片：[DXR 的桥畔日落](https://commons.wikimedia.org/wiki/File:Sunset_over_the_Zigzag_Bridge,_West_Lake,_Hangzhou_20090909_1.jpg)、[Tyler Valentine 的西湖暮色](https://commons.wikimedia.org/wiki/File:West_lake_twilight.jpg)，按 CC BY-SA 4.0 裁切展示；界面内也保留来源说明。

## 查预约、看实景和试播行程

- **查预约**　可以直接问「成都大熊猫繁育研究基地怎么预约」。安排行程时，旅伴会自动核对已找到的场馆，提交前再检查所选活动。打开活动详情可查当前资料、适用票种、出处和核查日。无需手动启用。攻略保存在本机，和旅伴对话仍需配置模型。
- **看适用范围**　截至 2026-12-28，[本地名录](server/src/booking_guides.toml)收录杭州、湖州、成都、北京、西安、上海、苏州、南京、武汉、长沙、敦煌和拉萨共 40 处景点，其中 30 处可确认普通参观的预约要求。请说清馆区、票种和到访日，例如「浙江省博物馆之江馆区」或「成都永陵博物馆普通散客」。免票也可能需要预约。学生团体或特展的规则只对相应票种有效。未收录、资料过期、规则冲突或日期不适用时，请向场馆核实。
- **设提醒**　若能按放票规则预填，点「添加订票提醒」核对北京时间，也可手填。点「存入草稿」后还需「应用修改」。请补齐出发日期并开启该票提醒。当前会话在前台时按分钟检查，返回前台时刷新。关掉应用后没有系统推送。软件不查余票、不代订，订好后请自行标记完成。换景点或改时间后要核对原票。
- **看实景**　生成或打开行程后，当天已定位的地点会自动配图。优先使用灵隐寺、拱宸桥、武侯祠和杜甫草堂的 [5 张已核实照片](client/README.md#行程地点实景)。点「预约攻略与实景」可放大照片、核对作者和许可或重试。没有可靠照片时仍可查看文字攻略。
- **看示例**　[杭州、成都两份三日行程](client/README.md#看示例)可离线播放。录制结果和整理时补充的攻略仅供参考，回放不加载实景照片。退出后可继续原行程。「以此创建行程」只预填城市、天数和主题，确认后新建空白会话，主动发送才会规划。
- **小窗口**　内容宽度不超过 760 像素时，可在「对话」「行程」「地图」间切换。从活动详情进地图后，点「返回详情」继续查看。桌面应用最小窗口为 960 × 640，窄屏布局供浏览器使用，尚未提供手机安装包。

## 当前边界

- 冰川白地图工作台、真实行程生成、动态日期与地点切换、草稿编辑及应用、上一版恢复、聊天记录、历史与设置。
- 在「编辑当天行程」中，拖住活动右侧的六点手柄，可调整顺序或移到其他日期。松开后能选位置、填入建议时间或自己改时间。建议只考虑活动时长，点「应用修改」后再核对接驳。
- 可搜索真实地点，新增、替换、删除活动，或先放进候选池。首次生成时可写明「2027年1月16日出发」，也能在编辑器中填写或更改出发日期。
- 2～7 天行程可选择一处全程住宿。应用修改时核对每天回住处、次日出发的路线。每晚房费由用户填写，留空表示待确认，免费填 0。房费按晚数单独汇总，不查询空房或代订。
- 每段公共交通最多可比较同一供应商一次查询返回的 3 个方案。选用后先保存草稿，再应用。手选方案过期时会提示重新比较。
- **往返车次**　在「编辑当天行程」中点「查询往返车次」，填写出发城市或车站、出发日期。返程按行程最后一天计算。默认查直达，也能指定中转地查当天同站换乘，间隔 30 分钟至 4 小时。每个方向最多列出 3 个有票方案。可以先选去程，等返程开售后再补选，原去程保留最初查询时间。保存到草稿后核对首末日活动时间，再点「应用修改」。
- 列车查询由本机后端向[铁路 12306](https://kyfw.12306.cn/otn/leftTicket/init)发送站点代码、日期和成人票类型，无需工具服务。进出站预留时间由你设置。查询结果 5 分钟内可选，正式行程保留查询时的快照。票价和余票以 12306 为准，网站不可用或格式变化时请到官网核对。应用不代购车票，也不查询景点余票。
- 整程或单段接驳可选择步行、驾车或公共交通。应用草稿时核查新路线，每次最多尝试 12 段，共 30 秒。待核验的路段显示为未知，时间冲突可在草稿中调整。
- 在当天编辑器中勾选可调整的活动，可以比较两种顺序的接驳时间。预约活动可固定，省时且赶得上固定活动的候选路线可以保存到草稿。
- 可在本机保存 [11 组旅行偏好](client/README.md#常用旅行偏好)。本次要求优先。发送前可关闭本条偏好，无障碍需求需逐条勾选。
- Markdown/PDF 只导出已确认的正式行程，包含日期、住宿和接驳信息。应用修改前，草稿内容不会进入导出。
- 已选 C2 地图定位图标，统一用于客户端、导航与开场；约 3 秒的点云轨道开场按任意键跳过，并适配减少动态效果设置。
- Python 只监听本机动态端口，使用启动时生成的随机访问令牌；退出桌面客户端时结束服务。
- 会话按文件保存，默认在操作系统用户数据目录；可选择其他目录，下一次启动生效，原文件不会自动搬动或删除。
- 一份会话对应一个 JSON，保存采用临时文件、校验、备份与原子替换，修订冲突不会直接覆盖。
- 损坏会话在设置中可扫描有效备份，确认后恢复；原件另存到数据目录的 `recovered-originals/`，其余历史仍可使用。
- 双 Agent 使用显式 Python 流程；按会话记录计划与进度，支持取消和重启中断，旧结果不能覆盖新任务。模型 Key 通过系统凭据库保存，浏览器开发模式仅放后端内存。
- 用户只填写模型 URL、模型名和 Key。当前版本先用于本机开发，桌面默认连接 `http://127.0.0.1:8080` 的工具服务，需开发者另行启动；设置中可修改服务地址。高德、百度、Tavily、Serper 和小红书公开搜索的凭据由开发者保存在工具服务端，不进入安装包，客户端不填写工具 Key。浏览器开发模式仍兼容直接连接外部服务。
- Windows、macOS、Linux 分别在对应的 GitHub Actions 环境构建。构建和原生升级检查结果可在 GitHub Actions 查看。

## 本地开发

需要 Node.js 22.12+、Python 3.13 和 [uv](https://docs.astral.sh/uv/getting-started/installation/)。桌面开发还需要 Rust 1.90+ 与 [Tauri 平台依赖](https://v2.tauri.app/start/prerequisites/)。

Linux 运行与界面验收需有中文字体；精简 Ubuntu/Debian 环境可安装 `fonts-noto-cjk`。

```powershell
npm ci
uv sync --project server --locked
npm run dev
```

根目录的 npm workspace 管理 `client/`，整个仓库共用一份 `package-lock.json`。后端依赖仅维护 `server/pyproject.toml` 与 `server/uv.lock`；运行 `uv add --project server 包名` 添加运行依赖，使用 `--dev` 添加测试或构建依赖，再提交更新后的两个文件。`uv sync --project server --locked` 会校验锁文件，不会自行升级版本。也可以进入 `server/` 后运行 `uv sync --locked`、`uv run pytest`。

浏览器打开 `http://127.0.0.1:1420`。此命令同时启动独立 Python 与 Vite，开发会话保存在 `.local/dev-data`，不接触旧项目的数据。单独执行 `npm run web` 只预览前端，不能保存会话；浏览器模式不安装桌面更新。

桌面开发：

```powershell
npm run desktop:dev
```

桌面壳负责启动自己的 Python，不要把 `npm run dev` 与 `desktop:dev` 同时运行。可用 `STA_PYTHON` 显式指定解释器；优先使用本工程的 `server/.venv`。

桌面使用工具前，开发者需在另一个终端启动工具服务。按 [服务环境模板](server/.env.example) 准备自己的 `.local/tools.env`，仅填写四项工具凭据，然后执行：

```powershell
$env:STA_DEV_ENV_FILE = ".local/tools.env"
npm run tools:dev
```

服务默认监听 `127.0.0.1:8080`；可用 `STA_TOOLS_PORT` 改端口，并在客户端设置中填写对应地址。模型 Key 留在客户端模型设置中，不放进工具服务环境文件。当前没有已上线的公共工具服务，安装客户端不会自动启动这项服务；详细说明见 [后端说明](server/README.md)。

## PDF 资源

字体、表情资源的准备、离线导出与许可证见[后端说明](server/README.md)。首次开发和正式构建会检查资源；也可手动执行 `npm run assets:prepare`。

## 检查与打包

```powershell
npm run build
npm run test:assets
npm run test:backend
npm run test:platform
npm run test:ui
npm run desktop:build
```

界面测试自行启动隔离服务，无需预先运行开发服务器；本机默认使用已安装的 Edge，显式联网照片检查仍会访问 Wikimedia。Python 使用 PyInstaller 打包为 sidecar；每个操作系统与 CPU 架构在对应环境构建，不把 Windows 二进制复制进 macOS/Linux 安装包。发布端必须保存包签名私钥，客户端只内置公钥。

业务回归使用带来源说明的固定测试照片，避免外部图片连接失败阻断存储和编辑测试。单独验证西湖示例照片可设置 `STA_LIVE_PHOTOS=1` 并运行 `npm run test:ui -- --grep "真实 Wikimedia"`；这项检查失败会如实报错，不回退测试照片。

## 更新与发布

公开仓库：<https://github.com/IT-coder-Yy/Super-Travel>。

仓库已更名为 Super-Travel，更新验证脚本兼容历史更新清单保留的旧仓库地址。

- GitHub Actions 构建 Windows x64、macOS arm64/x64、Linux x64。
- 正式发布必须配置 `TAURI_SIGNING_PRIVATE_KEY` Secret，以及 `STA_UPDATER_PUBLIC_KEY`、`STA_UPDATE_ENDPOINT` 变量。`STA_SHARED_TOOLS_URL` 可选，默认 `http://127.0.0.1:8080`；本机模式的 tag 构建不要求 CI 运行工具服务。若显式配置 HTTPS 服务，发布前仍检查工具目录与凭据配置状态。仅允许 HTTPS 或回环 HTTP 地址，不允许 URL 凭据、查询参数和片段；四项工具凭据始终只放在服务运行环境中。
- 私钥不写入源码或客户端；本地生成的私钥仅存放在被 Git 忽略的 `.local/keys/`，请独立备份。丢失私钥会影响已安装版本的后续更新。
- 更新流程：检查新版本 → 用户同意 → 保存当前会话/草稿 → 下载与验签 → 关闭 Python → 安装并重启。
- 下载可尝试公开 GitHub 镜像，失败回 GitHub 原始资产；镜像与原始下载都必须经过同一公钥验签。镜像不用于发送模型 Key 或本地服务令牌。
- 未配置更新源时界面明确显示未配置，不冒充“已是最新”。

macOS 首批包采用 ad-hoc 签名，未进行 Apple 公证；首次启动可能需要系统允许。Tauri 更新包签名与 Apple 签名是两套机制，实际运行和升级结果以验证记录为准。

## 目录

后端开发、资源与工具协议见[server/README.md](server/README.md)；客户端开发、测试照片署名与原生验收见[client/README.md](client/README.md)。

| 目录 | 职责 |
| --- | --- |
| `client/src/` | React 工作台、API 与桌面桥接 |
| `client/tests/` | 浏览器端到端测试、原生测试与夹具 |
| `server/src/` | Python 服务与资源；逻辑包 `supertravel_server` 直接映射到此目录 |
| `server/tests/` | 后端测试 |
| `server/pyproject.toml`、`server/uv.lock` | Python 依赖声明和锁定版本 |
| `server/.env.example` | 本机工具凭据模板 |
| `client/src-tauri/` | Rust 桌面生命周期、更新、用户数据目录 |
| `client/scripts/`、`server/scripts/` | 各端专用构建、资源准备与检查脚本 |
| `scripts/` | 跨端启动、打包编排、版本与发布检查 |
| `.github/workflows/` | 三平台构建和发布流水线 |
| `.local/` | 仅本机的开发数据、密钥、临时工具；不入 Git |

真实行程生成、地图展示、修改和保存已完成本机联调及三平台原生业务验收。当前版本默认使用本机工具服务，尚未部署公共云服务；高德真实步行算路通过，当前开发凭据的地点检索仍受额度限制。
