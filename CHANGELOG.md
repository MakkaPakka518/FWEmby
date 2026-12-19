# Changelog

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
