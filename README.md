# FWEmby

把 **Forward 的模块**（只要资源/列表/详情/播放这几类函数）伪装成一个 **Emby 服务器**，
这样 Infuse / VidHub / SenPlayer / Rex 这类只认 Emby 协议的播放器，不用装模块也能直接浏览和播放资源站。

零 npm 依赖：内置 cheerio bundle + 自研 widget 沙箱，Node ≥ 18 即可跑。

## 与 FAKEMBY 的关系

另一个相关项目是 [FAKEMBY](https://github.com/MakkaPakka518/FAKEMBY)：面向固定 MacCMS 接口（czzy）的 Emby 伪装服务，使用 SQLite 做全量同步入库、TMDB 聚合与增量对账，适合资源源固定、希望提前落库的场景。

FWEmby 则是同一思路的通用版：不绑定具体资源站，直接运行时解释执行任意 Forward 模块，按需实时查询，无需建表入库。

| | [FAKEMBY](https://github.com/MakkaPakka518/FAKEMBY) | FWEmby（本项目） |
|---|---|---|
| 数据源 | 固定 MacCMS 接口（czzy），SQLite 全量同步 | **任意 Forward 模块**，运行时解释执行 |
| 新增资源站 | 改代码/配置 | 面板里贴一个 `.js` 或 URL |
| 结构 | 同步入库、TMDB 聚合、增量对账 | 实时查（带 TTL 缓存），无库同步 |
| 播放 | 同（PlaybackInfo + 302） | 同（PlaybackInfo + 302，带防盗链头） |

## 一键安装（VPS，推荐）

```bash
curl -fsSL https://raw.githubusercontent.com/MakkaPakka518/FWEmby/main/install.sh | bash
```

脚本会锁定到带 `SHA256SUMS` 的发布 tag，校验后安装到 `/opt/fwemby`，缺 Node 时自动装 Node 24。

默认可交互询问两项配置（直接回车使用默认端口）：
- **部署端口**：默认 `6789`，支持输入 `1-65535` 的自定义端口
- **网站管理密码**：登录面板/网站用（不是 Emby 播放账号密码），需输入两次确认

已有安装直接重跑脚本会保留原端口、密码与 `data/`；也可以用环境变量指定其中任意一项覆盖原配置。

- 非交互：`FWEMBY_PORT=6789 FWEMBY_PANEL_PASSWORD=xxx bash install.sh`
- 只看计划：`bash install.sh --dry-run`
- 指定版本：`FWEMBY_VERSION=1.0.11 bash install.sh`

装完打开 `http://IP:端口/panel`：

1. 面板密码登录
2. 「添加 Forward 模块」贴模块 JS 地址或源码（资源站模块，含 `loadList`/`loadDetail`/`loadResource`）
3. 「库映射」里确认模块已登记为 Emby 库，点「预览」实测能出数据
4. 「Emby 账号」创建播放器用的账号（默认 `admin/admin`，先改）
5. 播放器添加服务器 `http://IP:端口`，用该账号登录

## 在线更新（面板一键）

「版本与在线更新」卡片：

- **检查更新**：读仓库 `main` 的 VERSION 与最新 commit，显示更新日志。
- **立即更新**：启动独立于 Web 进程的 helper：
  下载 tarball → 校验 VERSION 与包结构 → 备份当前版本到 `data/update-backups/` →
  替换 `src/` `lib/` 与程序文件（保留 `data/` `widgets/`）→ 重启（systemd 或 nohup）→
  轮询 `/System/Info/Public` 直到 `FWEmbyVersion` 等于目标版本 →
  失败自动回滚并重新拉起旧版。
- 进度持久化在 `data/update-state.json`，关页面/锁屏不影响；面板显示旋转加载动画、流动进度条、当前阶段与日志，服务重启断线时自动重连，更新完成自动刷新页面。
- systemd 安装下更新助手只通知主进程退出，由 unit 的 `Restart=always` 自动拉起新版（`KillMode=process` 保留助手继续做健康检查和失败回滚）。
- 保留最近 3 份备份。

## Docker

```bash
FWEMBY_PORT=6789 FWEMBY_PANEL_PASSWORD='强密码' docker compose up -d --build
# 自定义端口：FWEMBY_PORT=9000 FWEMBY_PANEL_PASSWORD='强密码' docker compose up -d --build
```

容器内 entrypoint 会循环拉起 node，面板更新替换文件后能自动生效；
但重建容器会回到镜像版本，长期使用建议 `--build` 或在镜像外挂载 `src/`。

## 反向代理（公网必做）

```caddy
fwemby.example.com {
  reverse_proxy 127.0.0.1:6789
}
```

面板与 Emby 共用端口，默认明文 HTTP；公网请务必套 HTTPS。
## 启动

```bash
cd fwemby   # 或 /opt/fwemby
node src/init.js                 # 首次：扫描 widgets/、生成 sources/libraries、建 admin/admin
node src/server.js --port 6789
```

面板：`http://<ip>:6789/panel`，密码在启动日志 `panel password: xxx`，可用环境变量固定：

```bash
FWEMBY_PANEL_PASSWORD=你的密码 TMDB_API_KEY=xxx node src/server.js
```

Docker：

```bash
docker compose up -d --build
```

## 播放器里怎么加

| 项 | 值 |
|---|---|
| 类型 | Emby / 媒体服务器 |
| 地址 | `http://<ip>:6789`（带 `/emby` 也可以；分组则填 `http://<ip>:6789/<后缀>` 或加 `/emby`） |
| 账号 | 面板 → 当前分组「Emby 账号」里创建的（默认分组默认 `admin/admin`，**记得改**） |

## 多分组（多个独立 Emby 服务器）

面板顶部「Emby 分组」可创建多个分组，每个分组通过访问路径后缀区分，并拥有独立的模块、库映射、Emby 账号、收藏、观看进度和会话，数据互不共享。

| 分组 | 访问地址（示例） |
|---|---|
| 默认分组 | `http://<ip>:6789` 或 `http://<ip>:6789/emby` |
| 路径后缀 `maka` | `http://<ip>:6789/maka` 或 `http://<ip>:6789/maka/emby` |
| 路径后缀 `capy` | `http://<ip>:6789/capy` 或 `http://<ip>:6789/capy/emby` |

- 在面板创建分组后，先「切换管理」到该分组，再为它添加模块、库映射和 Emby 账号；不同分组可以使用不同模块，也可以各自使用独立账号。
- 路径后缀只允许小写字母、数字、`-`、`_`（1–32 位），`panel`、`api`、`emby` 等为保留路径。
- 默认分组保持 `/`、`/emby` 兼容，升级后原有配置与数据自动归入默认分组；删除分组不会删除默认分组。
- 面板 `/panel` 与 `/api/panel` 始终在根路径，不随分组路径变化。

## 模块要求

面板里添加的 `.js` 必须符合 ForwardWidget 协议，本项目只用这几类：

| 用途 | 需要的函数 |
|---|---|
| 片库列表 | `WidgetMetadata.modules[].functionName`（通常是 `loadList`），返回 `VideoItem[]` |
| 详情/选集 | `loadDetail(link)` → `episodeItems[]`（每项要有 `link`/`id`） |
| 播放线路 | `loadResource(epLink)` 或模块 `type: "stream"` 的模块 → `[{name,url,customHeaders}]` |
| 搜索 | `WidgetMetadata.search.functionName` |

`type: "danmu"` / `"subtitle"` 的模块会被跳过（不映射成库）。

沙箱内可用：`Widget.http.*`、`Widget.tmdb.get`、`Widget.html.load`(cheerio)、
`Widget.storage.*`、`Widget.sharedCache.*`、`console`、标准 Web API 子集。

## 实现的 Emby 端点

```
/System/Info/Public  /System/Info  /System/Ping
/Users/Public  /Users/AuthenticateByName  /Users  /Users/{id}
/Users/{id}/Views  /Library/MediaFolders  /Library/VirtualFolders
/Users/{id}/Items  /Items  /Users/{id}/Items/{id}  /Items/{id}
/Users/{id}/Items/Latest  /Users/{id}/Items/Resume  /Shows/NextUp
/Shows/{id}/Seasons  /Shows/{id}/Episodes
/Search/Hints  /Genres  /Users/{id}/Genres
/Items/{id}/Images/{Primary|Backdrop}/{idx}
/Items/{id}/PlaybackInfo  /Videos/{id}/{stream,master.m3u8,original.m3u8}
/Sessions/Playing*, /Users/{id}/Items/{id}/UserData, FavoriteItems, PlayedItems
```

映射关系：

- 每个被勾选的模块 → 一个 `CollectionFolder`（视图）
- 模块返回的 `VideoItem` → `Movie` 或 `Series`
- `loadDetail().episodeItems` → `Season` + `Episode`（季号固定 1）
- `loadResource()` → `MediaSources[]`（`Container: m3u8`, `SupportsDirectPlay: true`）
- `Path` 指向本服务 `/emby/Videos/{epId}/stream` → **302** 到真实地址，并把模块给的
  `customHeaders`（Referer/UA）带上；播放器不带 UA 也能播（实测 czzy 切片无 UA 可 206）

## 已知限制

- **不做转码**，只 DirectPlay：源是什么就得播放器能解什么（HLS/TS 普遍没问题）。
- **不做 HLS 重写代理**：m3u8 里是绝对切片地址，播放器直连 CDN。若某源要求切片级
  Referer，需要再加一层重写（`/Videos/{id}/index.m3u8` 改写为本地切片代理）。
- Item ID 是 `fw` + sha1(moduleKey|link) 的 24 位，映射记录落 `data/items/<id>.json`；
  清空 items 目录会让已收藏的 ID 失效。
- 收藏与观看进度持久化到 `data/userdata.json`，按分组隔离；更新服务不会丢失。
- 面板密码明文存 `data/config.json`（600），公网务必加 HTTPS 反代。

## 文件

```
src/runtime.js   Forward 模块沙箱（Widget API 桥接）
src/http.js      Widget.http 实现（params/redirect/base64/decodable）
src/tmdb.js      Widget.tmdb.get（直连或 TMDB_PROXY）
src/storage.js   Widget.storage / sharedCache
src/emby.js      VideoItem → Emby Item / MediaSources
src/server.js    Emby 路由 + 播放 302
src/panel.js     面板（分组管理、源管理、库映射、预览、账号）
lib/cheerio.js   从 IPA 内 bundle 提取的 cheerio，免 npm
```