'use strict';
// 面板：總覽 / 分組 / 模組 / 媒體庫 / 帳號 / 設定（繁體中文，FAKEMBY 風格）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COOKIE = 'fwemby_panel';
const PORT_OF = (req) => (req && req.socket && req.socket.localPort) || 6789;
const DATA_DIR = process.env.FWEMBY_DATA || path.join(__dirname, '..', 'data');
const WIDGETS_DIR = path.join(__dirname, '..', 'widgets');
const TOKEN_FILE = path.join(DATA_DIR, 'panel-token');
let panelToken = null;
function currentToken() {
  if (panelToken) return panelToken;
  try { panelToken = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
  return panelToken;
}

function panelAuthed(req) {
  const raw = String(req.headers.cookie || '');
  const m = new RegExp(COOKIE + '=([^;]+)').exec(raw);
  if (!m || !currentToken()) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(currentToken());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setCookie(req, res, value) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = proto === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure}`);
}

// 面板登入限速：同一 IP 10 分鐘內失敗 5 次鎖 10 分鐘
const loginFails = new Map(); // ip -> { count, firstAt, lockedUntil }
function loginLocked(ip) {
  const e = loginFails.get(ip);
  return !!(e && e.lockedUntil && e.lockedUntil > Date.now());
}
function loginFailed(ip) {
  const now = Date.now();
  let e = loginFails.get(ip);
  if (!e || now - e.firstAt > 10 * 60 * 1000) e = { count: 0, firstAt: now, lockedUntil: 0 };
  e.count += 1;
  if (e.count >= 5) e.lockedUntil = now + 10 * 60 * 1000;
  loginFails.set(ip, e);
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';
}
function passwordEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const RESERVED_SLUGS = new Set(['panel', 'api', 'emby', 'system', 'users', 'items', 'shows', 'videos', 'sessions', 'search', 'genres', 'branding', 'library', 'devices', 'studios', 'persons', 'web', 'favicon.ico']);
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

async function handle(req, res, p, url, ctx) {
  const { cfg, store, send, readBody, baseUrl, VERSION, updater, allGroups, defaultGroup, groupBySlug, groupPath, runtimeFor, reloadRuntime, dropRuntime, migrateGroupSlug } = ctx;
  res.setHeader('Cache-Control', 'no-store');

  // 登入（面板密碼全域共用）
  if (p === '/api/panel/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (loginLocked(ip)) return send(res, 429, { error: '嘗試次數過多，請 10 分鐘後再試' });
    const body = await readBody(req);
    if (passwordEqual(body.password || '', cfg.panelPassword)) {
      loginFails.delete(ip);
      panelToken = crypto.randomBytes(24).toString('hex');
      try { fs.writeFileSync(TOKEN_FILE, panelToken, { mode: 0o600 }); } catch {}
      setCookie(req, res, panelToken);
      return send(res, 200, { ok: true });
    }
    loginFailed(ip);
    return send(res, 401, { error: '密碼錯誤' });
  }
  if (p === '/api/panel/logout' && req.method === 'POST') {
    if (panelAuthed(req)) { panelToken = null; try { fs.unlinkSync(TOKEN_FILE); } catch {} }
    setCookie(req, res, '');
    return send(res, 200, { ok: true });
  }

  if (p === '/panel' || p === '/' || p.startsWith('/panel/')) {
    return send(res, 200, HTML, 'text/html; charset=utf-8');
  }

  if (!panelAuthed(req)) return send(res, 401, { error: 'unauthorized' });

  function pickGroup(body) {
    const slug = body && body.group !== undefined ? String(body.group) : (url.searchParams.get('group') || '');
    return groupBySlug(slug) || defaultGroup();
  }

  if (p === '/api/panel/state') {
    const displayName = (g) => {
      const n = g.name || g.slug || '預設分組';
      return n === '默认分组' ? '預設分組' : n;
    };
    const groups = allGroups().map((g) => {
      const rt = runtimeFor(g);
      return {
        slug: g.slug || '',
        name: displayName(g),
        serverName: g.serverName || 'FWEmby',
        serverId: g.serverId,
        path: groupPath(g) || '/',
        embyUrl: baseUrl(req) + groupPath(g),
        sources: (g.sources || []).map((s) => ({ ...s })),
        libraries: (g.libraries || []).map((l) => ({
          ...l, handler: handlerOf(l), viewId: store.viewId(l.key),
          params: (l.params && typeof l.params === 'object' && !Array.isArray(l.params)) ? l.params : {},
        })),
        users: (g.users || []).map((u) => ({
          id: u.id, username: u.username, createdAt: u.createdAt || null,
          existsIn: allGroups()
            .filter((x) => (x.users || []).some((y) => y.username.toLowerCase() === u.username.toLowerCase()))
            .map((x) => displayName(x)),
        })),
        widgets: rt.list().map((w) => ({
          id: w.id, metaId: w.metaId || w.id, title: w.title, version: w.version, file: w.file,
          modules: (w.modules || []).map((m) => ({
            id: m.id, title: m.title, type: m.type || null,
            functionName: m.functionName, params: (m.params || []).map((x) => ({ name: x.name, title: x.title, type: x.type, value: x.value, default: x.default, enumOptions: x.enumOptions || x.options || null })),
            cacheDuration: m.cacheDuration,
          })),
          search: w.search ? { functionName: w.search.functionName, title: w.search.title } : null,
        })),
      };
    });
    return send(res, 200, {
      version: VERSION,
      lang: cfg.panelLang === 'zh-TW' ? 'zh-TW' : 'zh-CN',
      update: updater ? updater.publicSnapshot(store.DATA, VERSION) : null,
      groups,
    });
  }

  // ---------- 分組 ----------
  if (p === '/api/panel/groups' && req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (/^https?:\/\//i.test(name)) return send(res, 400, { error: '「分組名稱」請填名稱（如 家人），模組地址填到「模組」頁' });
    const slug = String(body.slug || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(slug)) return send(res, 400, { error: '路徑後綴只能用小寫字母、數字、-、_（1-32 位）' });
    if (RESERVED_SLUGS.has(slug)) return send(res, 400, { error: '該路徑後綴為保留路徑' });
    if (groupBySlug(slug)) return send(res, 400, { error: '該路徑後綴已存在' });
    const displayName = name || slug;
    const g = {
      slug, name: displayName,
      serverName: String(body.serverName || '').trim() || ('FWEmby · ' + displayName),
      serverId: crypto.randomBytes(8).toString('hex'),
      sources: [], libraries: [], users: [], createdAt: Date.now(),
    };
    allGroups().push(g);
    store.save();
    return send(res, 200, { ok: true, group: { slug: g.slug, name: g.name } });
  }
  if (p === '/api/panel/groups/update' && req.method === 'POST') {
    const body = await readBody(req);
    const g = groupBySlug(String(body.slug || ''));
    if (!g) return send(res, 404, { error: '分組不存在' });
    if (body.name !== undefined) {
      const n = String(body.name).trim();
      if (/^https?:\/\//i.test(n)) return send(res, 400, { error: '「分組名稱」請填名稱，不能填模組地址' });
      if (n) g.name = n;
    }
    if (body.serverName !== undefined) { const n = String(body.serverName).trim(); if (n) g.serverName = n; }
    if (body.newSlug !== undefined) {
      const newSlug = String(body.newSlug || '').trim().toLowerCase();
      const oldSlug = g.slug || '';
      if (newSlug !== oldSlug) {
        if (!oldSlug) return send(res, 400, { error: '預設分組路徑固定 /emby，不能改' });
        if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(newSlug)) return send(res, 400, { error: '路徑後綴只能用小寫英文、數字、-、_，且不能以符號開頭' });
        if (RESERVED_SLUGS.has(newSlug)) return send(res, 400, { error: '該路徑後綴為保留路徑' });
        if (groupBySlug(newSlug)) return send(res, 400, { error: '該路徑後綴已存在' });
        const oldDir = path.join(WIDGETS_DIR, oldSlug);
        const newDir = path.join(WIDGETS_DIR, newSlug);
        if (fs.existsSync(newDir)) return send(res, 400, { error: '目標路徑已有模組檔案，請換一個後綴' });
        if (fs.existsSync(oldDir)) fs.renameSync(oldDir, newDir);
        const oldWid = 'grp:' + oldSlug + ':';
        const newWid = 'grp:' + newSlug + ':';
        for (const s of g.sources || []) {
          if (s.file && s.file.startsWith(oldSlug + '/')) s.file = newSlug + s.file.slice(oldSlug.length);
          if (s.widgetId && s.widgetId.startsWith(oldWid)) s.widgetId = newWid + s.widgetId.slice(oldWid.length);
          s.group = newSlug;
        }
        for (const l of g.libraries || []) {
          if (l.widgetId && l.widgetId.startsWith(oldWid)) l.widgetId = newWid + l.widgetId.slice(oldWid.length);
          if (l.key && l.key.startsWith(oldWid)) l.key = newWid + l.key.slice(oldWid.length);
          l.group = newSlug;
        }
        g.slug = newSlug;
        if (migrateGroupSlug) migrateGroupSlug(oldSlug, newSlug);
        else if (dropRuntime) dropRuntime(oldSlug);
        if (reloadRuntime) reloadRuntime(g);
      }
    }
    store.save();
    return send(res, 200, { ok: true, slug: g.slug || '' });
  }
  if (p === '/api/panel/groups' && req.method === 'DELETE') {
    const slug = url.searchParams.get('slug');
    if (slug === null) return send(res, 400, { error: '缺少分組路徑' });
    if (slug === '') return send(res, 400, { error: '預設分組不可刪除' });
    const g = groupBySlug(slug);
    if (!g) return send(res, 404, { error: '分組不存在' });
    if (allGroups().length <= 1) return send(res, 400, { error: '至少保留一個分組' });
    const idx = allGroups().findIndex((x) => (x.slug || '') === slug);
    if (idx >= 0) allGroups().splice(idx, 1);
    if (dropRuntime) dropRuntime(slug);
    try {
      if (slug) {
        fs.rmSync(path.join(WIDGETS_DIR, slug), { recursive: true, force: true });
      } else {
        // 預設分組的模組檔在 widgets 根目錄，只刪它自己的檔案，不能刪整個目錄
        for (const s of g.sources || []) {
          if (s.file && !s.file.includes('..') && !path.isAbsolute(s.file)) {
            fs.rmSync(path.join(WIDGETS_DIR, s.file), { force: true });
          }
        }
      }
    } catch {}
    store.save();
    return send(res, 200, { ok: true });
  }

  // ---------- 模組源（按分組獨立） ----------
  async function installSource(group, { content, name, sourceUrl }) {
    name = (name || 'widget').replace(/[^\w.-]/g, '_');
    if (!name.endsWith('.js')) name += '.js';
    const relFile = group.slug ? (group.slug + '/' + name) : name;
    const absFile = path.join(WIDGETS_DIR, relFile);
    const old = (group.sources || []).find((s) => s.file === relFile);
    const rt = runtimeFor(group);
    const widOpt = old && old.widgetId ? old.widgetId : (group.slug ? ('grp:' + group.slug + ':' + name) : null);
    // 先驗證能載入才寫檔，壞模組不留在硬碟上
    let widgetId;
    try {
      widgetId = rt.loadSource(content, { file: absFile, ...(widOpt ? { widgetId: widOpt } : {}) });
    } catch (e) {
      throw Object.assign(new Error('載入失敗: ' + e.message), { status: 400 });
    }
    const meta = rt.get(widgetId).meta;
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    fs.writeFileSync(absFile, content);
    if (old && old.widgetId && old.widgetId !== widgetId) {
      group.libraries = (group.libraries || []).filter((l) => l.widgetId !== old.widgetId);
    }
    group.sources = (group.sources || []).filter((s) => s.file !== relFile);
    group.sources.push({
      file: relFile, widgetId, title: meta.title, version: meta.version,
      enabled: true, addedAt: old ? old.addedAt : Date.now(), updatedAt: Date.now(),
      group: group.slug || '',
      sourceUrl: sourceUrl || (old && old.sourceUrl) || '',
    });
    // 清掉舊版無 id 模組留下的孤兒庫（key 以 /undefined 結尾）
    group.libraries = (group.libraries || []).filter(
      (l) => !(l.widgetId === widgetId && (!l.moduleId || l.moduleId === 'undefined'))
    );
    for (const m of meta.modules || []) {
      if (m.type === 'stream' || m.type === 'danmu' || m.type === 'subtitle') continue;
      const key = widgetId + '/' + m.id;
      if (!(group.libraries || []).some((l) => l.key === key)) {
        // 有分類的庫自動登記時預設選「全部」
        const params = {};
        for (const p of m.params || []) {
          if (p.type === 'enumeration' && (p.enumOptions || p.options || []).length) params[p.name] = '__all__';
        }
        group.libraries.push({
          key, widgetId, moduleId: m.id, group: group.slug || '',
          name: `${meta.title} · ${m.title}`,
          collection: 'mixed', enabled: true, params, order: group.libraries.length,
        });
      }
    }
    store.save();
    reloadRuntime(group);
    return { widgetId, title: meta.title, version: meta.version, file: relFile };
  }

  async function fetchSourceUrl(sourceUrl) {
    const r = await fetch(sourceUrl, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw Object.assign(new Error(`下載失敗 ${r.status}`), { status: 502 });
    const content = await r.text();
    if (Buffer.byteLength(content) > MAX_SOURCE_BYTES) throw Object.assign(new Error('模組檔案過大（上限 8MB）'), { status: 400 });
    return content;
  }

  if (p === '/api/panel/sources' && req.method === 'POST') {
    const body = await readBody(req, MAX_SOURCE_BYTES);
    const group = pickGroup(body);
    let content = body.content || '';
    let name = String(body.name || '');
    let sourceUrl = '';
    try {
      if (!content && body.url) {
        sourceUrl = String(body.url);
        content = await fetchSourceUrl(sourceUrl);
        if (!name) name = path.basename(new URL(sourceUrl).pathname) || 'widget.js';
      }
      if (!content) return send(res, 400, { error: '缺少模組內容或地址' });
      if (Buffer.byteLength(content) > MAX_SOURCE_BYTES) return send(res, 400, { error: '模組檔案過大（上限 8MB）' });
      const out = await installSource(group, { content, name, sourceUrl });
      return send(res, 200, { ok: true, ...out, group: group.slug || '' });
    } catch (e) {
      return send(res, e.status || 500, { error: e.message });
    }
  }

  // 從原始地址更新模組
  if (p === '/api/panel/sources/update' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const s = (group.sources || []).find((x) => x.file === body.file);
    if (!s) return send(res, 404, { error: '模組不存在' });
    if (!s.sourceUrl) return send(res, 400, { error: '這個模組不是用地址添加的，沒有來源可更新，請重新添加' });
    try {
      const content = await fetchSourceUrl(s.sourceUrl);
      const out = await installSource(group, { content, name: path.basename(s.file), sourceUrl: s.sourceUrl });
      return send(res, 200, { ok: true, ...out, group: group.slug || '' });
    } catch (e) {
      return send(res, e.status || 500, { error: e.message });
    }
  }

  if (p === '/api/panel/sources' && req.method === 'DELETE') {
    const group = pickGroup({});
    const file = url.searchParams.get('file') || '';
    const s = (group.sources || []).find((x) => x.file === file);
    if (s) {
      group.sources = (group.sources || []).filter((x) => x.file !== file);
      group.libraries = (group.libraries || []).filter((l) => l.widgetId !== s.widgetId);
      try { fs.unlinkSync(path.join(WIDGETS_DIR, file)); } catch {}
      store.save();
      reloadRuntime(group);
    }
    return send(res, 200, { ok: true });
  }

  // 更新庫設定
  if (p === '/api/panel/libraries' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const lib = (group.libraries || []).find((l) => l.key === body.key);
    if (!lib) return send(res, 404, { error: '媒體庫不存在' });
    if (body.name !== undefined) lib.name = String(body.name).trim() || lib.name;
    if (body.collection !== undefined) {
      if (!['movies', 'tvshows', 'mixed'].includes(body.collection)) return send(res, 400, { error: '庫類型不正確' });
      lib.collection = body.collection;
    }
    if (body.enabled !== undefined) lib.enabled = !!body.enabled;
    if (body.order !== undefined) lib.order = Number(body.order) || 0;
    if (body.params !== undefined) {
      let params = body.params;
      if (typeof params === 'string') {
        try { params = params.trim() ? JSON.parse(params) : {}; }
        catch { return send(res, 400, { error: '參數不是有效的 JSON' }); }
      }
      if (!params || typeof params !== 'object' || Array.isArray(params)) return send(res, 400, { error: '參數必須是 JSON 物件' });
      lib.params = params;
    }
    store.save();
    return send(res, 200, { ok: true });
  }

  // 複製媒體庫（同一模組選不同分類參數，一個分類一個庫）
  if (p === '/api/panel/libraries/duplicate' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const lib = (group.libraries || []).find((l) => l.key === body.key);
    if (!lib) return send(res, 404, { error: '媒體庫不存在' });
    let params = body.params;
    if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
      return send(res, 400, { error: '參數必須是 JSON 物件' });
    }
    let n = 2;
    let key = lib.widgetId + '/' + lib.moduleId + '#' + n;
    while ((group.libraries || []).some((l) => l.key === key)) key = lib.widgetId + '/' + lib.moduleId + '#' + (++n);
    const copy = {
      ...lib,
      key,
      name: String(body.name || '').trim() || (lib.name + ' 副本'),
      params: params !== undefined ? params : { ...(lib.params || {}) },
      order: (group.libraries || []).length,
    };
    group.libraries.push(copy);
    store.save();
    return send(res, 200, { ok: true, key, name: copy.name });
  }

  if (p === '/api/panel/libraries' && req.method === 'DELETE') {
    const group = pickGroup({ group: url.searchParams.get('group') || '' });
    const key = url.searchParams.get('key') || '';
    const before = (group.libraries || []).length;
    group.libraries = (group.libraries || []).filter((l) => l.key !== key);
    if (group.libraries.length === before) return send(res, 404, { error: '媒體庫不存在' });
    store.save();
    return send(res, 200, { ok: true });
  }

  function libParams(group, lib, extra) {
    const rt = runtimeFor(group);
    const w = rt.get(lib.widgetId);
    const mod = w && (w.meta.modules || []).find((m) => m.id === lib.moduleId);
    const params = { ...((lib.params && typeof lib.params === 'object') ? lib.params : {}), ...(extra || {}) };
    for (const pr of (mod && mod.params) || []) if (params[pr.name] === undefined && pr.value !== undefined) params[pr.name] = pr.value;
    for (const pr of (mod && mod.params) || []) {
      if (params[pr.name] === '__all__') {
        const opts = pr.enumOptions || pr.options || [];
        if (opts[0]) params[pr.name] = opts[0].value; else delete params[pr.name];
      }
    }
    return { rt, w, mod, params };
  }

  function previewItem(it) {
    if (!it || typeof it !== 'object') return { title: String(it || '') };
    return {
      title: it.title || it.name || '未命名',
      poster: it.detailPoster || it.posterPath || it.posterUrl || it.coverUrl || it.cover || '',
      rating: it.rating || null,
      releaseDate: it.releaseDate || it.year || '',
      mediaType: it.mediaType || '',
      description: String(it.description || it.overview || '').replace(/<[^>]+>/g, '').slice(0, 120),
    };
  }

  // 預覽
  if (p === '/api/panel/preview' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const lib = (group.libraries || []).find((l) => l.key === body.key);
    if (!lib) return send(res, 404, { error: '媒體庫不存在' });
    const { rt, w, mod, params } = libParams(group, lib, body.params || {});
    if (!w) return send(res, 400, { error: '模組未載入' });
    if (body.page) params.page = body.page;
    try {
      const out = await rt.invoke(lib.widgetId, (mod && mod.functionName) || 'loadList', params, { timeout: 60000 });
      const items = Array.isArray(out.result) ? out.result : [];
      return send(res, 200, { elapsedMs: out.elapsedMs, count: items.length, items: items.slice(0, 12).map(previewItem) });
    } catch (e) {
      return send(res, 500, { error: e.message });
    }
  }

  // 健康檢查：逐庫測列表，列表正常再試詳情與播放線路
  if (p === '/api/panel/health' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const libs = (group.libraries || []).filter((l) => l.enabled !== false);
    const results = await Promise.all(libs.map(async (lib) => {
      const { rt, w, mod, params } = libParams(group, lib, { page: 1 });
      const r = { key: lib.key, widgetId: lib.widgetId, name: lib.name, ok: false, count: 0, elapsedMs: 0, detail: null, streams: null, error: '' };
      if (!w) { r.error = '模組未載入'; return r; }
      try {
        const out = await rt.invoke(lib.widgetId, (mod && mod.functionName) || 'loadList', params, { timeout: 30000 });
        const items = Array.isArray(out.result) ? out.result : [];
        r.count = items.length;
        r.elapsedMs = out.elapsedMs;
        r.ok = items.length > 0;
        if (!items.length) r.error = '列表回傳 0 條';
        const first = items[0];
        const link = first && (first.link || first.id);
        if (link && w.get('loadDetail')) {
          try {
            const d = await rt.invoke(lib.widgetId, 'loadDetail', link, { timeout: 30000 });
            const eps = d.result && Array.isArray(d.result.episodeItems) ? d.result.episodeItems : [];
            r.detail = eps.length;
            const epLink = eps[0] && (eps[0].link || eps[0].id);
            if (epLink && w.get('loadResource')) {
              try {
                let s = await rt.invoke(lib.widgetId, 'loadResource', epLink, { timeout: 30000 }).catch(() => null);
                if (!s || !Array.isArray(s.result) || !s.result.length) {
                  s = await rt.invoke(lib.widgetId, 'loadResource', { link: epLink, id: epLink, episode: 1 }, { timeout: 30000 }).catch(() => null);
                }
                r.streams = s && Array.isArray(s.result) ? s.result.length : 0;
              } catch { r.streams = 0; }
            }
          } catch (e) { r.detail = -1; r.detailError = e.message; }
        }
      } catch (e) {
        r.error = e.message;
      }
      return r;
    }));
    return send(res, 200, { ok: true, group: group.slug || '', at: Date.now(), results });
  }

  // 帳號（按分組獨立，可一次建立到多個分組）
  if (p === '/api/panel/users' && req.method === 'POST') {
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || password.length < 4) return send(res, 400, { error: '使用者名稱必填，密碼至少 4 位' });
    let slugs = Array.isArray(body.groups) && body.groups.length ? body.groups.map(String) : [String(body.group || '')];
    slugs = [...new Set(slugs)];
    const targets = slugs.map((s) => groupBySlug(s)).filter(Boolean);
    if (!targets.length) return send(res, 400, { error: '請至少選一個分組' });
    const results = targets.map((g) => {
      const existed = (g.users || []).some((u) => u.username.toLowerCase() === username.toLowerCase());
      const u = store.addUser(username, password, g);
      return { group: g.slug || '', groupName: g.name || g.slug || '預設分組', id: u.id, updated: existed };
    });
    return send(res, 200, { ok: true, username, results });
  }
  if (p === '/api/panel/users/password' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const u = (group.users || []).find((x) => x.id === body.id);
    if (!u) return send(res, 404, { error: '帳號不存在' });
    const password = String(body.password || '');
    if (password.length < 4) return send(res, 400, { error: '密碼至少 4 位' });
    const { salt, hash } = store.hashPassword(password);
    u.salt = salt; u.hash = hash;
    store.save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/panel/users' && req.method === 'DELETE') {
    const group = pickGroup({});
    const id = url.searchParams.get('id');
    group.users = (group.users || []).filter((u) => u.id !== id);
    store.save();
    return send(res, 200, { ok: true });
  }

  // 備份匯出 / 匯入（包含模組檔案內容；帳號密碼以雜湊保存）
  if (p === '/api/panel/backup' && req.method === 'GET') {
    const files = {};
    for (const g of allGroups()) {
      for (const s of g.sources || []) {
        try { files[s.file] = fs.readFileSync(path.join(WIDGETS_DIR, s.file), 'utf8'); } catch {}
      }
    }
    return send(res, 200, {
      app: 'FWEmby', kind: 'panel-backup', version: VERSION, exportedAt: new Date().toISOString(),
      groups: JSON.parse(JSON.stringify(allGroups())), files,
    });
  }
  if (p === '/api/panel/backup' && req.method === 'POST') {
    const body = await readBody(req, 32 * 1024 * 1024);
    if (!body || body.kind !== 'panel-backup' || !Array.isArray(body.groups) || !body.groups.length) {
      return send(res, 400, { error: '不是有效的 FWEmby 備份檔' });
    }
    for (const g of body.groups) {
      if (!g || typeof g !== 'object' || !Array.isArray(g.sources) || !Array.isArray(g.libraries) || !Array.isArray(g.users)) {
        return send(res, 400, { error: '備份檔格式不正確' });
      }
      if (g.slug && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(g.slug)) return send(res, 400, { error: '備份檔含不合法的分組路徑' });
    }
    if (!body.groups.length) return send(res, 400, { error: '備份檔缺少分組' });
    const files = (body.files && typeof body.files === 'object') ? body.files : {};
    for (const [rel, content] of Object.entries(files)) {
      if (typeof content !== 'string' || rel.includes('..') || path.isAbsolute(rel)) continue;
      const abs = path.join(WIDGETS_DIR, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    cfg.groups = body.groups;
    store.save();
    for (const g of allGroups()) reloadRuntime(g);
    return send(res, 200, { ok: true, groups: allGroups().length });
  }

  // 線上更新
  if (p === '/api/panel/update/check' && req.method === 'POST') {
    try {
      const snap = await updater.checkForUpdate({ dataDir: store.DATA, currentVersion: VERSION });
      return send(res, 200, snap);
    } catch (e) { return send(res, 502, { error: e.message }); }
  }
  if (p === '/api/panel/update/status') {
    return send(res, 200, updater.publicSnapshot(store.DATA, VERSION));
  }
  if (p === '/api/panel/update/start' && req.method === 'POST') {
    try {
      updater.startUpdate({ dataDir: store.DATA, currentVersion: VERSION, port: cfg.port || PORT_OF(req), installDir: path.join(__dirname, '..') });
      return send(res, 200, { started: true });
    } catch (e) { return send(res, 400, { error: e.message }); }
  }

  // 面板語言（zh-TW / zh-CN，預設 zh-CN）
  if (p === '/api/panel/lang' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.lang !== 'zh-TW' && body.lang !== 'zh-CN') return send(res, 400, { error: '語言只能是 zh-TW 或 zh-CN' });
    cfg.panelLang = body.lang;
    store.save();
    return send(res, 200, { ok: true, lang: cfg.panelLang });
  }

  // 修改面板密碼
  if (p === '/api/panel/password' && req.method === 'POST') {
    const body = await readBody(req);
    if (!passwordEqual(body.old || '', cfg.panelPassword)) return send(res, 401, { error: '目前密碼錯誤' });
    if (String(body.new || '').length < 6) return send(res, 400, { error: '新密碼至少 6 位' });
    cfg.panelPassword = String(body.new);
    store.save();
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: '找不到這個操作' });
}

function handlerOf(lib) {
  return lib.moduleId;
}

// ---------- 前端 ----------
const HTML = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#08090d"><title>FWEmby · 管理面板</title>
<style>
:root{
  --bg:#08090d; --panel:#11131a; --panel2:#181b24; --elev:#1e222d;
  --hair:rgba(255,255,255,.07); --hair2:rgba(255,255,255,.12);
  --txt:#f3f5f9; --sub:#9aa0b0; --dim:#636a7c;
  --acc:#5b8cff; --acc-deep:#3f6fe0; --acc-soft:rgba(91,140,255,.13); --acc-soft2:rgba(91,140,255,.22);
  --ok:#34d399; --ok-soft:rgba(52,211,153,.13);
  --warn:#fbbf24; --warn-soft:rgba(251,191,36,.13);
  --err:#fb7185; --err-soft:rgba(251,113,133,.13);
  --violet:#a78bfa; --violet-soft:rgba(167,139,250,.16);
  --r-lg:18px; --r:14px; --r-sm:10px;
  --sh:0 1px 2px rgba(0,0,0,.35),0 10px 28px -14px rgba(0,0,0,.6);
  --sh-lg:0 2px 6px rgba(0,0,0,.4),0 24px 60px -18px rgba(0,0,0,.7);
}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html,body{min-height:100%;background:var(--bg);color:var(--txt);font-family:-apple-system,BlinkMacSystemFont,"PingFang TC","Microsoft JhengHei",sans-serif;font-size:14px;line-height:1.5}
body{min-height:100vh;min-height:100dvh;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;z-index:0;pointer-events:none;
  background:radial-gradient(1000px 360px at 50% -10%,var(--acc-soft),transparent 68%),radial-gradient(700px 320px at 105% 0%,rgba(167,139,250,.08),transparent 72%)}
body::after{content:"";position:fixed;inset:0;z-index:0;pointer-events:none;opacity:.32;
  background-image:linear-gradient(var(--hair) 1px,transparent 1px),linear-gradient(90deg,var(--hair) 1px,transparent 1px);
  background-size:42px 42px;mask-image:linear-gradient(180deg,rgba(0,0,0,.65),transparent 68%)}
button,input,select,textarea{font:inherit}button{cursor:pointer;color:inherit}svg{display:block}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;color:var(--sub);overflow-wrap:anywhere}
.app{position:relative;z-index:1;max-width:1120px;margin:0 auto;padding:0 18px 96px}
.boot{min-height:70vh;display:flex;align-items:center;justify-content:center;gap:10px;color:var(--dim);font-size:13px}
.spinner{width:15px;height:15px;border:2px solid var(--hair2);border-top-color:var(--acc);border-radius:50%;animation:spin .8s linear infinite;flex:none}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes fade{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes pop{from{opacity:0;transform:scale(.97) translateY(6px)}to{opacity:1;transform:none}}
.topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:10px;margin:0 -18px 20px;padding:12px 18px;
  background:rgba(8,9,13,.78);border-bottom:1px solid var(--hair);backdrop-filter:saturate(150%) blur(16px)}
.brand{display:flex;align-items:center;gap:9px;min-width:0}
.brand-mark{width:34px;height:34px;flex:none;border-radius:11px;display:grid;place-items:center;color:var(--acc);
  background:linear-gradient(145deg,var(--acc-soft2),var(--panel2));border:1px solid rgba(91,140,255,.24);box-shadow:0 8px 24px -16px var(--acc)}
.brand-mark svg{width:17px;height:17px;fill:currentColor;stroke:none}
.brand-copy{display:flex;flex-direction:column;min-width:0;line-height:1.1}
.brand-title{font-size:14px;font-weight:750;letter-spacing:.5px;white-space:nowrap}
.brand-sub{font-size:9px;font-weight:600;letter-spacing:1.7px;color:var(--dim);margin-top:3px;white-space:nowrap}
.spacer{flex:1;min-width:0}
.conn{display:inline-flex;align-items:center;gap:6px;padding:5px 9px;border:1px solid var(--hair);border-radius:999px;background:var(--panel2);color:var(--sub);font-size:11px;white-space:nowrap}
.conn i{width:6px;height:6px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft)}
.icon-btn{width:34px;height:34px;flex:none;display:grid;place-items:center;border:1px solid var(--hair);border-radius:10px;background:var(--panel2);color:var(--sub);transition:.15s}
.icon-btn:hover{border-color:var(--acc);color:var(--acc);background:var(--acc-soft)}
.icon-btn svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.content{animation:fade .28s cubic-bezier(.2,.7,.2,1)}
.page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;margin:0 2px 18px;padding-left:12px;border-left:3px solid var(--acc)}
.page-head h1{font-size:23px;font-weight:750;letter-spacing:-.35px;line-height:1.25}
.page-head p{color:var(--sub);font-size:12.5px;margin-top:4px}
.group-sel{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dim);white-space:nowrap;margin-top:4px}
.group-sel select{font-size:13px;color:var(--txt);background-color:var(--panel2);border:1px solid var(--hair2);border-radius:var(--r-sm);padding:8px 28px 8px 10px;max-width:180px}
select{appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='14' viewBox='0 0 10 14'%3E%3Cpath d='M2 4.5 5 1.5 8 4.5M2 9.5 5 12.5 8 9.5' fill='none' stroke='%239aa3b8' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 10px center}
.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:12px}
.ver-row{display:flex;align-items:center;gap:12px;margin-top:14px;flex-wrap:wrap}
.ver-big{font-size:24px;font-weight:800;line-height:1.1}
.ver-st{font-size:12px;color:var(--sub);margin-top:2px}
.ver-actions{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap}
.stat{position:relative;overflow:hidden;background:linear-gradient(145deg,rgba(255,255,255,.025),transparent 58%),var(--panel);border:1px solid var(--hair);border-radius:var(--r);padding:14px 15px;box-shadow:var(--sh)}
.stat::after{content:"";position:absolute;right:-18px;top:-24px;width:82px;height:82px;border-radius:50%;background:var(--acc-soft);filter:blur(2px);pointer-events:none}
.stat-label{font-size:11px;color:var(--dim);font-weight:600;letter-spacing:.3px}
.stat-value{position:relative;z-index:1;margin-top:5px;font-size:21px;line-height:1.15;font-weight:750;letter-spacing:-.4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stat-foot{margin-top:5px;color:var(--dim);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.card{background:linear-gradient(145deg,rgba(255,255,255,.018),transparent 52%),var(--panel);border:1px solid var(--hair);border-radius:var(--r-lg);padding:16px;margin-bottom:12px;box-shadow:var(--sh)}
.card:hover{border-color:var(--hair2)}
.card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
.card-title{display:flex;align-items:center;gap:10px;min-width:0}
.card-ico{width:34px;height:34px;flex:none;display:grid;place-items:center;border-radius:10px;background:var(--acc-soft);border:1px solid rgba(91,140,255,.2);color:var(--acc)}
.card-ico svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.card-title h2{font-size:14.5px;font-weight:680;letter-spacing:-.1px;line-height:1.3}
.card-sub{margin-top:3px;color:var(--dim);font-size:11.5px;line-height:1.4;overflow-wrap:anywhere}
.tag{display:inline-flex;align-items:center;gap:4px;flex:none;padding:3px 9px;border-radius:7px;background:var(--acc-soft);color:var(--acc);font-size:11px;font-weight:650;white-space:nowrap}
.tag.ok{background:var(--ok-soft);color:var(--ok)}
.tag.warn{background:var(--warn-soft);color:var(--warn)}
.tag.err{background:var(--err-soft);color:var(--err)}
.tag.dim{background:var(--panel2);color:var(--dim)}
.list{margin-top:14px;border-top:1px solid var(--hair)}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 3px;border-bottom:1px solid var(--hair);min-width:0}
.row:last-child{border-bottom:0;padding-bottom:2px}
.row-main{display:flex;align-items:center;gap:10px;min-width:0}
.avatar{width:34px;height:34px;flex:none;display:grid;place-items:center;border-radius:10px;background:var(--violet-soft);border:1px solid rgba(167,139,250,.18);color:var(--violet);font-size:13px;font-weight:750}
.row-copy{min-width:0}
.row-name{font-size:13px;font-weight:650;display:flex;align-items:center;gap:7px;flex-wrap:wrap;overflow-wrap:anywhere}
.row-meta{margin-top:2px;color:var(--dim);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.row-actions{display:flex;align-items:center;gap:7px;flex:none;flex-wrap:wrap;justify-content:flex-end}
.btn,.ghost,.danger{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:42px;padding:0 16px;border-radius:var(--r-sm);border:1px solid transparent;font-size:13px;font-weight:650;white-space:nowrap;transition:transform .12s,filter .15s,border-color .15s,background .15s}
.btn{background:linear-gradient(180deg,var(--acc),var(--acc-deep));color:#fff;box-shadow:0 10px 24px -14px var(--acc)}
.btn:hover{filter:brightness(1.08)}
.btn:active,.ghost:active,.danger:active{transform:scale(.98)}
.btn:disabled,.ghost:disabled,.danger:disabled{opacity:.45;cursor:not-allowed;filter:none;transform:none}
.ghost{background:var(--panel2);border-color:var(--hair2);color:var(--sub)}
.ghost:hover{border-color:var(--acc);color:var(--acc);background:var(--acc-soft)}
.ghost svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.danger{background:var(--err-soft);border-color:rgba(251,113,133,.16);color:var(--err)}
.danger:hover{background:rgba(251,113,133,.2)}
.sm{min-height:32px;padding:0 10px;font-size:11.5px;border-radius:8px}
.wide{width:100%;margin-top:16px}
.field{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1;margin-top:14px}
.field>span{font-size:11.5px;font-weight:650;color:var(--sub);letter-spacing:.2px}
input,select,textarea{width:100%;min-width:0;height:42px;padding:0 12px;border:1px solid var(--hair2);border-radius:var(--r-sm);background-color:var(--panel2);color:var(--txt);outline:none;transition:border .15s,box-shadow .15s}
select{padding-right:28px}
textarea{height:auto;min-height:88px;padding:10px 12px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;resize:vertical}
input::placeholder,textarea::placeholder{color:var(--dim)}
input:focus,select:focus,textarea:focus{border-color:var(--acc);box-shadow:0 0 0 3px var(--acc-soft)}
.form-msg{min-height:18px;margin-top:8px;color:var(--dim);font-size:12px;overflow-wrap:anywhere}
.form-msg:empty{display:none}
.row.inline{flex-direction:row;align-items:center}
.row.grow{cursor:pointer;border-radius:14px;padding:14px 12px;margin-top:10px;border-bottom:0;transition:background .15s,box-shadow .15s}
.row.grow.sel{background:var(--acc-soft);box-shadow:inset 0 0 0 1px rgba(96,140,255,.35)}
.row.grow.sel .ghost{border-color:rgba(96,140,255,.45);color:var(--acc)}
.form-actions{display:flex;gap:10px;margin-top:16px}
.form-actions>*{flex:1}
.form-msg.err{color:var(--err)}
.form-msg.ok{color:var(--ok)}
.hint{margin-top:10px;color:var(--dim);font-size:11.5px;line-height:1.6;overflow-wrap:anywhere}
.empty{padding:22px 10px;border:1px dashed var(--hair2);border-radius:12px;color:var(--dim);text-align:center;font-size:12.5px;margin-top:14px;background:rgba(255,255,255,.01)}
.seg{display:flex;gap:4px;background:var(--panel2);border:1px solid var(--hair);border-radius:11px;padding:4px;margin-top:14px}
.seg button{flex:1;border:0;background:transparent;color:var(--dim);font-size:13px;padding:7px 4px;border-radius:8px}
.seg button.on{background:var(--panel);color:var(--txt);font-weight:650;box-shadow:0 1px 4px rgba(0,0,0,.4)}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:2px}
.chip{font-size:13px;padding:8px 14px;border-radius:99px;border:1px solid var(--hair2);background:var(--panel2);color:var(--sub)}
.chip.on{background:var(--acc-soft2);border-color:rgba(91,140,255,.5);color:var(--acc);font-weight:650}
.switch{position:relative;width:44px;height:25px;flex:none;border-radius:99px;background:var(--panel2);border:1px solid var(--hair2);transition:.18s;padding:0}
.switch::after{content:"";position:absolute;left:3px;top:3px;width:17px;height:17px;border-radius:50%;background:var(--dim);transition:.18s}
.switch.on{background:var(--acc-soft2);border-color:rgba(91,140,255,.5)}
.switch.on::after{left:22px;background:var(--acc);box-shadow:0 0 0 3px var(--acc-soft)}
.bottomnav{position:fixed;left:0;right:0;bottom:0;z-index:40;display:flex;background:rgba(17,19,26,.92);border-top:1px solid var(--hair);backdrop-filter:saturate(150%) blur(16px);padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
.bottomnav button{flex:1;border:0;background:transparent;color:var(--dim);font-size:11px;padding:7px 2px;border-radius:9px}
.bottomnav button.on{color:var(--acc);font-weight:700}
@media(min-width:861px){
  .bottomnav{left:50%;right:auto;transform:translateX(-50%);bottom:18px;border:1px solid var(--hair2);border-radius:14px;padding:6px;box-shadow:var(--sh-lg);width:min(640px,calc(100vw - 32px))}
  .bottomnav button{font-size:13px;padding:9px 2px}
}
.login-wrap{min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:26px 16px;position:relative;z-index:1}
.login-card{width:min(100%,420px);position:relative;overflow:hidden;background:linear-gradient(145deg,rgba(255,255,255,.035),transparent 58%),var(--panel);border:1px solid var(--hair2);border-radius:24px;padding:28px;box-shadow:var(--sh-lg);animation:fade .3s cubic-bezier(.2,.7,.2,1)}
.login-card::before{content:"";position:absolute;right:-76px;top:-90px;width:210px;height:210px;border-radius:50%;background:var(--acc-soft);filter:blur(6px);pointer-events:none}
.login-brand{display:flex;align-items:center;gap:10px;position:relative;z-index:1}
.login-brand .brand-mark{width:40px;height:40px;border-radius:13px}
.login-brand .brand-mark svg{width:19px;height:19px}
.login-card h1{position:relative;z-index:1;font-size:24px;font-weight:760;letter-spacing:-.5px;margin-top:24px}
.login-desc{position:relative;z-index:1;margin-top:6px;color:var(--sub);font-size:12.5px;line-height:1.6}
.login-form{position:relative;z-index:1;margin-top:8px}
.login-btn{width:100%;margin-top:14px;min-height:44px}
.login-foot{position:relative;z-index:1;margin-top:22px;color:var(--dim);font-size:11px;text-align:center;letter-spacing:.3px}
.modal-mask{position:fixed;inset:0;z-index:100;display:grid;place-items:center;padding:20px;background:rgba(3,5,10,.74);backdrop-filter:blur(8px);animation:fade .18s ease}
.modal-mask[hidden]{display:none}
.modal-card{width:min(100%,440px);max-height:calc(100dvh - 40px);overflow:auto;background:linear-gradient(145deg,rgba(255,255,255,.03),transparent 58%),var(--panel2);border:1px solid var(--hair2);border-radius:20px;padding:20px;box-shadow:0 32px 90px rgba(0,0,0,.55);animation:pop .2s cubic-bezier(.2,.7,.2,1)}
.modal-card h3{font-size:16px;font-weight:720;letter-spacing:-.2px}
.modal-card p{margin-top:7px;color:var(--sub);font-size:12.5px;line-height:1.6;overflow-wrap:anywhere}
.modal-actions{display:flex;justify-content:flex-end;gap:9px;margin-top:18px}
.modal-actions .btn,.modal-actions .ghost,.modal-actions .danger{min-height:38px}
.preview-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:12px;margin-top:14px}
.preview-item{min-width:0}
.preview-item img{width:100%;aspect-ratio:2/3;object-fit:cover;border-radius:10px;border:1px solid var(--hair);background:var(--panel);display:block}
.preview-noposter{width:100%;aspect-ratio:2/3;border-radius:10px;border:1px dashed var(--hair2);display:grid;place-items:center;color:var(--dim);font-size:11px;background:var(--panel)}
.preview-title{margin-top:6px;font-size:12px;font-weight:650;line-height:1.35;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.preview-meta{margin-top:2px;color:var(--dim);font-size:10.5px}
.toast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%) translateY(10px);z-index:110;padding:10px 16px;border-radius:10px;background:var(--panel2);border:1px solid var(--hair2);color:var(--txt);font-size:12.5px;box-shadow:var(--sh-lg);opacity:0;pointer-events:none;transition:.2s;max-width:calc(100vw - 32px);text-align:center}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.toast.ok{border-color:rgba(52,211,153,.35)}
.toast.err{border-color:rgba(251,113,133,.35)}
.upd-bar{position:relative;height:10px;margin-top:12px;border-radius:99px;background:var(--panel2);border:1px solid var(--hair);overflow:hidden}
.upd-bar i{display:block;height:100%;width:0;border-radius:inherit;background:linear-gradient(90deg,var(--acc),var(--violet));transition:width .45s cubic-bezier(.2,.7,.2,1)}
.upd-status{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:9px;color:var(--sub);font-size:12px;line-height:1.5}
.upd-log{margin-top:10px;padding:10px 11px;max-height:150px;overflow:auto;border:1px solid var(--hair);border-radius:10px;background:#0b0d13;color:var(--sub);font:11.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
.upd-log[hidden]{display:none}
@media(max-width:860px){.stats{grid-template-columns:repeat(2,minmax(0,1fr))}.page-head h1{font-size:22px}}
@media(max-width:620px){
  .app{padding:0 12px 96px}.topbar{margin:0 -12px 16px;padding:10px 12px;gap:8px}
  .brand-title{font-size:13px}.brand-sub{font-size:8px;letter-spacing:1.4px}
  .conn{padding:5px 8px;font-size:10px}.icon-btn{width:32px;height:32px}
  .page-head{flex-direction:row;gap:10px;margin-bottom:14px}
  .page-head>div{min-width:0;flex:1}
  .group-sel{margin-top:2px;flex:none}
  .group-sel>span{display:none}
  .group-sel select{max-width:132px;padding:7px 26px 7px 8px;font-size:12.5px}
  .card{padding:14px;border-radius:16px}.card-sub{font-size:11px}
  .row{align-items:flex-start;flex-direction:column;gap:10px}
  .row-actions{width:100%}.row-actions button{flex:1}
  .row-actions .switch{flex:none}
  .login-card{padding:24px;border-radius:20px}
  .modal-card{padding:18px;border-radius:18px}.modal-actions .btn,.modal-actions .ghost,.modal-actions .danger{flex:1}
}
@media(max-width:380px){.brand-mark{width:30px;height:30px}.brand-sub{display:none}.stat{padding:12px}.stat-value{font-size:19px}.page-head h1{font-size:21px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head>
<body><div class="app" id="app"><div class="boot"><span class="spinner"></span>載入中…</div></div>
<script>
var app=document.getElementById('app');
var S=null;
var TABS=[
 {id:'home',label:'總覽',hint:'各分組地址、模組與版本狀態',gsel:false},
 {id:'groups',label:'分組',hint:'每個分組是獨立的 Emby 伺服器',gsel:false},
 {id:'modules',label:'模組',hint:'添加與管理 Forward 模組',gsel:true},
 {id:'libs',label:'媒體庫',hint:'模組在播放器裡顯示的庫',gsel:true},
 {id:'users',label:'帳號',hint:'播放器登入用的帳號',gsel:true},
 {id:'settings',label:'設定',hint:'面板密碼與備份',gsel:false}
];
var tab=localStorage.getItem('fw_tab')||'home';
if(!TABS.some(function(t){return t.id===tab}))tab='home';
var G=localStorage.getItem('fw_group')||'';
var picked=null;
var seg='url';
var health={}; // slug -> {at, results}
var healthBusy=false;
var LANG=localStorage.getItem('fw_lang')||'zh-CN';
var T2S_PHRASES=[['模組','模块'],['預設分組','默认分组'],['預設','默认'],['伺服器','服务器'],['硬碟','硬盘'],['使用者','用户'],['檔案','文件'],['貼上','粘贴'],['原始碼','源码'],['登入','登录'],['登出','退出'],['設定','设置'],['儲存','保存'],['匯出','导出'],['匯入','导入'],['目前','当前'],['載入','加载'],['選擇','选择'],['複製','复制'],['確認','确认'],['驗證','验证'],['連接','连接'],['帳號','账号'],['密碼','密码'],['媒體庫','媒体库'],['檢查','检查'],['刪除','删除'],['備份','备份'],['語言','语言']];
var T2S_FROM='併來個備傳儲內刪劇動務參啟嗎嘗執報壞將對帳庫後徑從態應換擇數斷於時條檔檢沒測湊滾為狀獨現異發確碼稱綴線總繼續給組號裡製覽記設試話該詳認誤請證變貼載輸這連進運過選還錯鎖鐘長閉開關際雜離電頁須預類顯風驗體點實寫會無與蓋響敗匯';
var T2S_TO='并来个备传储内删剧动务参启吗尝执报坏将对账库后径从态应换择数断于时条档检没测凑滚为状独现异发确码称缀线总继续给组号里制览记设试话该详认误请证变贴载输这连进运过选还错锁钟长闭开关际杂离电页须预类显风验体点实写会无与盖响败汇';
function tr(s){
  if(LANG!=='zh-CN'||!s)return s;
  var out=String(s);
  T2S_PHRASES.forEach(function(p){out=out.split(p[0]).join(p[1]);});
  return out.replace(/[\u4e00-\u9fff]/g,function(c){var i=T2S_FROM.indexOf(c);return i>=0?T2S_TO.charAt(i):c;});
}
function applyI18n(root){
  if(LANG!=='zh-CN'||!root)return;
  var walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{
    acceptNode:function(node){
      var p=node.parentElement;
      if(!p)return NodeFilter.FILTER_REJECT;
      if(p.closest('script,style,textarea,input,code,pre,[data-raw]'))return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  var nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
  nodes.forEach(function(n){var t=tr(n.nodeValue);if(t!==n.nodeValue)n.nodeValue=t;});
  root.querySelectorAll('[placeholder],[title],[aria-label]').forEach(function(el){
    if(el.closest('[data-raw]'))return;
    ['placeholder','title','aria-label'].forEach(function(a){
      var v=el.getAttribute(a);if(v)el.setAttribute(a,tr(v));
    });
  });
}
async function setLang(lang){
  try{
    await api('/api/panel/lang',{body:{lang:lang}});
    LANG=lang;localStorage.setItem('fw_lang',lang);
    if(S)S.lang=lang;
    render();
    toast(lang==='zh-CN'?'语言已切换为简体中文':'語言已切換為繁體中文','ok');
  }catch(ex){toast(ex.message,'err');}
}
var ICO={
 play:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
 sync:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.9-3M4 5v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3M20 19v-4h-4"/></svg>',
 server:'<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/></svg>',
 users:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
 plus:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
 list:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
 book:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
 lock:'<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
 box:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/></svg>',
 download:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M4 21h16"/></svg>',
 logout:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/><path d="M21 19V5a2 2 0 0 0-2-2h-6"/></svg>'
};
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function $(s){return document.querySelector(s);}
async function api(path,opt){
  opt=opt||{};
  var init={method:opt.method||(opt.body?'POST':'GET'),headers:{},credentials:'same-origin',cache:'no-store'};
  if(opt.body!==undefined){init.headers['content-type']='application/json';init.body=JSON.stringify(opt.body);}
  var r=await fetch(path,init);
  var j={};try{j=await r.json();}catch(e){}
  if(!r.ok)throw new Error(j.error||j.ErrorMessage||('HTTP '+r.status));
  return j;
}
function groups(){return (S&&S.groups)||[];}
function curGroup(){return groups().find(function(g){return g.slug===G})||groups()[0]||{slug:'',name:'預設分組',sources:[],libraries:[],users:[],widgets:[],path:'/',embyUrl:''};}
function toast(msg,type){
  var el=document.getElementById('toast');if(!el)return;
  el.textContent=tr(msg);el.className='toast show '+(type||'');
  clearTimeout(toast._t);toast._t=setTimeout(function(){el.className='toast '+(type||'');},2600);
}
var modalResolve=null;
function openModal(opts){
  return new Promise(function(resolve){
    modalResolve=resolve;
    var mask=$('#modalMask'),field=$('#modalField'),input=$('#modalInput'),err=$('#modalErr'),ok=$('#modalOk'),extra=$('#modalExtra');
    $('#modalTitle').textContent=opts.title||'';
    $('#modalDesc').textContent=opts.desc||'';
    $('#modalLabel').textContent=opts.label||'';
    err.textContent='';
    ok.textContent=opts.okText||'確認';
    ok.className=opts.danger?'danger':'btn';
    extra.innerHTML=opts.html||'';
    if(opts.input){field.style.display='flex';input.value=opts.value||'';input.placeholder=opts.placeholder||'';input.type=opts.inputType||'text';}
    else field.style.display='none';
    mask.hidden=false;
    applyI18n(mask);
    $('#modalCancel').onclick=function(){closeModal(null);};
    mask.onclick=function(e){if(e.target===mask)closeModal(null);};
    ok.onclick=function(){
      if(opts.input){
        var v=input.value.trim();
        if(!v&&!opts.allowEmpty){err.textContent=opts.emptyMsg||'內容不能為空';input.focus();return;}
        closeModal(v);
      }else closeModal(true);
    };
    if(opts.input)setTimeout(function(){input.focus();input.select();},30);
  });
}
function closeModal(v){
  var mask=$('#modalMask');if(mask)mask.hidden=true;
  var r=modalResolve;modalResolve=null;if(r)r(v);
}
function loginView(msg){
  app.innerHTML='<div class="login-wrap"><div class="login-card">'+
    '<div class="login-brand"><span class="brand-mark">'+ICO.play+'</span><span class="brand-copy"><span class="brand-title">FWEmby</span><span class="brand-sub">EMBY GATEWAY</span></span></div>'+
    '<h1>管理面板</h1><p class="login-desc">輸入面板管理密碼。它不是 Emby 播放帳號密碼。</p>'+
    '<form class="login-form" onsubmit="doLogin(event)"><label class="field"><span>面板管理密碼</span><input id="pw" type="password" autocomplete="current-password" placeholder="輸入管理密碼" required autofocus></label>'+
    '<button class="btn login-btn" id="loginBtn" type="submit">進入面板</button></form>'+
    '<p class="form-msg err" id="loginErr">'+esc(msg||'')+'</p><p class="login-foot">Forward 模組 · 多分組 · 多帳號</p></div></div>';
  applyI18n(app);
}
async function doLogin(e){
  e.preventDefault();
  var btn=$('#loginBtn');btn.disabled=true;btn.textContent=tr('驗證中…');
  try{await api('/api/panel/login',{body:{password:$('#pw').value}});await boot();}
  catch(ex){$('#loginErr').textContent=tr(ex.message);btn.disabled=false;btn.textContent=tr('進入面板');}
}
async function logout(){
  try{await api('/api/panel/logout',{method:'POST'});}catch(e){}
  S=null;loginView('');
}
async function boot(){
  try{S=await api('/api/panel/state');}
  catch(e){loginView(e.message==='unauthorized'?'':e.message);return;}
  if(S.lang){LANG=S.lang;localStorage.setItem('fw_lang',LANG);}
  if(!groups().some(function(g){return g.slug===G})){G=(groups()[0]||{slug:''}).slug||'';localStorage.setItem('fw_group',G);}
  if(!picked)picked=[G];
  picked=picked.filter(function(s){return groups().some(function(g){return g.slug===s})});
  if(!picked.length)picked=[G];
  render();
}
function setTab(id){tab=id;localStorage.setItem('fw_tab',tab);render();window.scrollTo(0,0);}
function switchGroup(slug){G=slug;localStorage.setItem('fw_group',G);picked=[G];render();}
function cardHead(ico,title,sub,right){
  return '<div class="card-head"><div class="card-title"><span class="card-ico">'+ico+'</span><div><h2>'+esc(title)+'</h2>'+
    (sub?'<p class="card-sub">'+sub+'</p>':'')+'</div></div>'+(right||'')+'</div>';
}
function avatar(name){return '<span class="avatar">'+esc(String(name||'?').slice(0,1).toUpperCase())+'</span>';}
function healthOf(slug,widgetId){
  var h=health[slug];if(!h)return null;
  var rs=h.results.filter(function(r){return r.widgetId===widgetId});
  if(!rs.length)return null;
  var ok=rs.every(function(r){return r.ok});
  var count=rs.reduce(function(a,r){return a+(r.count||0)},0);
  var streams=rs.reduce(function(a,r){return a+(r.streams||0)},0);
  var err=(rs.find(function(r){return r.error})||{}).error||'';
  return {ok:ok,count:count,streams:streams,error:err,at:h.at};
}
function healthTag(slug,widgetId){
  var h=healthOf(slug,widgetId);
  if(!h)return '<span class="tag dim">尚未檢查</span>';
  return h.ok?'<span class="tag ok">正常</span>':'<span class="tag err">異常</span>';
}
function render(){
  var cur=TABS.find(function(t){return t.id===tab})||TABS[0];
  var cg=curGroup();
  var gsel=cur.gsel?'<label class="group-sel"><span>目前分組</span><select onchange="switchGroup(this.value)">'+
    groups().map(function(g){return '<option value="'+esc(g.slug)+'"'+(g.slug===G?' selected':'')+'>'+esc(g.name)+'</option>';}).join('')+'</select></label>':'';
  var body='';
  if(tab==='home')body=viewHome();
  else if(tab==='groups')body=viewGroups();
  else if(tab==='modules')body=viewModules(cg);
  else if(tab==='libs')body=viewLibs(cg);
  else if(tab==='users')body=viewUsers(cg);
  else body=viewSettings();
  app.innerHTML=
   '<header class="topbar"><div class="brand"><span class="brand-mark">'+ICO.play+'</span><span class="brand-copy"><span class="brand-title">FWEmby</span><span class="brand-sub">EMBY GATEWAY</span></span></div>'+
   '<span class="spacer"></span><span class="conn"><i></i>運行中</span>'+
   '<button class="icon-btn" type="button" onclick="logout()" aria-label="登出面板" title="登出面板">'+ICO.logout+'</button></header>'+
   '<main class="content"><div class="page-head"><div><h1>'+esc(cur.label)+'</h1><p>'+esc(cur.hint)+'</p></div>'+gsel+'</div>'+body+'</main>'+
   '<nav class="bottomnav">'+TABS.map(function(t){return '<button type="button" class="'+(t.id===tab?'on':'')+'" onclick="setTab(\\''+t.id+'\\')">'+t.label+'</button>';}).join('')+'</nav>'+
   '<div class="modal-mask" id="modalMask" hidden><div class="modal-card" role="dialog" aria-modal="true"><h3 id="modalTitle"></h3><p id="modalDesc"></p>'+
   '<label class="field" id="modalField" style="display:none"><span id="modalLabel"></span><input id="modalInput"></label><div id="modalExtra"></div>'+
   '<p class="form-msg err" id="modalErr"></p><div class="modal-actions"><button class="ghost" id="modalCancel" type="button">取消</button><button class="btn" id="modalOk" type="button">確認</button></div></div></div>'+
   '<div class="toast" id="toast"></div>';
  if(tab==='home')renderUpdate(S.update);
  applyI18n(app);
}
function statCard(label,value,foot){
  return '<div class="stat"><div class="stat-label">'+esc(label)+'</div><div class="stat-value">'+esc(value)+'</div><div class="stat-foot">'+esc(foot||'')+'</div></div>';
}
function viewHome(){
  var gs=groups();
  var totalWidgets=gs.reduce(function(a,g){return a+(g.widgets||[]).length},0);
  var rows=gs.map(function(g){
    var isCur=g.slug===G;
    var warn=(g.users||[]).length?'':'<span class="tag warn">尚無帳號</span>';
    return '<div class="row grow'+(isCur?' sel':'')+'" onclick="if(event.target.closest(\\'[data-copy]\\'))return;switchGroup(\\''+esc(g.slug)+'\\')"><div class="row-main">'+avatar(g.name)+'<div class="row-copy">'+
      '<div class="row-name">'+esc(g.name)+(isCur?'<span class="tag ok">目前管理</span>':'')+warn+'</div>'+
      '<div class="row-meta"><code>'+esc(g.embyUrl)+'</code></div>'+
      '<div class="row-meta">'+(g.widgets||[]).length+' 個模組・'+(g.libraries||[]).length+' 個庫・'+(g.users||[]).length+' 個帳號</div></div></div>'+
      '<div class="row-actions">'+
      '<button class="ghost sm" type="button" data-copy="'+esc(g.embyUrl)+'">複製地址</button></div></div>';
  }).join('');
  return '<section class="stats">'+
    statCard('分組',gs.length+' 個',gs.map(function(g){return g.name}).join(' / '))+
    statCard('已載入模組',totalWidgets+' 個','全部模組')+
    '</section>'+
    '<section class="card">'+cardHead(ICO.server,'各分組連接地址','播放器填對應分組的地址，用該分組的帳號登入','<span class="tag">'+gs.length+' 個分組</span>')+
    '<div class="list">'+rows+'</div></section>'+
    '<section class="card"><div id="updateCardBody"></div></section>';
}
function viewGroups(){
  var rows=groups().map(function(g){
    var isCur=g.slug===G;
    return '<div class="row"><div class="row-main">'+avatar(g.name)+'<div class="row-copy">'+
      '<div class="row-name">'+esc(g.name)+(isCur?'<span class="tag ok">目前管理</span>':'')+'</div>'+
      '<div class="row-meta">路徑 '+esc(g.path)+' ・ '+(g.widgets||[]).length+' 個模組 ・ '+(g.users||[]).length+' 個帳號</div></div></div>'+
      '<div class="row-actions">'+
      '<button class="ghost sm" type="button" data-rename="'+esc(g.slug)+'">編輯</button>'+
      (g.slug&&groups().length>1?'<button class="danger sm" type="button" data-delgroup="'+esc(g.slug)+'">刪除</button>':'')+'</div></div>';
  }).join('');
  return '<section class="card">'+cardHead(ICO.server,'我的分組','每個分組是獨立的 Emby 伺服器，模組、庫、帳號互不共用','<span class="tag">'+groups().length+' 個</span>')+
    '<div class="list">'+rows+'</div></section>'+
    '<section class="card">'+cardHead(ICO.plus,'建立新分組','建立後切換過去添加模組和帳號','')+
    '<form onsubmit="addGroup(event)"><label class="field"><span>Emby 伺服器名稱</span><input id="gserver" placeholder="例如：FWEmby · 家人" autocomplete="off"><small class="hint">播放器裡看到的伺服器名字，不填自動用「FWEmby · 分組名稱」</small></label>'+
    '<label class="field"><span>分組名稱</span><input id="gname" placeholder="例如：家人" autocomplete="off"></label>'+
    '<label class="field"><span>路徑後綴</span><input id="gslug" placeholder="例如：family" autocomplete="off"></label>'+
    '<button class="btn wide" type="submit">建立分組</button></form><p class="form-msg err" id="gmsg"></p></section>';
}
function sourceOf(g,widgetId){
  return (g.sources||[]).find(function(s){return s.widgetId===widgetId})||null;
}
function viewModules(g){
  var h=health[g.slug];
  var allOk=h&&h.results.length&&h.results.every(function(r){return r.ok});
  var headTag=h?(allOk?'<span class="tag ok">全部正常</span>':'<span class="tag warn">有異常</span>'):'<span class="tag dim">尚未檢查</span>';
  var rows=(g.widgets||[]).map(function(w){
    var s=sourceOf(g,w.id);
    var hh=healthOf(g.slug,w.id);
    var meta=hh?(hh.ok?('列表 '+hh.count+' 條'+(hh.streams?'・'+hh.streams+' 條播放線路':'')):esc(hh.error||'檢查失敗'))
      :((w.modules||[]).map(function(m){return esc(m.title)}).join('、')||'無列表模組');
    return '<div class="row"><div class="row-copy"><div class="row-name">'+esc(w.title)+
      (w.version?'<span class="tag dim">v'+esc(w.version)+'</span>':'')+healthTag(g.slug,w.id)+'</div>'+
      '<div class="row-meta">'+meta+'</div>'+
      (s&&s.sourceUrl?'<div class="row-meta"><code>'+esc(s.sourceUrl)+'</code></div>':'')+'</div>'+
      '<div class="row-actions"><button class="ghost sm" type="button" data-health="1" '+(healthBusy?'disabled':'')+'>'+(healthBusy?'檢查中…':'檢查')+'</button>'+
      '<button class="ghost sm" type="button" data-updsource="'+esc(s?s.file:'')+'" '+(s&&s.sourceUrl?'':'disabled title="不是用地址添加的模組"')+'>更新</button>'+
      '<button class="danger sm" type="button" data-delsource="'+esc(s?s.file:'')+'">刪除</button></div></div>';
  }).join('');
  return '<section class="card">'+cardHead(ICO.plus,'添加模組','添加到目前分組「'+esc(g.name)+'」，添加後自動登記成媒體庫','')+
    '<div class="seg">'+[['url','貼上地址'],['file','選擇檔案'],['paste','貼上原始碼']].map(function(x){
      return '<button type="button" class="'+(seg===x[0]?'on':'')+'" data-seg="'+x[0]+'">'+x[1]+'</button>';}).join('')+'</div>'+
    (seg==='url'?'<label class="field"><span>模組 JS 地址</span><input id="srcUrl" placeholder="https://..." autocomplete="off"></label>':'')+
    (seg==='file'?'<label class="field"><span>模組檔案</span><input id="srcFile" type="file" accept=".js" style="padding-top:9px"></label>':'')+
    (seg==='paste'?'<label class="field"><span>檔案名稱（可選）</span><input id="srcName" placeholder="例如：my-widget" autocomplete="off"></label>'+
      '<label class="field"><span>模組原始碼</span><textarea id="srcPaste" placeholder="WidgetMetadata = {...}"></textarea></label>':'')+
    '<button class="btn wide" type="button" id="addSrcBtn" onclick="addSource()">添加模組</button>'+
    '<p class="form-msg" id="srcMsg"></p></section>'+
    '<section class="card">'+cardHead(ICO.list,'已載入模組','目前分組「'+esc(g.name)+'」'+(h?'・上次檢查 '+new Date(h.at).toLocaleTimeString('zh-Hant'):''),
      '<span style="display:flex;gap:7px;align-items:center">'+headTag+'<button class="ghost sm" type="button" data-health="1" '+(healthBusy?'disabled':'')+'>'+(healthBusy?'檢查中…':'全部檢查')+'</button></span>')+
    (rows?'<div class="list">'+rows+'</div>':'<div class="empty">目前分組還沒有模組，先在上面添加</div>')+'</section>';
}
function viewLibs(g){
  var typeName={movies:'電影',tvshows:'劇集',mixed:'混合'};
  var rows=(g.libraries||[]).map(function(l){
    var on=l.enabled!==false;
    return '<div class="row"><div class="row-copy"><div class="row-name">'+esc(l.name)+(on?'':'<span class="tag dim">已停用</span>')+'</div>'+
      '<div class="row-meta">類型：'+esc(typeName[l.collection]||l.collection||'混合')+'・模組 '+esc(l.moduleId)+'</div></div>'+
      '<div class="row-actions"><button class="ghost sm" type="button" data-preview="'+esc(l.key)+'">預覽</button>'+
      '<button class="ghost sm" type="button" data-libset="'+esc(l.key)+'">設定</button>'+
      '<button class="ghost sm" type="button" data-libdup="'+esc(l.key)+'">複製</button>'+
      '<button class="danger sm" type="button" data-libdel="'+esc(l.key)+'">刪除</button>'+
      '<button class="switch'+(on?' on':'')+'" type="button" aria-label="啟用媒體庫" data-libtoggle="'+esc(l.key)+'"></button></div></div>';
  }).join('');
  return '<section class="card">'+cardHead(ICO.book,'媒體庫','每個模組的列表會變成播放器裡的一個庫，點預覽可看實際抓到的內容','<span class="tag">'+(g.libraries||[]).length+' 個</span>')+
    (rows?'<div class="list">'+rows+'</div>':'<div class="empty">目前分組還沒有媒體庫，先到「模組」頁添加模組</div>')+'</section>';
}
function viewUsers(g){
  var rows=(g.users||[]).map(function(u){
    var where=(u.existsIn||[]).length>1?('同時存在於：'+u.existsIn.join('、')):('只存在於：'+g.name);
    return '<div class="row"><div class="row-main">'+avatar(u.username)+'<div class="row-copy">'+
      '<div class="row-name">'+esc(u.username)+'</div><div class="row-meta">'+esc(where)+'</div></div></div>'+
      '<div class="row-actions"><button class="ghost sm" type="button" data-userpw="'+esc(u.id)+'" data-username="'+esc(u.username)+'">改密碼</button>'+
      '<button class="danger sm" type="button" data-deluser="'+esc(u.id)+'" data-username="'+esc(u.username)+'">刪除</button></div></div>';
  }).join('');
  var chips=groups().map(function(x){
    return '<button type="button" class="chip'+(picked.indexOf(x.slug)>=0?' on':'')+'" data-pick="'+esc(x.slug)+'">'+esc(x.name)+'</button>';
  }).join('');
  var n=picked.length;
  var pickedNames=groups().filter(function(x){return picked.indexOf(x.slug)>=0}).map(function(x){return x.name});
  return '<section class="card">'+cardHead(ICO.users,'播放帳號','目前分組「'+esc(g.name)+'」的帳號','<span class="tag">'+(g.users||[]).length+' 個</span>')+
    (rows?'<div class="list">'+rows+'</div>':'<div class="empty">目前分組還沒有帳號，在下面建立一個</div>')+'</section>'+
    '<section class="card">'+cardHead(ICO.plus,'建立帳號','可一次建立到多個分組','')+
    '<form onsubmit="addUser(event)"><label class="field"><span>使用者名稱</span><input id="nu" placeholder="播放器登入用的名稱" autocomplete="username"></label>'+
    '<label class="field"><span>密碼</span><input id="np" type="password" placeholder="至少 4 位" autocomplete="new-password"></label>'+
    '<label class="field"><span>建立到哪些分組（可多選）</span></label><div class="chips">'+chips+'</div>'+
    '<p class="hint">'+(n?('將用同一個名稱和密碼，建立到 '+n+' 個分組：'+esc(pickedNames.join('、'))+'。若某分組已有同名帳號，會更新它的密碼。'):'請至少選一個分組')+'</p>'+
    '<button class="btn wide" type="submit" id="addUserBtn" '+(n?'':'disabled')+'>'+(n>1?('建立到 '+n+' 個分組'):'建立帳號')+'</button></form>'+
    '<p class="form-msg err" id="uerr"></p></section>';
}
function viewSettings(){
  return '<section class="card">'+cardHead(ICO.list,'語言','面板顯示語言，選擇會存到伺服器','')+
    '<div class="seg" data-raw>'+
    '<button type="button" class="'+(LANG==='zh-CN'?'on':'')+'" onclick="setLang(\\'zh-CN\\')">简体中文</button>'+
    '<button type="button" class="'+(LANG==='zh-TW'?'on':'')+'" onclick="setLang(\\'zh-TW\\')">繁體中文</button>'+
    '</div></section>'+
    '<section class="card">'+cardHead(ICO.box,'備份','分組、模組檔案、庫與帳號設定（帳號密碼以雜湊保存）','')+
    '<div class="list" style="margin-top:14px">'+
    '<div class="row inline"><div class="row-copy"><div class="row-name">匯出設定</div><div class="row-meta">下載一份備份檔，請妥善保管</div></div>'+
    '<button class="ghost sm" type="button" onclick="exportBackup()">匯出</button></div>'+
    '<div class="row inline"><div class="row-copy"><div class="row-name">匯入設定</div><div class="row-meta">從備份檔還原，會覆蓋目前所有分組設定</div></div>'+
    '<button class="ghost sm" type="button" onclick="document.getElementById(\\'backupFile\\').click()">選擇檔案</button>'+
    '<input id="backupFile" type="file" accept=".json,application/json" style="display:none" onchange="importBackup(this)"></div>'+
    '</div><p class="form-msg" id="backupMsg"></p></section>'+
    '<section class="card">'+cardHead(ICO.lock,'面板密碼','登入這個管理面板用的密碼',
      '<button class="ghost sm" type="button" id="pwToggle" onclick="togglePwForm(true)">修改密碼</button>')+
    '<form id="pwForm" style="display:none" onsubmit="changePw(event)">'+
    '<label class="field"><span>目前密碼</span><input id="op" type="password" autocomplete="current-password"></label>'+
    '<label class="field"><span>新密碼</span><input id="nwp" type="password" placeholder="至少 6 位" autocomplete="new-password"></label>'+
    '<div class="form-actions"><button class="btn" type="submit">修改密碼</button>'+
    '<button class="ghost" type="button" onclick="togglePwForm(false)">取消</button></div>'+
    '<p class="form-msg" id="pwMsg"></p></form></section>'+
    '<section class="card"><div class="list" style="margin-top:0;border-top:0">'+
    '<div class="row inline"><div class="row-copy"><div class="row-name">登出面板</div><div class="row-meta">登出後需要重新輸入面板密碼</div></div>'+
    '<button class="danger sm" type="button" onclick="logout()">登出</button></div></div></section>';
}
function togglePwForm(open){
  var form=document.getElementById('pwForm'),btn=document.getElementById('pwToggle');
  if(form)form.style.display=open?'':'none';
  if(btn)btn.style.display=open?'none':'';
  if(!open){
    var op=document.getElementById('op'),nwp=document.getElementById('nwp'),msg=document.getElementById('pwMsg');
    if(op)op.value='';if(nwp)nwp.value='';if(msg)msg.textContent='';
  }else{
    var first=document.getElementById('op');if(first)first.focus();
  }
}
async function refresh(){S=await api('/api/panel/state');if(S.lang)LANG=S.lang;render();}
async function copyText(text,btn){
  var done=function(){if(btn){var o=btn.textContent;btn.textContent='已複製';setTimeout(function(){btn.textContent=o;},1400);}toast('已複製地址','ok');};
  try{await navigator.clipboard.writeText(text);done();}
  catch(e){
    var ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';
    document.body.appendChild(ta);ta.select();
    try{document.execCommand('copy');done();}catch(e2){toast('複製失敗，請長按地址手動複製','err');}
    ta.remove();
  }
}
async function addGroup(e){
  e.preventDefault();
  try{
    var r=await api('/api/panel/groups',{body:{name:$('#gname').value,slug:$('#gslug').value,serverName:$('#gserver').value}});
    G=r.group.slug;localStorage.setItem('fw_group',G);picked=[G];
    await refresh();setTab('modules');
    toast('已建立分組「'+r.group.name+'」，先為它添加模組','ok');
  }catch(ex){$('#gmsg').textContent=ex.message;}
}
async function renameGroup(slug){
  var g=groups().find(function(x){return x.slug===slug});if(!g)return;
  var isDef=!g.slug;
  var html='<label class="field"><span>Emby 伺服器名稱</span><input id="egServer" value="'+esc(g.serverName||'')+'" autocomplete="off">'+
    '<small class="hint">播放器裡看到的伺服器名字</small></label>'+
    '<label class="field"><span>分組名稱</span><input id="egName" value="'+esc(g.name)+'" autocomplete="off">'+
    '<small class="hint">只在這個管理面板裡顯示</small></label>'+
    '<label class="field"><span>路徑後綴</span><input id="egSlug" value="'+esc(isDef?'emby':g.slug)+'" autocomplete="off"'+(isDef?' disabled':'')+'>'+
    '<small class="hint">'+(isDef?'預設分組路徑固定 /emby，不能改':'改路徑後播放器地址會變成新路徑，舊地址失效，要在播放器重新填。模組檔案會自動搬過去。')+'</small></label>';
  var ok=await openModal({title:'編輯分組',html:html,okText:'儲存'});
  if(!ok)return;
  var body={slug:slug,serverName:$('#egServer').value,name:$('#egName').value};
  if(!isDef)body.newSlug=$('#egSlug').value;
  try{
    var r=await api('/api/panel/groups/update',{body:body});
    if(G===slug&&r.slug!==undefined&&r.slug!==G){G=r.slug;localStorage.setItem('fw_group',G);picked=[G];}
    await refresh();toast('已儲存','ok');
  }catch(ex){toast(ex.message,'err');}
}
async function delGroup(slug){
  var g=groups().find(function(x){return x.slug===slug});if(!g)return;
  var ok=await openModal({title:'刪除分組',desc:'刪除「'+g.name+'」後，該分組的模組、媒體庫與帳號設定都會被移除，播放器將無法再連這個地址。',okText:'刪除',danger:true});
  if(!ok)return;
  try{
    await api('/api/panel/groups?slug='+encodeURIComponent(slug),{method:'DELETE'});
    await refresh();
    if(!groups().some(function(x){return x.slug===G})){
      G=(groups()[0]||{slug:''}).slug||'';
      localStorage.setItem('fw_group',G);picked=[G];render();
    }
    toast('已刪除分組','ok');
  }catch(ex){toast(ex.message,'err');}
}
async function addSource(){
  var btn=$('#addSrcBtn'),msg=$('#srcMsg');
  var body={group:G};
  try{
    if(seg==='url'){
      var u=$('#srcUrl').value.trim();if(!u){msg.className='form-msg err';msg.textContent='請貼上模組地址';return;}
      body.url=u;
    }else if(seg==='file'){
      var f=$('#srcFile').files[0];if(!f){msg.className='form-msg err';msg.textContent='請選擇 .js 檔案';return;}
      body.name=f.name;body.content=await f.text();
    }else{
      var c=$('#srcPaste').value.trim();if(!c){msg.className='form-msg err';msg.textContent='請貼上模組原始碼';return;}
      body.name=$('#srcName').value.trim()||'pasted';body.content=c;
    }
    btn.disabled=true;btn.textContent='添加中…';msg.className='form-msg';msg.textContent='';
    var r=await api('/api/panel/sources',{body:body});
    await refresh();toast('已添加模組「'+r.title+'」','ok');
  }catch(ex){
    msg.className='form-msg err';msg.textContent=ex.message;
    btn.disabled=false;btn.textContent='添加模組';
  }
}
async function updateSource(file){
  if(!file)return;
  toast('正在更新模組…');
  try{
    var r=await api('/api/panel/sources/update',{body:{group:G,file:file}});
    await refresh();toast('模組「'+r.title+'」已更新到 v'+(r.version||''),'ok');
  }catch(ex){toast(ex.message,'err');}
}
async function delSource(file){
  if(!file)return;
  var ok=await openModal({title:'刪除模組',desc:'從目前分組刪除這個模組，它登記的媒體庫也會一併移除。',okText:'刪除',danger:true});
  if(!ok)return;
  try{
    await api('/api/panel/sources?group='+encodeURIComponent(G)+'&file='+encodeURIComponent(file),{method:'DELETE'});
    await refresh();toast('已刪除模組','ok');
  }catch(ex){toast(ex.message,'err');}
}
async function runHealth(){
  if(healthBusy)return;
  healthBusy=true;render();
  try{
    var r=await api('/api/panel/health',{body:{group:G}});
    health[G]={at:r.at,results:r.results};
    healthBusy=false;render();
    var bad=r.results.filter(function(x){return !x.ok}).length;
    toast(bad?('檢查完成，'+bad+' 個庫異常'):('檢查完成，全部正常'),bad?'err':'ok');
  }catch(ex){healthBusy=false;render();toast(ex.message,'err');}
}
async function previewLib(key){
  var g=curGroup();
  var lib=(g.libraries||[]).find(function(l){return l.key===key});
  toast('正在抓取預覽…');
  try{
    var r=await api('/api/panel/preview',{body:{group:G,key:key,page:1}});
    var grid=r.items.map(function(it){
      var img=it.poster?'<img src="'+esc(it.poster)+'" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.outerHTML=\\'<div class=&quot;preview-noposter&quot;>無海報</div>\\'">':'<div class="preview-noposter">無海報</div>';
      var meta=[it.releaseDate,it.rating?('★ '+it.rating):'',it.mediaType].filter(Boolean).join('・');
      return '<div class="preview-item">'+img+'<div class="preview-title">'+esc(it.title)+'</div><div class="preview-meta">'+esc(meta)+'</div></div>';
    }).join('');
    await openModal({title:(lib?lib.name:'預覽'),desc:'耗時 '+r.elapsedMs+'ms，共 '+r.count+' 條，下面是前 '+r.items.length+' 條。',
      html:grid?'<div class="preview-grid">'+grid+'</div>':'<div class="empty">沒有抓到內容</div>',okText:'關閉'});
  }catch(ex){toast('預覽失敗：'+ex.message,'err');}
}
function libParamDefs(lib){
  var g=curGroup();
  var w=(g.widgets||[]).find(function(x){return x.id===lib.widgetId});
  var mod=w&&(w.modules||[]).find(function(m){return m.id===lib.moduleId});
  return ((mod&&mod.params)||[]).filter(function(p){
    return p&&p.name&&p.type!=='constant'&&p.type!=='page';
  });
}
function paramFieldsHtml(lib,values){
  return libParamDefs(lib).map(function(p){
    var cur=values[p.name]!==undefined?values[p.name]:(p.value!==undefined?p.value:(p.default!==undefined?p.default:''));
    if(p.type==='enumeration'&&(p.enumOptions||[]).length){
      var g=curGroup();
      var w=(g.widgets||[]).find(function(x){return x.id===lib.widgetId});
      var mod=w&&(w.modules||[]).find(function(m){return m.id===lib.moduleId});
      var allName=((w&&w.title)||'')+' · '+((mod&&mod.title)||p.title||p.name);
      var opts='<option value="__all__"'+(String(cur)==='__all__'?' selected':'')+'>全部</option>'+
        p.enumOptions.map(function(o){
          return '<option value="'+esc(o.value)+'"'+(String(o.value)===String(cur)?' selected':'')+'>'+esc(o.title)+'</option>';
        }).join('');
      return '<label class="field"><span>'+esc(p.title||p.name)+'</span><select data-param="'+esc(p.name)+'" data-allname="'+esc(allName)+'" data-prefix="'+esc((w&&w.title)||'')+'">'+opts+'</select></label>';
    }
    return '<label class="field"><span>'+esc(p.title||p.name)+'</span><input data-param="'+esc(p.name)+'" value="'+esc(cur)+'" autocomplete="off"></label>';
  }).join('');
}
function readParamFields(lib){
  var out={};
  var known={};
  libParamDefs(lib).forEach(function(p){known[p.name]=1;});
  Object.keys(lib.params||{}).forEach(function(k){if(!known[k])out[k]=lib.params[k];});
  document.querySelectorAll('#modalExtra [data-param]').forEach(function(el){
    if(el.value!=='')out[el.dataset.param]=el.value;
  });
  return out;
}
async function libSettings(key){
  var g=curGroup();
  var lib=(g.libraries||[]).find(function(l){return l.key===key});if(!lib)return;
  var html='<label class="field"><span>庫名稱</span><input id="libName" value="'+esc(lib.name)+'"></label>'+
    '<label class="field"><span>類型</span><select id="libCollection">'+
    [['mixed','混合'],['movies','電影'],['tvshows','劇集']].map(function(x){
      return '<option value="'+x[0]+'"'+(lib.collection===x[0]?' selected':'')+'>'+x[1]+'</option>';}).join('')+'</select></label>'+
    paramFieldsHtml(lib,lib.params||{});
  var ok=await openModal({title:'媒體庫設定',desc:'分類等參數會傳給模組的列表函數，改完即時生效。',html:html,okText:'儲存'});
  if(!ok)return;
  try{
    await api('/api/panel/libraries',{body:{group:G,key:key,name:$('#libName').value,collection:$('#libCollection').value,params:readParamFields(lib)}});
    await refresh();toast('已儲存','ok');
  }catch(ex){toast(ex.message,'err');}
}
async function duplicateLib(key){
  var g=curGroup();
  var lib=(g.libraries||[]).find(function(l){return l.key===key});if(!lib)return;
  var html='<label class="field"><span>新庫名稱</span><input id="libName" value="'+esc(lib.name+' 副本')+'"></label>'+
    paramFieldsHtml(lib,lib.params||{});
  var ok=await openModal({title:'複製媒體庫',desc:'同一個模組選不同分類，一個分類一個庫。',html:html,okText:'建立'});
  if(!ok)return;
  try{
    var r=await api('/api/panel/libraries/duplicate',{body:{group:G,key:key,name:$('#libName').value,params:readParamFields(lib)}});
    await refresh();toast('已建立「'+r.name+'」','ok');
  }catch(ex){toast(ex.message,'err');}
}
async function delLib(key){
  var g=curGroup();
  var lib=(g.libraries||[]).find(function(l){return l.key===key});if(!lib)return;
  var ok=await openModal({title:'刪除媒體庫',desc:'刪除「'+lib.name+'」後，播放器裡這個庫會消失。模組本身不受影響，重新添加模組會再登記。',okText:'刪除',danger:true});
  if(!ok)return;
  try{
    await api('/api/panel/libraries?group='+encodeURIComponent(G)+'&key='+encodeURIComponent(key),{method:'DELETE'});
    await refresh();toast('已刪除媒體庫','ok');
  }catch(ex){toast(ex.message,'err');}
}
async function toggleLib(key,btn){
  var g=curGroup();
  var lib=(g.libraries||[]).find(function(l){return l.key===key});if(!lib)return;
  var next=lib.enabled===false;
  btn.classList.toggle('on',next);
  try{
    await api('/api/panel/libraries',{body:{group:G,key:key,enabled:next}});
    lib.enabled=next;render();
    toast(next?'已啟用媒體庫':'已停用媒體庫','ok');
  }catch(ex){btn.classList.toggle('on',!next);toast(ex.message,'err');}
}
async function addUser(e){
  e.preventDefault();
  var btn=$('#addUserBtn'),err=$('#uerr');err.textContent='';
  btn.disabled=true;btn.textContent='建立中…';
  try{
    var r=await api('/api/panel/users',{body:{username:$('#nu').value,password:$('#np').value,groups:picked}});
    await refresh();
    var desc=r.results.map(function(x){return x.groupName+(x.updated?'（已更新密碼）':'（已建立）')}).join('、');
    toast('帳號「'+r.username+'」：'+desc,'ok');
  }catch(ex){
    err.textContent=ex.message;btn.disabled=false;render();
  }
}
async function userPassword(id,username){
  var v=await openModal({title:'修改帳號密碼',desc:'修改目前分組裡「'+username+'」的密碼，其他分組的同名帳號不受影響。',input:true,inputType:'password',label:'新密碼',placeholder:'至少 4 位',okText:'儲存'});
  if(v===null)return;
  try{await api('/api/panel/users/password',{body:{group:G,id:id,password:v}});toast('密碼已修改','ok');}
  catch(ex){toast(ex.message,'err');}
}
async function delUser(id,username){
  var ok=await openModal({title:'刪除帳號',desc:'刪除目前分組裡的「'+username+'」後，它將無法再登入這個分組。其他分組的同名帳號不受影響。',okText:'刪除',danger:true});
  if(!ok)return;
  try{
    await api('/api/panel/users?group='+encodeURIComponent(G)+'&id='+encodeURIComponent(id),{method:'DELETE'});
    await refresh();toast('已刪除帳號','ok');
  }catch(ex){toast(ex.message,'err');}
}
async function changePw(e){
  e.preventDefault();
  var msg=$('#pwMsg');
  try{
    await api('/api/panel/password',{body:{old:$('#op').value,new:$('#nwp').value}});
    togglePwForm(false);
    toast('面板密碼已修改','ok');
  }catch(ex){msg.className='form-msg err';msg.textContent=tr(ex.message);}
}
async function exportBackup(){
  try{
    var data=await api('/api/panel/backup');
    var blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});
    var a=document.createElement('a');
    a.href=URL.createObjectURL(blob);
    a.download='fwemby-backup-'+new Date().toISOString().slice(0,10)+'.json';
    a.click();URL.revokeObjectURL(a.href);
    toast('備份已下載，請妥善保管','ok');
  }catch(ex){toast(ex.message,'err');}
}
async function importBackup(input){
  var f=input.files[0];if(!f)return;
  var msg=$('#backupMsg');
  try{
    var data=JSON.parse(await f.text());
    var ok=await openModal({title:'匯入備份',desc:'將用備份檔覆蓋目前所有分組、模組與帳號設定，確定要繼續嗎？',okText:'匯入',danger:true});
    if(!ok){input.value='';return;}
    var r=await api('/api/panel/backup',{body:data});
    G='';localStorage.setItem('fw_group','');picked=[''];health={};
    await refresh();setTab('home');
    toast('已匯入 '+r.groups+' 個分組','ok');
  }catch(ex){
    if(msg){msg.className='form-msg err';msg.textContent='匯入失敗：'+ex.message;}
    else toast('匯入失敗：'+ex.message,'err');
  }
  input.value='';
}
// ---------- 版本更新 ----------
var updTimer=null,updWasRunning=false,updReloaded=false;
function renderUpdate(u){
  var box=document.getElementById('updateCardBody');if(!box||!u)return;
  var head=cardHead(ICO.download,'版本與更新','FWEmby 目前版本',
    u.running?'<span class="tag warn">更新中</span>':(u.hasUpdate?'<span class="tag">可更新</span>':'<span class="tag ok">已是最新</span>'));
  var body='';
  if(u.running||u.status==='success'||u.status==='done'||u.status==='failed'){
    var pct=u.status==='success'||u.status==='done'?100:(Number(u.percent||0)||0);
    body='<div class="upd-bar"><i style="width:'+Math.max(2,pct)+'%"></i></div>'+
      '<div class="upd-status"><span>'+(u.running?'<span class="spinner" style="display:inline-block;vertical-align:-3px;margin-right:7px"></span>':'')+
      esc(u.message||u.phase||'')+'</span><b>'+pct+'%</b></div>'+
      (u.log&&u.log.length?'<div class="upd-log">'+esc(u.log.slice(-12).join('\\n'))+'</div>':'')+
      '<p class="hint">更新在後台執行：下載 → 驗證 → 備份 → 替換 → 重啟 → 健康檢查，失敗自動回滾。可以離開這個頁面。</p>';
  }
  var actions='<div class="ver-row"><div><div class="ver-big">v'+esc(u.current)+'</div>'+
    '<div class="ver-st">'+(u.remote&&u.hasUpdate?'發現新版 v'+esc(u.remote):'已是最新版本')+'</div></div>'+
    '<div class="ver-actions">'+
    '<button class="ghost" type="button" id="updCheck" onclick="checkUpdate()" '+(u.running?'disabled':'')+'>檢查更新</button>'+
    (u.hasUpdate&&!u.running?'<button class="btn" type="button" onclick="startUpdate()">立即更新到 v'+esc(u.remote)+'</button>':'')+'</div></div>'+
    '<p class="form-msg" id="updMsg"></p>';
  box.innerHTML=head+actions+body;
  applyI18n(box);
  if(u.running){
    updWasRunning=true;
    if(!updTimer)updTimer=setInterval(pollUpdate,1200);
  }else{
    if(updTimer){clearInterval(updTimer);updTimer=null;}
    if((u.status==='success'||u.status==='done')&&updWasRunning&&!updReloaded){
      updReloaded=true;setTimeout(function(){location.reload();},1800);
    }
  }
}
async function pollUpdate(){
  try{
    var u=await api('/api/panel/update/status');
    if(S)S.update=u;
    if(tab==='home')renderUpdate(u);
    else if(!u.running&&updTimer){clearInterval(updTimer);updTimer=null;}
  }catch(e){
    var box=document.getElementById('updateCardBody');
    if(box&&tab==='home')box.innerHTML=cardHead(ICO.download,'版本與更新','服務重啟中，正在等待新版本啟動…','<span class="tag warn">重啟中</span>');
    if(!updTimer)updTimer=setInterval(pollUpdate,1200);
  }
}
var updChecking=false;
async function checkUpdate(){
  if(updChecking)return;updChecking=true;
  var btn=document.getElementById('updCheck');
  if(btn){btn.disabled=true;btn.textContent='檢查中…';}
  try{
    var u=await api('/api/panel/update/check',{body:{}});
    if(S)S.update=u;
    render();
    toast(u.hasUpdate?('發現新版本 v'+u.remote):'已是最新版本','ok');
  }catch(ex){
    var msg=document.getElementById('updMsg');
    if(msg){msg.className='form-msg err';msg.textContent=ex.message;}
    if(btn){btn.disabled=false;btn.textContent='檢查更新';}
  }
  updChecking=false;
}
async function startUpdate(){
  var ok=await openModal({title:'立即更新',desc:'更新會重啟服務，正在播放的會話會斷開。失敗會自動回滾。',okText:'開始更新'});
  if(!ok)return;
  try{
    await api('/api/panel/update/start',{body:{}});
    updWasRunning=true;
    pollUpdate();
  }catch(ex){toast(ex.message,'err');}
}
// ---------- 事件委派 ----------
document.addEventListener('change',function(e){
  var sel=e.target.closest&&e.target.closest('#modalExtra select[data-param]');
  if(!sel)return;
  var nameInput=$('#libName');
  if(!nameInput)return;
  // 選分類自動改庫名為「模組名 · 分類名」；選全部改為「模組名 · 模組標題」
  nameInput.value=sel.value==='__all__'?(sel.dataset.allname||'全部')
    :((sel.dataset.prefix?sel.dataset.prefix+' · ':'')+sel.options[sel.selectedIndex].text);
});
document.addEventListener('click',function(e){
  var t=e.target.closest('[data-copy],[data-rename],[data-delgroup],[data-seg],[data-health],[data-updsource],[data-delsource],[data-preview],[data-libset],[data-libdup],[data-libdel],[data-libtoggle],[data-pick],[data-userpw],[data-deluser]');
  if(!t)return;
  if(t.dataset.copy!==undefined)copyText(t.dataset.copy,t);
  else if(t.dataset.rename!==undefined)renameGroup(t.dataset.rename);
  else if(t.dataset.delgroup!==undefined)delGroup(t.dataset.delgroup);
  else if(t.dataset.seg!==undefined){seg=t.dataset.seg;render();}
  else if(t.dataset.health!==undefined)runHealth();
  else if(t.dataset.updsource!==undefined)updateSource(t.dataset.updsource);
  else if(t.dataset.delsource!==undefined)delSource(t.dataset.delsource);
  else if(t.dataset.preview!==undefined)previewLib(t.dataset.preview);
  else if(t.dataset.libset!==undefined)libSettings(t.dataset.libset);
  else if(t.dataset.libdup!==undefined)duplicateLib(t.dataset.libdup);
  else if(t.dataset.libdel!==undefined)delLib(t.dataset.libdel);
  else if(t.dataset.libtoggle!==undefined)toggleLib(t.dataset.libtoggle,t);
  else if(t.dataset.pick!==undefined){
    var i=picked.indexOf(t.dataset.pick);
    if(i>=0)picked.splice(i,1);else picked.push(t.dataset.pick);
    render();
  }
  else if(t.dataset.userpw!==undefined)userPassword(t.dataset.userpw,t.dataset.username);
  else if(t.dataset.deluser!==undefined)delUser(t.dataset.deluser,t.dataset.username);
});
boot();
</script></body></html>`;

module.exports = { handle, panelAuthed };
