# AF1 技术架构与设计资产交接

**v168 · 2026-12-27**　网站工程副总裁维护　·　[项目总纲](AF1_MASTER.md)　·　[更新日志](CHANGELOG.md)

## 运行与模块

GitHub Pages 在 `/a1-1/` 下托管静态单页，入口为 [index.html](index.html)。使用相对路径，保留 `.nojekyll`。无需构建。Three.js r128 随站提供，Tailwind 3.4.17 经 CDN 加载。部分商品图片来自外站，账户与反馈依赖 Supabase。

| 需求 | 维护位置 | 要点 |
| --- | --- | --- |
| 导航、搜索、文章阅读与商城 | [index.html](index.html) | `bootAf1Portal` 初始化，`applyRouteFromHash` 解析深链接，`switchModule` 切换板块。进入游戏时挂载或恢复，离开时暂停。 |
| 资讯、商品与赛事 | [data/](data/) | HTTP 预览和正式站通过 `syncFromRemoteJson` 加载三份 JSON。赛事保留订阅和通知，`#tv` 进入信息站的比赛信息。 |
| 账号、备份与存档 | [af1-auth.js](af1-auth.js) | Supabase Auth 与 PostgREST。同步收藏、对比、套餐、已读通知、阅读记录、赛事订阅、搜索历史和游戏存档。保留 JSON 导入导出及并发更新检查。 |
| 竞速、镜头、进站与赛季 | [af1-game.js](af1-game.js)、[af1-game.css](af1-game.css) | 入口 `AF1Game`。保留 `af1_game_save_v1` 及旧存档迁移逻辑。 |
| 3D 加载与展示 | [af1-asset-engine.js](af1-asset-engine.js)、[资源注册表](game-assets/registry.json) | GLB 解析与场景资源管理。`af1-craft-3d.js` 提供程序化模型，`ax07-viewer.js` 负责首页和车库，`ax07-auto-lod.js` 控制比赛模型精度。 |

## 资讯数据如何保存

| 文件 | v168 的内容 | 用途 |
| --- | --- | --- |
| [data/news.json](data/news.json) | 233 篇，233 个独立 ID | HTTP 模式下的完整资讯库 |
| [data/news_archive.js](data/news_archive.js) | 与新闻 JSON 内容一致 | 同版归档副本，两份合计仍是 233 篇 |
| [index.html](index.html) | `INITIAL_ARTICLES` 为前 15 篇 | 首屏快照。与 INITIAL_NEWS_META 一起随全量数据更新 |

**08:00 站内展示**　特稿使用带时区的 `publishAt`，例如 `2026-12-28T08:00:00+08:00`，另保留 `publishTime` 为 `08:00`。旧文章和即时资讯无须增加该字段。首屏、远端 JSON 和离线归档均先筛选已到发布时间的文章，再用于卡片、搜索、阅读与深链接。首页兼容 `window.AF1_NEWS_ARCHIVE` 和 `window.__AF1_NEWS_ARCHIVE__`。完整 3D 预览仍请使用 HTTP。

已打开的页面在北京时间 08:00（UTC 零点）检查本地数据并重新获取资讯，后台标签页重新可见时补查。显示依据访客设备时钟，受时钟误差、浏览器休眠、网络和部署延迟影响。仓库和静态 JSON 公开可读，提前提交即可能被直接访问。不得预置保密稿件。

**旧工作流已取消**　[工作流文件](.github/workflows/a1_auto_pipeline.yml)和 [Python 脚本](scripts/)留作历史参考。旧采集脚本使用 `other_articles[:40]` 截取旧文。在 v168 隔离副本上模拟下一日，40 篇旧文加 4 篇资讯、1 篇特稿，结果为 45 篇。原始数据与线上内容未变化。

**后续内容更新**　先读取主分支全量数据，按 ID 合并新增和修订。核对旧 ID 无意外缺失、新 ID 唯一、实际篇数与元数据一致。同步归档和首页快照，包括日期。抽查新旧文章直达链接，同一批内容重复运行不应产生副本。任务时间见[项目总纲](AF1_MASTER.md)。商城更新同时核对 `MALL_PRODUCTS`、品牌筛选和 `PRODUCT_KEYWORD_RULES`，保留已有商品 ID 与资讯内容。

## 设计资产定位

