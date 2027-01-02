<p align="center">
  <img src="public/img/app-icon.png" width="96" height="96" alt="Animer App Icon" />
</p>

<h1 align="center">Animer</h1>

<p align="center">
  轻量、干净、贴合 macOS（Apple Silicon / Intel）桌面审美的本地看番软件<br />
  <strong>零运行时依赖 · 零前端打包 · Bangumi 元数据 · 插件化动漫源 · 本地防盗链代理 · 多引擎弹幕 · WebGL 超分 · IINA/mpv 双向进度同步</strong>
</p>

<p align="center">
  <img src="docs/screenshots/schedule.png" alt="Animer 今日放送界面" width="100%" />
</p>

> 将**番剧元数据**、**插件化动漫源**、**本地防盗链流媒体代理**、**多引擎弹幕**、**WebGL GPU 超分 / Web Audio DSP** 与**外置播放器双向进度回传**完全解耦，零 `npm install` 依赖即可秒级启动。

## 界面预览

| 番剧详情页（氛围头图 · 官方分集 · 智能选源） | 内置影院播放器（实时弹幕 · 高能进度条 · 超分/音质/截图） |
| :---: | :---: |
| ![番剧详情页](docs/screenshots/detail.png) | ![内置影院播放器](docs/screenshots/player.png) |

| 搜索发现（季度新番筛选与题材标签） | macOS 风格分类设置中心（实时检索与自动保存） |
| :---: | :---: |
| ![搜索发现](docs/screenshots/discover.png) | ![macOS 风格分类设置中心](docs/screenshots/settings.png) |

## 核心特性

1. **番剧元数据与发现（Bangumi API v0）**
   - 每日新番放送表（按星期切换，内置缓存）
   - 关键词搜索（支持 `⌘K` 快速 Spotlight 检索，按相关度 / 热度 / 评分排序）
   - 番剧详情页（模糊氛围头图、封面、简介、评分/排名、标签、制作信息、官方分集目录）
   - 封面图片经本地代理加载，并内置离线示例目录兜底
2. **插件化动漫源系统**
   - 与 Bangumi 元数据完全解耦，自动按番名检索并匹配多源多线路，支持自定义源搜索词
   - 同时支持 **声明式 JSON 规则（`.source.json`）**（`maccms` 苹果 CMS API、`html-rule` 正则嗅探、`static` 静态片单）和 **原生 ESM JavaScript 脚本插件（`.source.mjs`）**
   - 支持热加载、源可用性测速与延迟记录、应用内可视化编辑与搜索调试器
   - 内置**开箱可用的测试源（`Animer 内置演示源`）**，提供直链 MP4 与模拟防盗链（`Referer 403` + 无 CORS）HLS `.m3u8` 双线路，首次启动即可完整验证所有功能
3. **本地流媒体代理与内置影院播放器**
   - 本地流媒体代理自动处理跨域（CORS）、防盗链（自定义 `Referer` / `Origin` / `User-Agent` / `Cookie`）、HTTP `Range` 拖动以及 `.m3u8` 主/子播放列表、`EXT-X-MAP`、`EXT-X-KEY` 与分片地址的递归重写
   - 3 级播放引擎：macOS Safari / 原生 `Animer.app` WKWebView 下直接启用 Apple Silicon 硬件原生 HLS；Chrome/Firefox 支持 `hls.js` 及内置零依赖 fMP4 MSE 引擎
   - 支持换源换线路保留当前进度、倍速（`0.5×–2.0×`）、宽屏/全屏、全套键盘快捷键及**精确到秒的断点续播**
   - **一键截图直出剪贴板（`G` / `Shift + G`）**：支持「纯净画面（兼容 WebGL 超分画布）」与「合成画面（叠加当前帧弹幕与外挂字幕）」双模式；原生 macOS 客户端经 `NSPasteboard` 直接写入系统剪贴板，并支持可选同步保存到本地目录
   - **追番更新检测与 macOS 原生通知**：低频轮询「在看」番剧的新集上架（带去重与单番冷却节流），通过 `UNUserNotificationCenter` 推送系统横幅通知并点亮更新角标，点击通知自动聚焦窗口直达新集播放页
