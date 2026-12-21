# AF1 · Aerial Formula 1 官方门户

**AF1 (Aerial Formula 1)** 低空全产业信息平台与多旋翼竞速官方媒体门户，纯静态零后端架构，支持 GitHub Pages / Cloudflare Pages / EdgeOne Pages 一键部署，并内置 GitHub Actions 每日自动化采编流水线。

## 四大独立板块与核心能力

1. **低空信息站（专属工具：收藏夹 + Hero 3D 赛机展台）**：首屏集成共享 Three.js 3D 赛机展台，收录政策法规、创新与供应链信息、比赛信息、产品发布四大栏目及 `AF1新闻部` 每日深度特稿，支持文章标签点击筛选、交互式沙盘、站内收藏夹与深链接（`#article=<id>`）。
2. **空中商城（专属工具：产品对比器）**：覆盖消费级无人机、工业级无人机与 eVTOL 飞行汽车产品库，支持四维筛选、产品标签一键筛选、多机型同屏参数对比（`#compare=<id1>,<id2>`）、商品深链接（`#product=<id>`）及官网直达。
3. **赛事TV（专属工具：赛事订阅与通知中心）**：左侧三大类（世界范围 / 中国范围 / 科研类）+ 顶部橙色赛事横轨 + 赛事主视觉 + 赛程时间轴 + 参赛战队档案，支持顶栏通知中心订阅提醒及深链接（`#tv` / `#event=<id>` / `#team=<id>`）。
4. **AF1 游戏（第四板块 · 本地托管 Three.js r128）**：独立模块化的 3D 多旋翼竞速策略模拟游戏（`af1-game.css`、`af1-craft-3d.js`、`af1-game.js`、`three.min.js`），支持桌面端单屏锁定、窄屏纵向滚动回退、切页 WebGL/音效自动休眠与主站静音开关双向同步，支持 `#game` 直达路由与独立本地存档（`af1_game_save_v1`）。

## 自动化更新管线

- **每日资讯采编与特稿**：由 `.github/workflows/a1_auto_pipeline.yml` 驱动 `scripts/daily_crawler.py` 与 `scripts/daily_newsroom_writer.py` 自动更新 `data/news.json`。
- **空中商城与赛事同步**：由 `scripts/daily_mall_updater.py` 与 `scripts/daily_events_updater.py` 维护 `data/mall_products.json` 与 `data/events.json`。
- **双模式加载**：在线 HTTPS 环境下直接异步拉取最新 JSON（跳过离线兜底脚本以节省首屏流量）；本地 `file://` 直接打开时按需加载 `data/news_archive.js` 兜底展示完整历史资讯。
