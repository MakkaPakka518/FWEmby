# Changelog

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