4. **外置播放器联动（IINA / mpv）与进度双向回传**
   - 自动探测本机已安装的 **IINA**（`iina-cli` / `IINA.app`）与 **mpv**（`/opt/homebrew/bin/mpv` 等）
   - 一键调用外置播放器播放当前剧集，默认通过本地代理流传入，自动继承当前秒数、标题、超分着色器、音质预设、外挂字幕与防盗链请求头
   - 启动 `mpv` / `iina-cli` 时自动挂载临时 Unix Domain Socket（`--input-ipc-server`），低频轮询播放进度并自动回写本地观看历史、更新追番统计，达到完播阈值自动触发 Bangumi 进度同步，播放器退出后自动清理临时 Socket 与定时器
5. **独立弹幕支持（大陆优先免配置四引擎 + 巴哈姆特兜底 + 弹弹play API v2）**
   - **开箱即用大陆优先**：免配置依次匹配 **B站（WBI 签名 + Protobuf 兜底）→ Animeko 大陆公益弹幕库（Bangumi ID 精确匹配，覆盖 B站未引进日漫）→ 腾讯视频 → 爱奇艺**，未命中再由巴哈姆特动画疯兜底；设置中支持一键切换「**仅大陆弹幕**」（完全屏蔽台湾巴哈姆特）
   - **Kazumi 同款管理能力**：支持 `BiliBili / Animeko / 腾讯视频 / 爱奇艺 / Gamer 巴哈 / 弹弹play` 独立开关、相同弹幕滑动窗口合并（`×N` 计数）、关键词与 `/正则/` 屏蔽词库、两级选番选集与**跨集固定弹幕源**、弹幕搜索历史及粘贴直链（`B站 BV/ep/ss`、`bgm.tv/ep/...`、`v.qq.com`、`iqiyi.com`、`ani.gamer.com.tw`）一键直载
   - **复刻 `canvas_danmaku` 渲染引擎**：离屏 Canvas 精灵缓存（消除逐帧描边文字开销）、空闲/暂停自动停帧（0% GPU 占用），支持滚动时长、字号/字重/描边/行高、防挡字幕安全区、海量弹幕、纯白模式、跟随视频倍速与窗口字号自适应
   - **弹幕高能进度条（热力曲线）**：在播放器进度条上方叠加自适应分桶 + 抗极值平滑热力波形，随换集、换弹幕源或修改屏蔽词自动重绘，悬停即可预览高能段落，零播放性能损耗
6. **本地数据管理（SQLite）**
   - 使用 Node.js 22 内置 `node:sqlite`（WAL 模式，免编译原生依赖；旧版本自动降级为原子 JSON 存储）
   - 本地持久化追番收藏（在看 / 想看 / 看过 / 搁置）、观看历史、各源健康状态、单集/跨集弹幕绑定、弹幕屏蔽词与全部偏好设置，支持一键导出/导入 JSON 备份

---

## 在 macOS（Apple Silicon）上安装与启动

### 方式一：一键安装到「应用程序」+ 生成 `.dmg` 安装包（最省心）

下载并解压项目后，双击根目录的 **`一键安装 Animer.command`**（或在终端执行下面两行命令）：

```bash
cd ~/Downloads/animer
npm run install:macos
```

脚本会自动完成：
1. 生成 Retina 高清 macOS 应用图标（`AppIcon.icns`）；
2. 将当前 Node 运行时内嵌进 `Animer.app`（**打包后不再依赖系统 Node，可复制到任意 Apple Silicon Mac 直接运行**）；
3. 安装到 **`/Applications/Animer.app`**（可直接在「启动台 Launchpad / 聚焦搜索 Spotlight / 程序坞 Dock」打开）；
4. 同步在 `dist/` 生成可分享的 **`Animer-1.10.0-arm64.dmg`** 拖拽安装包，并自动启动 Animer。

### 方式二：单独打包 `.dmg` 或 `.pkg` 安装文件

```bash
npm run package:dmg   # 生成 dist/Animer-1.10.0-arm64.dmg（双击拖入「应用程序」）
npm run package:pkg   # 生成 dist/Animer-1.10.0-arm64.pkg（双击向导式安装）
```

