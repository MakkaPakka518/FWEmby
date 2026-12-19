#!/usr/bin/env bash
# 私有部署辅助：创建仓库并推送（token 不写入 .git/config）
set -uo pipefail
TOKEN="${1:?token required}"
REPO_NAME="${2:-FWEmby}"
USER_NAME="MakkaPakka518"
cd /var/minis/workspace/fwemby

if [ ! -d .git ]; then
  git init -q
fi
git config user.name "$USER_NAME"
git config user.email "$USER_NAME@users.noreply.github.com"
git add -A
git -c user.name="$USER_NAME" -c user.email="$USER_NAME@users.noreply.github.com" commit -q -m "chore: sync $(date +%F)" || true
git branch -M main

GIT_TERMINAL_PROMPT=0 git push -f "https://x-access-token:${TOKEN}@github.com/${USER_NAME}/${REPO_NAME}.git" main:main
rc=$?
echo "push main rc=$rc"
GIT_TERMINAL_PROMPT=0 git push -f "https://x-access-token:${TOKEN}@github.com/${USER_NAME}/${REPO_NAME}.git" "refs/tags/v1.0.2:refs/tags/v1.0.2"
echo "push tag rc=$?"