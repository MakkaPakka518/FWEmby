# Changelog

## 1.0.13
- 修复「检查更新」解析 GitHub 分支 commit 错误导致 `raw.githubusercontent.com` 请求 404 的问题，增加 GitHub API 兜底
- 修复 systemd 普通用户运行的服务里更新助手直接执行 `systemctl restart` 无权限的问题：改为通知主进程退出，由 systemd `Restart=always` 自动拉起新版，后台助手继续健康检查与失败回滚
- 面板在线更新增加旋转加载动画、流动进度条、阶段/日志/服务重启自动重连提示；点击后后台执行可离开页面，返回面板自动恢复进度，完成后自动刷新
- 分组列表新增「改名」按钮；创建/修改分组时禁止把模块 URL 填作分组名称

## 1.0.12
- 新增多分组（多 Emby 服务器）：面板可创建不同路径后缀的分组（如 `/maka`、`/capy`），各自聚合不同 Forward 模块并拥有独立库映射、账号、收藏、观看进度与会话，数据互不共享
- 支持 `/分组` 与 `/分组/emby` 两种访问前缀；保留默认分组 `/`、`/emby` 兼容，旧版配置自动迁移为默认分组
- 面板新增分组管理与切换，模块文件、库映射、Emby 账号、预览和连接信息均按当前分组隔离；版本与在线更新仍为全局

## 1.0.11
- 修复从「继续观看」进入详情页显示“未加载到相关资源 / 缺少资源”的问题：分集与季条目的 `SeriesId`、`SeasonId`、`ParentId` 统一规范化，不再错误指向分集自身 ID
- 修复通过季 ID 获取分集时 `SeriesId`/`SeasonId` 错误的问题，详情页与继续观看跳转均能正确回到所属剧集和可选集列表

## 1.0.10
- 补齐观看记录与观看进度：实现 `/Users/{uid}/Items/Resume`（继续观看）、`/Users/{uid}/Items?Filters=IsResumable` 与 `Filters=IsPlayed`（已看记录）
- 播放中上报的 `PositionTicks` 持久化为观看进度，中途停止会保留进度用于继续观看；接近片尾或客户端标记已看后记为已看完并清零进度
- 实现 `/Shows/NextUp`：根据已看完分集返回同剧下一集
- 观看进度与收藏一样持久化到 `data/userdata.json`，重启服务不丢失

## 1.0.9
- 修复客户端「我的收藏」默认显示整库内容的问题：`/Users/{uid}/Items?Filters=IsFavorite` 现在只返回当前用户真正收藏的条目，收藏数据持久化到 `data/userdata.json`
- 修复客户端详情页显示“未加载到相关资源 / 缺少资源”的问题：电影、剧集、分集列表统一补全 `MediaSources` 与 `Path`，播放时再解析真实线路
- 补齐 `/Items/{id}/Children`、`/Users/{uid}/FavoriteItems`、`/Items/{id}/Similar`、`/Studios` 等客户端常用接口，兼容更多 Emby 播放器

## 1.0.8
- 修复手机端面板横向溢出、卡片被撑宽裁切的问题：移除表格全局 `min-width:620px`，限制页面宽度与输入控件最大宽度
- 库映射改为响应式卡片布局（库名、模块、类型、参数、启用、预览在手机上自动纵向排列），窄屏不再出现横向滚动和按钮挤压
- 移动端输入框/按钮自适应换行，补充 iOS 底部安全区留白

## 1.0.7
- 修复登录后刷新面板状态时浏览器复用未登录的 401 缓存、导致登录成功仍停留在登录页的问题：面板页面与接口统一 `Cache-Control: no-store`，客户端 fetch 禁用缓存并等待状态加载完成

## 1.0.6
- 修复面板页面内嵌脚本的日志换行被服务端提前展开成真实换行，导致浏览器 JS 语法错误、登录页不显示（空白深色页）的问题

## 1.0.5
- 修复自定义 `FWEMBY_DATA` 或非项目目录安装（如 `/opt/fwemby`）时，`storage.js` 与面板会话令牌仍写入程序上级 `data/` 导致初始化失败、服务无法启动的问题；统一遵循 `FWEMBY_DATA`

## 1.0.4
- 默认端口从 8096 改为 6789（服务端、面板、在线更新、Docker、Compose、安装脚本、测试与文档统一）
- 一键安装脚本支持询问式部署：自定义部署端口（默认 6789，回车即默认）与网站管理密码（二次确认）
- 修复已安装用户只覆盖端口或密码其中一项时，另一项会被旧配置覆盖/丢失的问题；非交互缺少密码时给出明确提示
- Docker Compose 支持通过 `FWEMBY_PORT` 自定义宿主机与容器端口

## 1.0.3
- 修复检查更新时 commit 解析（git smart HTTP refs 顺序）
- 重新生成 SHA256SUMS 并锁定发布 tag

## 1.0.2
- 面板在线更新：检查 main 提交 → 独立 helper 下载/校验/备份/替换/重启/健康检查/自动回滚
- install.sh 一键安装（systemd 低权限用户、SHA256 校验、升级保留 data/ 与 widgets/）

## 1.0.1
- 面板表格窄屏横向滚动，库映射可编辑
- 面板会话跨重启保持（data/panel-token）

## 1.0.0
- Forward 模块 → Emby 伪装：Views / Items / Seasons / Episodes / PlaybackInfo / 302 播放
- Widget 沙箱（http/tmdb/html/storage/sharedCache），免 npm 依赖
- 图片代理 + SSRF 防护