> 也可以直接推送到 GitHub，通过内置的 `.github/workflows/release-macos.yml` 在云端 `macos-15` 自动构建 **Apple Silicon (`arm64`)**、**Intel (`x64`)** 安装包与约 **650 KB** 的轻量增量热更新包（`*-delta.zip`）。如需消除首次安装的 Gatekeeper 拦截提示，只需在仓库 Secrets 中配置 Apple Developer ID 与公证凭据（`APPLE_CERT_P12_BASE64`、`APPLE_CERT_PASSWORD`、`APPLE_SIGN_IDENTITY`、`APPLE_NOTARY_APPLE_ID`、`APPLE_NOTARY_TEAM_ID`、`APPLE_NOTARY_PASSWORD`），CI 将自动完成 Hardened Runtime 签名与 Apple 公证（Notarization + Staple）。

### 应用内一键更新（轻量增量热更新 + 完整包自动匹配）

首次安装好 `/Applications/Animer.app` 后，**后续版本无需再手动下载、解压、覆盖**，直接在软件内 **「设置 → 软件更新」** 完成：

- **轻量增量热更新（~650 KB）**：当原生 Swift 外壳（`.swift-sha256`）未变动时，自动仅拉取核心代码增量包（`*-delta.zip`），免去重复下载 ~40 MB 内嵌 Node 运行时；若原生外壳变动则自动回退完整包（并自动匹配 `arm64` / `x64` 架构）。

- **在线检查与一键更新**：支持 **GitHub Releases**（可选填国内下载加速前缀）或任意静态托管的 **自定义 `latest.json` 更新清单**；启动时默认后台静默检查，发现新版本后自动在侧栏标红点提示，点击「一键下载 → 立即替换并重启」自动完成原子替换、失败自动回滚与重启。
- **本地更新包原地热更新**：若暂未配置 GitHub Release，直接点击「**导入本地更新包（.zip / .dmg）**」选中新版本压缩包，软件会自动校验、更新包内核心代码与版本号、保留内置 Node/图标及全部个人数据（`~/Library/Application Support/Animer`），一键重启生效。

### 方式三：轻量开发 / 浏览器运行

```bash
npm start
# 启动后访问 http://127.0.0.1:4820（或双击 Animer.command）
```

> 前置条件：本地打包需要已安装 Node.js 22+（`brew install node`）与 Apple 命令行工具（`xcode-select --install`）；打包完成后的 `Animer.app` / `.dmg` / `.pkg` 内置独立运行时，在目标 Mac 上无需再装 Node。
> 可选：若主要在 Chrome 中使用且需离线播放 MPEG-TS 格式 `.m3u8`，可运行一次 `bash scripts/fetch-hls-vendor.sh` 将 `hls.min.js` 缓存至本地 `public/vendor/`。

---

## 扩展外部动漫源与导入社区规则

所有动漫源插件位于 `sources/`（项目内置目录）和用户数据目录下的 `sources/`（原生 `.app` 模式为 `~/Library/Application Support/Animer/sources`，本地开发模式为 `./data/sources`）。

### 一键导入社区规则（推荐）

在软件左侧点击 **「动漫源 → 导入社区规则」**，支持三种方式（**粘贴文本** / **远程订阅链接** / **上传本地 `.json` 文件**）自动识别并批量导入以下社区格式：

- **Kazumi 规则**：
  - 单条 Kazumi 规则 JSON（支持经典 XPath 规则及 Kazumi API Level 8/9 JSONPath 规则）
  - Kazumi 客户端导出的 Base64 分享串
  - Kazumi 规则数组或社区规则仓库的 `index.json` 订阅链接（自动拉取同目录下子规则文件）
  - 原生 `Animer.app` 内置离屏 `WKWebView` 视频流嗅探桥，自动兼容动态 JS 渲染的 Kazumi 播放页
- **TVBox / ZyPlayer / MacCMS 订阅**：
  - 支持 `{ "sites": [...] }`、`{ "tbl_site": [...] }` 或数组格式的订阅 JSON，自动转换标准 **MacCMS JSON** 与 **MacCMS XML** 站点，并跳过不兼容的 JAR 爬虫源
- **导入后一键切换**：默认勾选「导入后自动关闭内置演示源」，导入完成后可直接点「全部测速」验证可用源。

### 手动编写规则或脚本插件

也可以在软件内「**动漫源 → 新建规则 / 插件**」创建并热加载，或复制 `sources/` 中的模板文件并去掉 `.example` 后缀：

