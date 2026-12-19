#!/usr/bin/env bash
# 私有部署辅助：用 token 创建仓库并推送，不写入 .git/config
set -euo pipefail
TOKEN="${1:?token required}"
REPO_NAME="${2:-FWEmby}"
USER_NAME="MakkaPakka518"

code=$(curl -s -o /tmp/gh-create.json -w '%{http_code}' -X POST "https://api.github.com/user/repos" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.github+json" \
  -d "{\"name\":\"$REPO_NAME\",\"description\":\"把 Forward 模块伪装成 Emby 服务：任意播放器无需模块即可播资源站\",\"private\":false,\"has_issues\":true}")
echo "create repo -> HTTP $code"
python3 - <<'PY'
import json
try:
    j=json.load(open('/tmp/gh-create.json'))
except Exception:
    j={}
print('full_name:', j.get('full_name'), '| message:', j.get('message'))
PY

cd /var/minis/workspace/fwemby
if [ ! -d .git ]; then
  git init -q
  git config user.name "$USER_NAME"
  git config user.email "$USER_NAME@users.noreply.github.com"
fi
git add -A
git -c user.name="$USER_NAME" -c user.email="$USER_NAME@users.noreply.github.com" commit -q -m "feat: FWEmby 1.0.2 — Forward 模块 → 假 Emby，含面板/一键安装/在线更新" || true
git branch -M main
git -c http.extraHeader="Authorization: Bearer $TOKEN" push -q -f "https://github.com/$USER_NAME/$REPO_NAME.git" main
echo "pushed main"
git -c http.extraHeader="Authorization: Bearer $TOKEN" push -q -f "https://github.com/$USER_NAME/$REPO_NAME.git" "v1.0.2:refs/tags/v1.0.2"
echo "pushed tag v1.0.2"