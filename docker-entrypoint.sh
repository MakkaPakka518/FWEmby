#!/bin/sh
# 容器内循环拉起，面板在线更新替换文件后能被重新拉起
set -e
trap 'kill "$PID" 2>/dev/null || true' TERM INT
while :; do
  node src/server.js &
  PID=$!
  wait "$PID" || true
  [ -f /app/data/.stop ] && exit 0
  sleep 1
done