1. **MacCMS / 苹果 CMS 源（`*.source.json`，`type: "maccms"`）**：兼容 JSON 与 XML VOD API，自动拆分多线路与剧集列表。
2. **Kazumi 规则（`*.source.json`，`type: "kazumi"` 或直接放入原始 Kazumi `.json`）**：完整支持 XPath 与 API 模式。
3. **HTML 正则解析源（`*.source.json`，`type: "html-rule"`）**：配置搜索页、详情页与播放页正则，内置 `player_aaaa`（含 encrypt 0/1/2）与 `.m3u8`/`.mp4` 自动嗅探。
4. **JavaScript 插件源（`*.source.mjs`）**：导出 `manifest`、`search`、`getDetail`、`resolveStream` 与可选 `healthCheck`，可应对任意复杂动态接口。

---

## 配置弹幕与外置播放器

- **大陆免配置四引擎（默认开箱即用）**：默认采用「智能自动（大陆优先）」模式，按 **B站(WBI) → Animeko 大陆公益库 → 腾讯视频 → 爱奇艺 → 巴哈姆特兜底** 的顺序自动匹配；若希望完全排除台湾巴哈姆特弹幕，可在「**设置 → 独立弹幕服务**」将模式设为「**仅大陆弹幕**」。播放器右侧「**弹幕**」面板同样支持搜番选集、跨集固定与直链直载（`B站` / `bgm.tv` / `v.qq.com` / `iqiyi.com` / `ani.gamer.com.tw`）。
- **弹弹play 聚合弹幕（可选增强）**：如需接入弹弹play 开放弹幕库或自建 `danmu_api` 中继，可在 [弹弹play 开放弹幕网络文档](https://doc.dandanplay.com/open/) 申请免费 `AppId` 与 `AppSecret`，填入「**设置 → 独立弹幕服务**」保存即可（或通过环境变量 `DANDANPLAY_APP_ID` / `DANDANPLAY_APP_SECRET` 注入）。
- **外置播放器**：通过 Homebrew 安装后自动识别：
  ```bash
  brew install --cask iina
  brew install mpv
  ```

---

## 播放器快捷键

| 快捷键 | 功能 | 快捷键 | 功能 |
| :--- | :--- | :--- | :--- |
| `Space` / `K` | 播放 / 暂停 | `F` | 全屏切换 |
| `←` / `→` | 快退 / 快进 5 秒 | `W` / `T` | 宽屏影院模式 |
| `Shift + ←/→` | 快退 / 快进 30 秒 | `D` | 弹幕开关 |
| `J` / `L` | 快退 / 快进 10 秒 | `N` / `P` | 下一集 / 上一集 |
| `S` | 跳过片头（默认 85 秒） | `[` / `]` / `\` | 减速 / 加速 / 重置 1.0× |
| `↑` / `↓` / `M` | 音量调节 / 静音 | `C` / `U` / `A` | 外挂字幕 / GPU 超分 / 音质预设 |
| `G` | 一键截图（写入系统剪贴板） | `Shift + G` | 切换截图模式（纯净 / 合成） |
| `I` | 画中画切换 | `⌘K` / `?` | 全局搜索 / 快捷键面板 |

---

## 目录结构与测试

```text
animer/
├── src/
│   ├── server.js                 # HTTP 路由、静态服务与生命周期管理
│   ├── config.js                 # 路径与环境变量解析
│   ├── db/store.js               # SQLite (node:sqlite WAL) 持久化层
│   └── services/
│       ├── bangumi.js            # Bangumi API v0 客户端与缓存
│       ├── proxy.js              # 本地流媒体代理（CORS/Referer/Range/.m3u8 重写）
│       ├── sourceManager.js      # 插件引擎（MacCMS / HTML 规则 / ESM 脚本热加载）
│       ├── danmaku.js            # 弹弹play v2 签名客户端、XML 解析与匹配
│       ├── externalPlayer.js     # IINA / mpv 探测与调用
│       └── demoUpstream.js       # 内置测试流（含模拟防盗链 403 上游）
├── sources/                      # 动漫源插件目录与模板
├── public/                       # 暗色 macOS 桌面风格前端与 Canvas 弹幕引擎
├── macos/AnimerApp.swift         # Apple Silicon 原生 WKWebView 桌面壳
├── scripts/                      # macOS .app 构建与工具脚本
└── tests/                        # 后端自动化集成测试
```

运行测试与零构建静态类型检查（JSDoc + `tsc --noEmit`）：

```bash
npm run typecheck
npm test
```
