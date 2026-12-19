#!/usr/bin/env bash
# 生成 SHA256SUMS 并打 tag（发布用）
#   ./make-release.sh            # 用 VERSION 文件里的版本
#   ./make-release.sh 1.0.3      # 覆盖版本
set -euo pipefail
cd "$(dirname "$0")"
V="${1:-$(tr -d '[:space:]' < VERSION)}"
printf '%s\n' "$V" > VERSION
FILES="src/server.js src/runtime.js src/emby.js src/panel.js src/store.js src/updater.js src/update-helper.js src/http.js src/tmdb.js src/storage.js src/init.js lib/cheerio.js package.json VERSION CHANGELOG.md README.md install.sh Dockerfile docker-compose.yml docker-entrypoint.sh make-release.sh"
: > SHA256SUMS
for f in $FILES; do [ -f "$f" ] && sha256sum "$f" >> SHA256SUMS; done
echo "SHA256SUMS 已生成（$V，$(wc -l < SHA256SUMS) 个文件）"
git add -A && git commit -m "release: v$V" || true
git tag -f "v$V"
echo "打 tag: v$V"
echo "推送: git push origin main && git push origin v$V"