| 已交付成果 | 文件与使用方式 |
| --- | --- |
| 商城 21 款飞行器 | [商品数据](data/mall_products.json)与[模型清单](aircraft/manifest.json)按商品 ID 对应。`aircraft/models/<id>.glb` 与 `aircraft/previews/<id>.webp` 供主站使用。主站直接加载模型，独立展厅是另一个入口。 |
| AX-07R 游隼 | [离子绿](game-assets/ax07/manifest.json)、[俯冲橙](game-assets/ax07/dive/manifest.json)、[冰川蓝](game-assets/ax07/arctic/manifest.json)。每套含机身、旋翼、电驱、电池、气动件和尾部推进器，每类 3 级。共 54 个零件模型和 57 张卡片，含 3 张整机图。 |
| 比赛精度 | [LOD 清单](game-assets/ax07/lod/manifest.json)含 9 个模型。每套涂装有 Race、Near、Full 三级模型，远处另用 Marker 标记。加载器按画面投影尺寸切换。 |
| 四站赛道 | [Open Circuit 04](game-assets/tracks/manifest.json) 中 `sh_bund`、`sz_bay`、`cq_8d`、`zh_coast` 各有同名 GLB 和 JSON。后者包含飞行路径、12 个站位及进离站曲线。例见[上海站](game-assets/tracks/sh_bund.json)。 |
| 城市背景 | [城市白模](game-assets/maps/)只用于上海和深圳。重庆、珠海的 `maps.*.urls` 为空，保留天空背景。 |
| Bay 07 维修站 | [维修站清单](game-assets/pit/bay07-manifest.json)。12 个站位复用 `AF1-Bay07-Distant.glb`。玩家站位在进站或镜头距离小于 95 个世界单位时可切换 `AF1-Bay07.glb`。主画面跟拍，v165 的强制切镜和竖屏画中画已在 v167 撤回。 |

以上数量按当前主站所用资源统计。仓库中未使用的旧资源暂时保留。

## 设计交接流程

1. **CDO 提交方案。** 在设计对话中向 Jack 提交模型包、游戏资源或玩法方案，可附效果图和独立原型。注明参考的主分支提交号、对应资产或机制、改动前后的差异和预期效果。涉及 3D 时附文件清单、预览和下节所列的对位参数。
2. **CEO 确认范围。** Jack 将批准的版本、附件和验收要求交给工程对话。跨对话交接时附上可读取的文件或链接，避免误用草稿。
3. **CTO 集成与验证。** 对比最新主分支，核对受影响的路径、资源清单与引用。由 CTO 负责界面与交互设计、功能实现和集成，在 HTTP 预览中完成交付检查，将结果提交 Jack 最终验收。CTO 同步获批变更并记录提交号和线上验证结果。

如 Jack 需要第三方意见，CDO 可检查代码、运行表现或性能，仅向 Jack 提交建议或报告。CDO 不管理工程部门，不承担工程验收，发布无需 CDO 签核。

CDO 按[项目总纲](AF1_MASTER.md#分工与交接)只读访问仓库。此约定不会改变 GitHub 账号权限。需要在技术上隔离写权限时，设计对话可直接浏览公开页面，或使用独立的只读账号。

## 3D 交付与对位

- **模型导出**　采用二进制 GLB、Y 轴向上，优先 PBR 或顶点色。玻璃材质独立命名，使用 `glass` 或 `canopy`。建筑和维修站以底部中心为原点，赛机以机身重心为原点。可动部件保留独立节点。
- **比例**　城市白模每米对应 0.24 世界单位。赛机比赛缩放系数 0.34，翼展约 1.94 世界单位。赛道以 `open-04` 的路径数据为准，模型与路径需成对交付。
- **站位**　12 站分布半径 38.5，基座 Y 为 118，入口 Y 为 152，甲板 Y 为 120.75。主赛道分岔参数为 0.84，回场参数为 0.03。
- **停靠锚点**　两级模型均保留 `LANDING_ANCHOR` 空节点，局部位置为 `[0, 2.75, 0]`，缩放为 `[1, 1, 1]`。+Y 垂直甲板，+Z 朝环心。工程侧读取世界坐标后沿法线加 0.21，游隼停靠高度为 120.96。模型内不要重复计入起落架偏移。
- **动画**　高精度模型保留 `TEAM_COLOR`、`SIGNAL_RED/YELLOW/GREEN` 对应的三个信号节点、四组机械臂和 `BATTERY_LIFT`。详细节点名以清单为准。机械臂肩、肘、腕绕 X 轴，工具绕 Y 轴。升降台局部 Y 在 2.75 与 2.20 之间移动。
- **体积与路径**　高精度站建议控制在 1.2 MB 以内。比赛模型沿用 `AX-07R-{Skin}-{Level}.glb`，Race、Near、Full 分别建议小于 60 KB、200 KB、3 MB。LOD 清单写相对清单目录的文件名。赛道清单的 `tracks/...` 相对 `game-assets/`，引擎按赛道 ID 加载同名文件。

## 交付检查

1. 从当前主分支核对差异，保留无关旧文件。变更 JS 时用 `node --check` 检查脚本及抽取后的内联脚本。
2. 通过 HTTP 验证首页、文章直达、商城对比和游戏入口。涉及游戏时检查切换板块暂停、四站加载、换电、视角和存档兼容性。
3. Windows 预览脚本供本地使用。新发布只提交需要更新的文件。同步项目总纲、技术说明与更新日志，区分已验证、待验收和已弃用内容。
4. 站内宣传录制功能已弃用。保留 `af1-director.js` 及原有调用，宣传制作不依赖该功能。
