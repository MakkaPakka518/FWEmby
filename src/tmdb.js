'use strict';
// Widget.tmdb.get(api, {params}) —— 原实现由 Swift 侧带官方 key 请求 TMDB
// 此处两种模式：
//   1) TMDB_PROXY 设置时：GET <TMDB_PROXY>/<api>?<params>（与你自己的中转配合）
//   2) 否则：GET https://api.themoviedb.org/3/<api>?api_key=TMDB_API_KEY&<params>
// 返回 TMDB 原始 body（不包 .data），与官方语义一致

const DEFAULT_HOST = 'https://api.themoviedb.org/3';

async function tmdbGet(api, options = {}) {
  const key = process.env.TMDB_API_KEY || '';
  const proxy = process.env.TMDB_PROXY || '';
  const params = { language: 'zh-CN', ...(options.params || {}) };
  api = String(api || '').replace(/^\/+/, '');
  if (!api) throw new Error('tmdb.get: api path required');

  let url;
  if (proxy) {
    const base = proxy.replace(/\/+$/, '');
    url = /^https?:/.test(base) ? base : `https://${base}`;
    url = `${url}/${api}`;
  } else {
    if (!key) throw new Error('tmdb.get: 未配置 TMDB_API_KEY 或 TMDB_PROXY');
    url = `${DEFAULT_HOST}/${api}`;
  }

  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    usp.append(k, String(v));
  }
  if (!proxy && key) usp.set('api_key', key);

  const res = await fetch(`${url}?${usp}`, {
    headers: {
      accept: 'application/json',
      'user-agent': 'Forward/1.3.19',
      ...(proxy && key ? { 'x-tmdb-key': key } : {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`tmdb.get ${res.status}: ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return text; }
}

function createTmdbBridge() {
  return { get: tmdbGet };
}

module.exports = { createTmdbBridge, tmdbGet };