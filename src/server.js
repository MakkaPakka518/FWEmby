'use strict';
// FWEmby：把 Forward 的资源模块伪装成 Emby 服务
// node src/server.js [--port 6789]
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WidgetRuntime } = require('./runtime');
const store = require('./store');
const E = require('./emby');
const panel = require('./panel');

const argv = process.argv.slice(2);
function arg(n, d) { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; }
const PORT = Number(arg('port', process.env.FWEMBY_PORT || 6789));
const HOST = arg('host', process.env.FWEMBY_HOST || '0.0.0.0');
const updater = require('./updater');
const VERSION = updater.currentVersion(path.join(__dirname, '..')) || require('../package.json').version || '0.0.0';

const cfg = store.load();
const WIDGETS_DIR = path.join(__dirname, '..', 'widgets');

// ---------- 缓存 ----------
const listCache = new Map();   // key -> { at, items }
const detailCache = new Map(); // link -> { at, item }
const probeCache = new Map();  // url -> { at, data }
const userDB = new Map();      // 分组前缀 + uid|id -> userdata
const USERDATA_FILE = path.join(store.DATA, 'userdata.json');
let udSaveTimer = null;
function loadUserData() {
  try {
    const obj = JSON.parse(fs.readFileSync(USERDATA_FILE, 'utf8'));
    for (const [k, v] of Object.entries(obj || {})) if (v && typeof v === 'object') userDB.set(k, v);
  } catch {}
}
function persistUserData() {
  clearTimeout(udSaveTimer);
  udSaveTimer = setTimeout(() => {
    const obj = {};
    for (const [k, v] of userDB) obj[k] = v;
    try { fs.writeFileSync(USERDATA_FILE, JSON.stringify(obj), { mode: 0o600 }); } catch {}
  }, 200);
}
loadUserData();
const LIST_TTL = 5 * 60 * 1000;
const DETAIL_TTL = 5 * 60 * 1000;
const PROBE_TTL = 30 * 60 * 1000;

// ---------- 分组 / 运行时 ----------
function allGroups() { return cfg.groups || []; }
function defaultGroup() { return allGroups().find((g) => (g.slug || '') === '') || allGroups()[0]; }
function groupBySlug(slug) { return allGroups().find((g) => (g.slug || '') === (slug || '')); }
function groupPath(group) { return group && group.slug ? '/' + group.slug : '/emby'; }
function udbFor(group) {
  const pfx = group && group.slug ? group.slug + '\u0001' : '';
  return {
    get(k) { return userDB.get(pfx + k); },
    set(k, v) { userDB.set(pfx + k, v); },
    delete(k) { userDB.delete(pfx + k); },
  };
}

const runtimes = new Map(); // slug -> WidgetRuntime
function runtimeFor(group) {
  const g = group || defaultGroup();
  const key = g.slug || '';
  if (runtimes.has(key)) return runtimes.get(key);
  const rt = new WidgetRuntime({});
  for (const s of g.sources || []) {
    if (s.enabled === false) continue;
    try {
      const fp = path.join(WIDGETS_DIR, s.file);
      if (key === '') rt.loadFile(fp);
      else rt.loadFile(fp, { widgetId: s.widgetId || ('grp:' + key + ':' + s.file) });
    } catch (e) { console.error('[source]', key || '(default)', s.file, e.message); }
  }
  runtimes.set(key, rt);
  reconcileLibraries(g, rt);
  return rt;
}
// 修復舊版無 id 模組留下的孤兒庫：換成每個列表模組一個庫（保留原庫設定給第一個）
function reconcileLibraries(g, rt) {
  let changed = false;
  for (const w of rt.widgets.values()) {
    const orphans = (g.libraries || []).filter(
      (l) => l.widgetId === w.id && (!l.moduleId || l.moduleId === 'undefined')
    );
    if (!orphans.length) continue;
    g.libraries = (g.libraries || []).filter((l) => !orphans.includes(l));
    const first = orphans[0];
    for (const m of w.meta.modules || []) {
      if (m.type === 'stream' || m.type === 'danmu' || m.type === 'subtitle') continue;
      const key = w.id + '/' + m.id;
      if ((g.libraries || []).some((l) => l.key === key)) continue;
      const params = { ...(first.params || {}) };
      // 有分類的庫自動修復時預設選「全部」
      for (const p of m.params || []) {
        if (p.type === 'enumeration' && (p.enumOptions || p.options || []).length) params[p.name] = '__all__';
      }
      g.libraries.push({
        key, widgetId: w.id, moduleId: m.id, group: g.slug || '',
        name: `${w.meta.title} · ${m.title}`,
        collection: first.collection || 'mixed',
        enabled: first.enabled !== false,
        params,
        order: g.libraries.length,
      });
    }
    changed = true;
  }
  if (changed) store.save();
}
function reloadRuntime(group) {
  const key = (group && group.slug) || '';
  runtimes.delete(key);
  return runtimeFor(group);
}
function dropRuntime(slug) { runtimes.delete((slug || '')); }
function migrateGroupSlug(oldSlug, newSlug) {
  dropRuntime(oldSlug);
  const oldPfx = oldSlug + '\u0001';
  const newPfx = newSlug + '\u0001';
  let moved = false;
  for (const [k, v] of [...userDB]) {
    if (k.startsWith(oldPfx)) { userDB.delete(k); userDB.set(newPfx + k.slice(oldPfx.length), v); moved = true; }
  }
  if (moved) persistUserData();
}

// ---------- 工具 ----------
function send(res, status, body, type) {
  if (body == null) { res.writeHead(status, { 'Access-Control-Allow-Origin': '*' }); return res.end(); }
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
  });
  res.end(buf);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function queryResult(items, total, start) {
  return { Items: items, TotalRecordCount: total != null ? total : items.length, StartIndex: start || 0 };
}

function baseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `${HOST}:${PORT}`;
  return `${proto}://${host}`;
}

function tokenOf(req, url) {
  const h = req.headers;
  if (h['x-emby-token']) return String(h['x-emby-token']);
  const auth = String(h['x-emby-authorization'] || h['authorization'] || '');
  const m = /Token="([^"]+)"/.exec(auth) || /Bearer\s+(\S+)/.exec(auth);
  if (m) return m[1];
  return url.searchParams.get('api_key') || url.searchParams.get('X-Emby-Token') || '';
}

// ---------- 库 / 模块解析 ----------
function enabledLibraries(group) {
  return ((group || defaultGroup()).libraries || []).filter((l) => l.enabled !== false);
}

function libraryByKey(key) {
  for (const g of allGroups()) {
    for (const l of g.libraries || []) if (l.key === key) return l;
  }
  return null;
}

function groupOfLib(lib) {
  if (!lib) return defaultGroup();
  if (lib.group !== undefined) return groupBySlug(lib.group) || defaultGroup();
  return defaultGroup();
}

function recordGroup(rec) {
  if (!rec) return defaultGroup();
  if (rec.group !== undefined) return groupBySlug(rec.group) || defaultGroup();
  return groupOfLib(libraryByKey(rec.moduleKey));
}
function recordInGroup(rec, group) {
  return !!rec && ((rec.group !== undefined ? rec.group : '') === ((group && group.slug) || ''));
}

function libraryFromViewId(id) {
  for (const g of allGroups()) {
    const lib = enabledLibraries(g).find((l) => store.viewId(l.key) === id);
    if (lib) return lib;
  }
  return null;
}

function moduleMetaOf(group, widgetId, moduleId) {
  const w = runtimeFor(group).get(widgetId);
  if (!w) return null;
  return (w.meta.modules || []).find((m) => m.id === moduleId) || null;
}

function moduleParams(group, lib) {
  const meta = moduleMetaOf(group, lib.widgetId, lib.moduleId);
  const out = {};
  for (const p of (meta && meta.params) || []) {
    if (p.default !== undefined) out[p.name] = p.default;
    else if (p.value !== undefined && p.value !== '') out[p.name] = p.value;
  }
  const merged = { ...out, ...(lib.params || {}) };
  // 「全部」是面板層的虛擬值，不能傳給模組；一般列表退回第一個選項
  for (const p of (meta && meta.params) || []) {
    if (merged[p.name] === '__all__') {
      const opts = p.enumOptions || p.options || [];
      if (opts[0]) merged[p.name] = opts[0].value;
      else delete merged[p.name];
    }
  }
  return merged;
}

// 庫選了「全部」時，回傳該枚舉參數的定義（播放器裡每個選項是一個分類資料夾）
function libAllParam(group, lib) {
  const meta = moduleMetaOf(group, lib.widgetId, lib.moduleId);
  for (const p of (meta && meta.params) || []) {
    if (p.type === 'enumeration' && (lib.params || {})[p.name] === '__all__') {
      const options = (p.enumOptions || p.options || []).filter((o) => o && o.value !== undefined);
      if (options.length) return { param: p, options };
    }
  }
  return null;
}
function categoryFolderRecord(group, lib, paramName, option) {
  const record = {
    group: (group && group.slug) || '',
    moduleKey: lib.key,
    widgetId: lib.widgetId,
    moduleId: lib.moduleId,
    kind: 'catfolder',
    catParam: paramName,
    catValue: option.value,
    meta: { title: option.title || String(option.value) },
    link: 'catfolder:' + lib.key + ':' + paramName + ':' + option.value,
  };
  record.id = store.putItem(record);
  return record;
}
function categoryFolderItem(rec, ctx, udb) {
  const lib = libraryByKey(rec.moduleKey);
  return {
    Name: (rec.meta && rec.meta.title) || '',
    ServerId: ctx.serverId,
    Id: rec.id,
    // 媒體庫類型讓播放器用橫向區塊呈現（做法 A）
    Type: 'CollectionFolder',
    CollectionType: (lib && lib.collection) || 'mixed',
    IsFolder: true,
    ParentId: store.viewId(rec.moduleKey),
    ImageTags: { Primary: 'cat-' + rec.id },
    BackdropImageTags: [],
    UserData: E.userData(rec.id, ctx.uid, udb),
  };
}
// 庫／分類封面：用列表第一部有海報的條目
async function firstPoster(group, lib, overrideParams) {
  try {
    const items = await loadList(group, lib, 1, overrideParams || null);
    for (const it of items) {
      if (it && (it.posterPath || it.backdropPath)) {
        const rec = recordFor(group, lib, it);
        return { url: (rec.meta && (rec.meta.posterUrl || rec.meta.backdropUrl)), headers: rec.imageHeaders || {} };
      }
    }
  } catch {}
  return null;
}

async function callModule(group, lib, functionName, params) {
  const rt = runtimeFor(group);
  const w = rt.get(lib.widgetId);
  if (!w) throw new Error(`widget 未加载: ${lib.widgetId}`);
  return rt.invoke(lib.widgetId, functionName, params, { timeout: 60000 });
}

async function loadList(group, lib, page = 1, overrideParams = null) {
  const key = ((group && group.slug) || '') + '|' + lib.key + '|' + page +
    (overrideParams ? '|' + JSON.stringify(overrideParams) : '');
  const hit = listCache.get(key);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.items;
  const meta = moduleMetaOf(group, lib.widgetId, lib.moduleId);
  const fn = (meta && meta.functionName) || 'loadList';
  const params = { ...moduleParams(group, lib), ...(overrideParams || {}), page };
  const { result } = await callModule(group, lib, fn, params);
  const items = Array.isArray(result) ? result : [];
  listCache.set(key, { at: Date.now(), items });
  return items;
}

async function searchModule(group, lib, keyword, page = 1) {
  const rt = runtimeFor(group);
  const w = rt.get(lib.widgetId);
  if (!w || !w.meta.search || !w.meta.search.functionName) return [];
  const params = { ...moduleParams(group, lib), keyword, page };
  const { result } = await callModule(group, lib, w.meta.search.functionName, params);
  return Array.isArray(result) ? result : [];
}

async function loadDetail(group, lib, link) {
  const key = ((group && group.slug) || '') + '|' + lib.key + '|' + link;
  const hit = detailCache.get(key);
  if (hit && Date.now() - hit.at < DETAIL_TTL) return hit.item;
  const { result } = await callModule(group, lib, 'loadDetail', link);
  detailCache.set(key, { at: Date.now(), item: result || {} });
  return result || {};
}

async function loadResource(group, lib, epLink, episode) {
  const rt = runtimeFor(group);
  const w = rt.get(lib.widgetId);
  if (!w) throw new Error('widget 未加载');
  // 两种调用形态：字符串 link（资源站模块）或对象（需要 params 的模块）
  try {
    const { result } = await callModule(group, lib, 'loadResource', epLink);
    if (Array.isArray(result)) return result;
  } catch (e) { /* 落到对象形态 */ }
  const { result } = await callModule(group, lib, 'loadResource', { link: epLink, id: epLink, episode });
  return Array.isArray(result) ? result : [];
}

// ---------- 列表记录 -> Emby 条目 ----------
function sanitizeHeaders(h) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return {};
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    if (typeof v === 'string' && v && !/^(host|content-length|connection)$/i.test(k)) out[k] = v;
  }
  return out;
}
function recordFor(group, lib, item) {
  const base = lib.baseUrl || '';
  const poster = E.itemPoster(item, base);
  const backdrop = E.itemBackdrop(item, base);
  const record = {
    group: (group && group.slug) || '',
    moduleKey: lib.key,
    widgetId: lib.widgetId,
    moduleId: lib.moduleId,
    link: item.link || item.id,
    meta: {
      title: item.title || item.name,
      mediaType: item.mediaType,
      description: item.description,
      rating: item.rating,
      releaseDate: item.releaseDate,
      genreTitle: item.genreTitle,
      genreItems: item.genreItems,
      posterUrl: poster,
      backdropUrl: backdrop,
    },
    baseUrl: base,
    kind: 'item',
    // 模組附的 headers（如圖片防盜鏈需要的 Referer）要保留給抓圖用
    imageHeaders: sanitizeHeaders(item.headers || item.customHeaders),
  };
  record.id = store.putItem(record);
  return record;
}

function embyItemFromRecord(record, item, ctx, detailKnown) {
  const group = recordGroup(record);
  const meta = moduleMetaOf(group, record.widgetId, record.moduleId);
  return E.listItem(record, item, ctx, ctx.udb || udbFor(group), meta, detailKnown);
}

function ctxOf(req, uid, group, udb) {
  const g = group || defaultGroup();
  return {
    serverId: g.serverId,
    serverUrl: baseUrl(req) + groupPath(g),
    uid: uid || 'panel',
    group: g,
    groupSlug: g.slug || '',
    udb: udb || udbFor(g),
  };
}

// ---------- 播放探测 ----------
async function probeHls(url, headers = {}) {
  const hit = probeCache.get(url);
  if (hit && Date.now() - hit.at < PROBE_TTL) return hit.data;
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0', ...headers },
      redirect: 'follow',
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text.includes('#EXTM3U')) return null;
    const lines = text.split(/\r?\n/);
    let bandwidth, width, height, duration = 0;
    const subtitles = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-STREAM-INF')) {
        const bw = /BANDWIDTH=(\d+)/.exec(l); if (bw) bandwidth = Number(bw[1]);
        const rs = /RESOLUTION=(\d+)x(\d+)/.exec(l); if (rs) { width = Number(rs[1]); height = Number(rs[2]); }
      }
      if (l.startsWith('#EXT-X-MEDIA') && /TYPE=SUBTITLES/.test(l)) {
        const name = /NAME="([^"]*)"/.exec(l); const lang = /LANGUAGE="([^"]*)"/.exec(l);
        const uri = /URI="([^"]*)"/.exec(l);
        const def = /DEFAULT=YES/.test(l);
        if (uri) subtitles.push({ name: name && name[1], language: lang && lang[1], url: new URL(uri[1], url).toString(), default: def });
      }
      const ext = /^#EXTINF:([\d.]+)/.exec(l); if (ext) duration += Number(ext[1]);
    }
    const data = { bandwidth, width, height, duration: duration || undefined, subtitles };
    probeCache.set(url, { at: Date.now(), data });
    return data;
  } catch {
    return null;
  }
}

// ---------- 主路由 ----------
const server = http.createServer(async (req, res) => {
  const full = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const rawPath = decodeURIComponent(full.pathname).replace(/\/+$/, '') || '/';
  const method = req.method;

  try {
    // 面板（全局，只有根路径与 /panel、/api/panel）
    if (rawPath === '/' || rawPath === '/panel' || rawPath.startsWith('/panel/') || rawPath.startsWith('/api/panel')) {
      return await panel.handle(req, res, rawPath, full, {
        cfg, store, send, readBody, baseUrl, VERSION, updater,
        allGroups, defaultGroup, groupBySlug, groupPath, runtimeFor, reloadRuntime, dropRuntime, migrateGroupSlug,
      });
    }

    // 解析分組路徑：預設分組 /emby/...，其他分組 /{slug}/...（舊 /{slug}/emby/... 相容）
    let group = defaultGroup();
    let p = rawPath;
    const firstSeg = rawPath.split('/')[1] || '';
    if (firstSeg.toLowerCase() === 'emby') {
      p = rawPath.slice(5) || '/';
    } else if (firstSeg) {
      const g = allGroups().find((x) => x.slug && x.slug === firstSeg);
      if (g) {
        group = g;
        p = rawPath.slice(firstSeg.length + 1) || '/';
        if (p.toLowerCase().startsWith('/emby/')) p = p.slice(5);
        else if (p.toLowerCase() === '/emby') p = '/';
      }
    }

    const publicInfo = () => ({
      LocalAddress: '', ServerName: group.serverName, Version: '4.8.11.0', ProductName: 'Emby Server',
      OperatingSystem: 'Linux', Id: group.serverId, FWEmbyVersion: VERSION,
      StartupWizardCompleted: true,
    });

    // 分组根路径返回服务器公开信息
    if (p === '/' || p === '') return send(res, 200, publicInfo());

    // 公开端点
    if (p === '/System/Ping') return send(res, 200, 'Emby Server', 'text/plain');
    if (p === '/System/Info/Public') return send(res, 200, publicInfo());
    if (p === '/Users/Public') {
      return send(res, 200, (group.users || []).map((u) => ({ Name: u.username, Id: u.id, HasPassword: true, HasConfiguredPassword: true })));
    }
    if (p === '/Users/AuthenticateByName' && method === 'POST') {
      const body = await readBody(req);
      const username = String(body.Username || body.username || '');
      const pw = String(body.Pw != null ? body.Pw : (body.Password || body.password || ''));
      const ok = store.verifyUser(username, pw, group);
      if (!ok) return send(res, 401, { ErrorMessage: 'Invalid user or password' });
      const token = store.createSession(ok, group.slug || '');
      const auth = String(req.headers['x-emby-authorization'] || req.headers.authorization || '');
      const pick = (re) => { const m = re.exec(auth); return m ? m[1] : ''; };
      return send(res, 200, {
        User: { Name: ok.username, Id: ok.id, ServerId: group.serverId, HasPassword: true, HasConfiguredPassword: true,
          Policy: { IsAdministrator: false, IsHidden: false, EnableAllFolders: true, EnabledFolders: [], EnableContentDownloading: true } },
        SessionInfo: {
          Id: crypto.randomUUID().replace(/-/g, ''), UserId: ok.id, UserName: ok.username,
          Client: pick(/Client="([^"]*)"/) || String(body.Client || 'Emby'),
          DeviceName: pick(/Device="([^"]*)"/) || String(body.DeviceName || 'Emby Client'),
          DeviceId: String(body.DeviceId || pick(/DeviceId="([^"]*)"/) || ''),
          ApplicationVersion: '1.0.0', IsActive: true, SupportsMediaControl: true, SupportsRemoteControl: true,
          NowPlayingItem: null, PlayState: { CanSeek: true, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone', PositionTicks: 0 },
          AdditionalUsers: [], ServerId: group.serverId,
        },
        AccessToken: token, ServerId: group.serverId,
      });
    }

    // 认证（会话与分组隔离）
    const token = tokenOf(req, full);
    const user = store.sessionUser(token, group.slug || '');
    if (!user) return send(res, 401, { ErrorMessage: 'Unauthorized' });
    const uid = user.id;
    const udb = udbFor(group);
    const ctx = ctxOf(req, uid, group, udb);

    if (p === '/System/Info') {
      return send(res, 200, {
        ServerName: group.serverName, Version: '4.8.11.0', Id: group.serverId,
        OperatingSystem: 'Linux', SystemUpdateLevel: 'Release', HasPendingRestart: false,
        OperatingSystemDisplayName: 'Linux', IsShuttingDown: false, SupportsLibraryMonitor: false,
        WebSocketPortNumber: 0, CompletedInstallation: true, CanSelfRestart: false, CanSelfUpdate: false,
        LibraryScanRunning: false, CachePath: '', ItemsByNamePath: '', MetadataPath: '',
        TranscodingTempPath: '', HasUpdateAvailable: false, IsXboxSandbox: false, SystemId: group.serverId,
        FWEmbyVersion: VERSION,
      });
    }
    if (p === '/System/Configuration' || p === '/Branding/Configuration') return send(res, 200, { LoginDisclaimer: '', CustomCss: '' });
    if (p === '/Users') return send(res, 200, (group.users || []).map((u) => ({ Name: u.username, Id: u.id, ServerId: group.serverId, HasPassword: true })));
    if (/^\/Users\/[^/]+$/.test(p)) {
      const u = (group.users || []).find((x) => x.id === p.split('/')[2]) || user;
      return send(res, 200, { Name: u.username, Id: u.id, ServerId: group.serverId, HasPassword: true,
        Policy: { IsAdministrator: false, EnableAllFolders: true, EnabledFolders: [], EnableContentDownloading: true } });
    }

    // 视图（虚拟库）
    if (/^\/Users\/[^/]+\/Views$/.test(p) || p === '/Library/MediaFolders') {
      const libs = enabledLibraries(group);
      return send(res, 200, queryResult(libs.map((l) => E.viewItem(l, ctx, udb)), libs.length, 0));
    }
    if (p === '/Library/VirtualFolders') {
      return send(res, 200, enabledLibraries(group).map((l) => ({ Name: l.name, Locations: [], CollectionType: l.collection || 'movies', LibraryOptions: {} })));
    }

    // Latest / Resume / NextUp
    if (/^\/Users\/[^/]+\/Items\/Latest$/.test(p)) {
      const parentId = full.searchParams.get('ParentId') || '';
      const limit = Math.min(50, Number(full.searchParams.get('Limit') || 16));
      const parentLib = parentId ? libraryFromViewId(parentId) : null;
      const libs = parentId ? (parentLib && groupOfLib(parentLib) === group ? [parentLib] : []) : enabledLibraries(group);
      const out = [];
      for (const lib of libs) {
        try {
          const items = await loadList(group, lib, 1);
          out.push(...items.slice(0, limit).map((it) => {
            const rec = recordFor(group, lib, it);
            return embyItemFromRecord(rec, it, ctx, false);
          }));
        } catch {}
      }
      return send(res, 200, out.slice(0, limit));
    }
    if (/^\/Users\/[^/]+\/Items\/Resume$/.test(p)) {
      const start = Math.max(0, Number(full.searchParams.get('StartIndex') || 0));
      const limit = Math.min(100, Math.max(1, Number(full.searchParams.get('Limit') || 20)));
      return send(res, 200, await resumeFor(ctx, uid, start, limit));
    }
    if (p === '/Shows/NextUp') {
      const start = Math.max(0, Number(full.searchParams.get('StartIndex') || 0));
      const limit = Math.min(100, Math.max(1, Number(full.searchParams.get('Limit') || 20)));
      return send(res, 200, await nextUpFor(ctx, uid, start, limit));
    }
    if (/^\/Users\/[^/]+\/Suggestions$/.test(p)) return send(res, 200, queryResult([], 0, 0));

    // 搜索
    if (p === '/Search/Hints') {
      const term = full.searchParams.get('SearchTerm') || '';
      if (!term) return send(res, 200, { SearchHints: [], TotalRecordCount: 0 });
      const hints = [];
      for (const lib of enabledLibraries(group)) {
        try {
          const items = await searchModule(group, lib, term, 1);
          for (const it of items.slice(0, 20)) {
            const rec = recordFor(group, lib, it);
            const item = embyItemFromRecord(rec, it, ctx, false);
            hints.push({
              ItemId: rec.id, Id: rec.id, Name: item.Name, Type: item.Type, MediaType: 'Video',
              ProductionYear: item.ProductionYear, PrimaryImageTag: item.ImageTags && item.ImageTags.Primary,
            });
          }
        } catch {}
      }
      return send(res, 200, { SearchHints: hints, TotalRecordCount: hints.length });
    }

    // 列表
    if (/^\/Users\/[^/]+\/Items$/.test(p) || p === '/Items') {
      return send(res, 200, await handleItems(full, ctx, uid));
    }

    // 收藏列表（GET）
    if (/^\/Users\/[^/]+\/FavoriteItems$/.test(p)) {
      const start = Math.max(0, Number(full.searchParams.get('StartIndex') || 0));
      const limit = Math.min(200, Math.max(1, Number(full.searchParams.get('Limit') || 50)));
      return send(res, 200, await favoritesFor(ctx, uid, start, limit));
    }

    // 子项（Series -> Seasons / Season -> Episodes），兼容 /Items/{id}/Children
    let cm;
    if ((cm = /^\/Users\/[^/]+\/Items\/([^/]+)\/Children$/.exec(p)) || (cm = /^\/Items\/([^/]+)\/Children$/.exec(p))) {
      const start = Math.max(0, Number(full.searchParams.get('StartIndex') || 0));
      const limit = Math.min(200, Math.max(1, Number(full.searchParams.get('Limit') || 50)));
      const ctypes = (full.searchParams.get('IncludeItemTypes') || '').split(',').filter(Boolean);
      return send(res, 200, await childrenFor(cm[1], ctx, uid, start, limit, ctypes));
    }

    // 单项
    let m;
    if ((m = /^\/Users\/[^/]+\/Items\/([^/]+)$/.exec(p)) || (m = /^\/Items\/([^/]+)$/.exec(p))) {
      return send(res, 200, await itemById(m[1], ctx, uid));
    }

    // 季 / 集
    if ((m = /^\/Shows\/([^/]+)\/Seasons$/.exec(p))) {
      const rec = store.getItem(m[1]);
      if (!rec || !recordInGroup(rec, group)) return send(res, 200, queryResult([], 0, 0));
      const lib = libraryByKey(rec.moduleKey);
      const detail = rec.detail || (lib && groupOfLib(lib) === group ? await loadDetail(group, lib, rec.link) : {});
      return send(res, 200, queryResult([E.seasonItem(rec, detail, ctx, udb)], 1, 0));
    }
    if ((m = /^\/Shows\/([^/]+)\/Episodes$/.exec(p))) {
      const rec = store.getItem(m[1]);
      if (!rec || !recordInGroup(rec, group)) return send(res, 200, queryResult([], 0, 0));
      const lib = libraryByKey(rec.moduleKey);
      const detail = rec.detail || (lib && groupOfLib(lib) === group ? await loadDetail(group, lib, rec.link) : {});
      const eps = E.flattenEpisodeList(detail).map(({ ep, index }) => E.episodeItem(rec, detail, ep, index, ctx, udb, true));
      const start = Number(full.searchParams.get('StartIndex') || 0);
      const limit = Number(full.searchParams.get('Limit') || eps.length);
      return send(res, 200, queryResult(eps.slice(start, start + limit), eps.length, start));
    }

    // 图片
    if ((m = /^\/Items\/([^/]+)\/Images(?:\/([^/]+))?(?:\/\d+)?$/.exec(p))) {
      const rec = store.getItem(m[1]);
      const kind = m[2] || 'Primary';
      let url = null;
      let imgHeaders = {};
      if (rec && recordInGroup(rec, group) && rec.kind === 'catfolder') {
        const lib = libraryByKey(rec.moduleKey);
        const fp = lib && groupOfLib(lib) === group
          ? await firstPoster(group, lib, { [rec.catParam]: rec.catValue }) : null;
        if (fp) { url = fp.url; imgHeaders = fp.headers; }
      } else if (rec && recordInGroup(rec, group)) {
        url = kind === 'Backdrop' ? (rec.meta && rec.meta.backdropUrl) : (rec.meta && rec.meta.posterUrl);
        if (!url) url = kind === 'Backdrop' ? (rec.meta && rec.meta.posterUrl) : (rec.meta && rec.meta.backdropUrl);
        imgHeaders = rec.imageHeaders || {};
      } else {
        // 媒體庫封面
        const lib = libraryFromViewId(m[1]);
        if (lib && groupOfLib(lib) === group) {
          const fp = await firstPoster(group, lib, null);
          if (fp) { url = fp.url; imgHeaders = fp.headers; }
        }
      }
      if (!url) return send(res, 404, null);
      try {
        const img = await E.fetchImage(url, imgHeaders);
        res.writeHead(200, {
          'Content-Type': img.contentType, 'Content-Length': img.buf.length,
          'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff',
        });
        return res.end(img.buf);
      } catch (e) {
        return send(res, 404, null);
      }
    }

    // 播放信息
    if ((m = /^\/Items\/([^/]+)\/PlaybackInfo$/.exec(p))) {
      if (method === 'POST') await readBody(req);
      const rec = store.getItem(m[1]);
      if (!rec || !recordInGroup(rec, group)) return send(res, 404, { ErrorMessage: 'item not found' });
      const lib = libraryByKey(rec.moduleKey);
      const detail = rec.detail || (lib && groupOfLib(lib) === group ? await loadDetail(group, lib, rec.link) : {});
      let epLink = rec.link; let epNumber = 1;
      if (rec.kind === 'ep' && Array.isArray(detail.episodeItems)) {
        const ep = detail.episodeItems[rec.index || 0];
        if (ep) { epLink = ep.link || ep.id; epNumber = ep.episode || (rec.index || 0) + 1; }
      } else if (Array.isArray(detail.episodeItems) && detail.episodeItems[0]) {
        const ep = detail.episodeItems[0];
        epLink = ep.link || ep.id; epNumber = ep.episode || 1;
      }
      const streams = lib ? await loadResource(group, lib, epLink, epNumber) : [];
      if (!streams.length) return send(res, 200, { MediaSources: [], PlaySessionId: crypto.randomUUID().replace(/-/g, '') });
      const probes = await Promise.all(streams.map((s) => probeHls(s.url, s.customHeaders || s.headers || {}).catch(() => null)));
      const probedDuration = probes.find((x) => x && x.duration);
      if (probedDuration) {
        const d = { ...(udb.get(uid + '|' + m[1]) || {}) };
        d.RunTimeTicks = Math.round(probedDuration.duration * E.TICKS);
        udb.set(uid + '|' + m[1], d);
        persistUserData();
      }
      const sources = streams.map((s, i) => E.mediaSourceFor(m[1], s, probes[i], ctx));
      return send(res, 200, {
        MediaSources: sources.map(({ _headers, _sourceUrl, ...rest }) => rest),
        PlaySessionId: crypto.randomUUID().replace(/-/g, ''),
      });
    }

    // 播放重定向（带防盗链头，服务端 302）
    if ((m = /^\/Videos\/([^/]+)\/(stream|master\.m3u8|original\.m3u8)$/.exec(p))) {
      const rec = store.getItem(m[1]);
      if (!rec || !recordInGroup(rec, group)) return send(res, 404, { ErrorMessage: 'item not found' });
      const lib = libraryByKey(rec.moduleKey);
      const detail = rec.detail || (lib && groupOfLib(lib) === group ? await loadDetail(group, lib, rec.link) : {});
      let epLink = rec.link; let epNumber = 1;
      if (rec.kind === 'ep' && Array.isArray(detail.episodeItems)) {
        const ep = detail.episodeItems[rec.index || 0];
        if (ep) { epLink = ep.link || ep.id; epNumber = ep.episode || (rec.index || 0) + 1; }
      } else if (Array.isArray(detail.episodeItems) && detail.episodeItems[0]) {
        const ep = detail.episodeItems[0]; epLink = ep.link || ep.id; epNumber = ep.episode || 1;
      }
      const streams = lib ? await loadResource(group, lib, epLink, epNumber) : [];
      if (!streams.length) return send(res, 404, { ErrorMessage: 'no stream' });
      const idx = Number((/-src-(\d+)$/.exec(full.searchParams.get('MediaSourceId') || '') || [])[1] || 0);
      const target = (streams[idx] || streams[0]).url;
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
      return res.end();
    }

    // 播放进度上报
    if (p.startsWith('/Sessions/Playing')) {
      let body = {};
      try { body = await readBody(req); } catch {}
      const id = body.ItemId || body.Itemid;
      if (id) {
        const d = { ...(udb.get(uid + '|' + id) || {}) };
        const now = new Date().toISOString();
        if (body.PositionTicks != null) d.PlaybackPositionTicks = Number(body.PositionTicks) || 0;
        d.LastActivityDate = Date.now();
        if (p.endsWith('/Stopped')) {
          d.LastPlayedDate = now;
          const rt = Number(d.RunTimeTicks || 0);
          const pos = Number(d.PlaybackPositionTicks || 0);
          // 接近片尾（>=90%）才记为已看完；中途停止保留观看进度用于“继续观看”
          const explicitPlayed = body.Played === true || (body.PlayState && body.PlayState.Played === true);
          if (explicitPlayed || (rt > 0 && pos >= rt * 0.9)) {
            d.Played = true; d.PlaybackPositionTicks = 0;
            d.PlayCount = (d.PlayCount || 0) + 1;
          } else if (pos > 0) {
            d.Played = false;
          }
        } else {
          d.LastPlayedDate = now;
          if (body.PlayState && body.PlayState.Played === true) { d.Played = true; d.PlaybackPositionTicks = 0; }
        }
        udb.set(uid + '|' + id, d);
        persistUserData();
      }
      return send(res, 204, null);
    }

    // UserData
    if ((m = /^\/Users\/[^/]+\/Items\/([^/]+)\/UserData$/.exec(p))) {
      if (method === 'GET') return send(res, 200, E.userData(m[1], uid, udb));
      const body = await readBody(req);
      const d = { ...(udb.get(uid + '|' + m[1]) || {}), ...body };
      if (body.Played === true) { d.PlaybackPositionTicks = 0; d.PlayCount = Math.max(1, d.PlayCount || 1); d.LastPlayedDate = new Date().toISOString(); }
      d.LastActivityDate = Date.now();
      udb.set(uid + '|' + m[1], d);
      persistUserData();
      return send(res, 200, E.userData(m[1], uid, udb));
    }
    if ((m = /^\/Users\/[^/]+\/(FavoriteItems|PlayedItems)\/([^/]+)$/.exec(p))) {
      const id = m[2];
      const d = { ...(udb.get(uid + '|' + id) || {}) };
      if (m[1] === 'FavoriteItems') { d.IsFavorite = method !== 'DELETE'; if (d.IsFavorite) d.FavoriteAt = Date.now(); }
      else if (method === 'DELETE') { d.Played = false; d.PlaybackPositionTicks = 0; }
      else { d.Played = true; d.PlaybackPositionTicks = 0; d.PlayCount = (d.PlayCount || 0) + 1; d.LastPlayedDate = new Date().toISOString(); }
      d.LastActivityDate = Date.now();
      udb.set(uid + '|' + id, d);
      persistUserData();
      return send(res, 200, E.userData(id, uid, udb));
    }

    if (p === '/Sessions') return send(res, 200, []);
    if (p === '/Devices' || p === '/Devices/Options') return send(res, 200, { Items: [], TotalRecordCount: 0 });
    if (p === '/Genres' || /^\/Users\/[^/]+\/Genres$/.test(p)) {
      const tags = new Set();
      for (const lib of enabledLibraries(group)) {
        try {
          for (const it of await loadList(group, lib, 1)) E.genresOf(it).forEach((g) => tags.add(g));
        } catch {}
      }
      return send(res, 200, queryResult([...tags].map((t) => ({
        Name: t, ServerId: group.serverId, Id: 'genre-' + E.hashTag(t).slice(0, 10),
        Type: 'Genre', IsFolder: true, ImageTags: {}, BackdropImageTags: [],
      })), tags.size, 0));
    }

    // 客户端详情页常见的附属资源接口：明确返回空列表，避免 404 导致详情页报错
    if (method === 'GET' && (p === '/Studios' || p === '/Persons' || /^\/Users\/[^/]+\/(Studios|Persons)$/.test(p) ||
        /\/(Similar|SpecialFeatures|Trailers|LocalTrailers|Intros|ThemeMedia|ThemeSongs|ThemeVideos|Ancestors)$/.test(p))) {
      if (/\/Ancestors$/.test(p)) return send(res, 200, []);
      return send(res, 200, queryResult([], 0, 0));
    }

    if (!p.startsWith('/api/panel')) console.log('[emby] unhandled', method, p);
    return send(res, 404, { ErrorMessage: 'Not found: ' + p });
  } catch (e) {
    console.error('[emby]', method, rawPath, e.message);
    if (res.headersSent) { try { res.end(); } catch {} return; }
    return send(res, e.status || 500, { ErrorMessage: e.message });
  }
});

// ---------- 列表处理 ----------
async function handleItems(url, ctx, uid) {
  const group = ctx.group || defaultGroup();
  const udb = ctx.udb || udbFor(group);
  const sp = url.searchParams;
  const start = Math.max(0, Number(sp.get('StartIndex') || 0));
  const limit = Math.min(200, Math.max(1, Number(sp.get('Limit') || 50)));
  const parentId = sp.get('ParentId') || '';
  const types = (sp.get('IncludeItemTypes') || '').split(',').filter(Boolean);
  const search = sp.get('SearchTerm') || '';
  const ids = (sp.get('Ids') || '').split(',').filter(Boolean);
  const fields = (sp.get('Fields') || '').split(',').map((x) => x.trim()).filter(Boolean);
  const filters = new Set((sp.get('Filters') || '').split(',').map((x) => x.trim()).filter(Boolean));
  for (const k of ['IsFavorite', 'IsPlayed', 'IsUnplayed', 'IsResumable']) {
    if (String(sp.get(k) || '').toLowerCase() === 'true') filters.add(k);
  }

  if (filters.has('IsFavorite')) return favoritesFor(ctx, uid, start, limit);
  if (filters.has('IsResumable')) return resumeFor(ctx, uid, start, limit);
  if (filters.has('IsPlayed') && !parentId) return playedFor(ctx, uid, start, limit, types);

  if (ids.length) {
    const items = [];
    for (const id of ids.slice(0, 100)) { try { items.push(await itemById(id, ctx, uid)); } catch {} }
    return queryResult(items, items.length, 0);
  }

  // 季 -> 集
  const seasonRec = store.getItem(parentId);
  if (seasonRec && !recordInGroup(seasonRec, group)) return queryResult([], 0, start);
  if (seasonRec && seasonRec.kind === 'season') {
    const lib = libraryByKey(seasonRec.moduleKey);
    const detail = seasonRec.detail || (lib && groupOfLib(lib) === group ? await loadDetail(group, lib, seasonRec.link) : {});
    const eps = E.flattenEpisodeList(detail).map(({ ep, index }) => E.episodeItem(seasonRec, detail, ep, index, ctx, udb, true));
    return queryResult(eps.slice(start, start + limit), eps.length, start);
  }
  // 剧集（Series）父级 -> 季
  if (seasonRec && seasonRec.kind === 'item') {
    const lib = libraryByKey(seasonRec.moduleKey);
    const detail = seasonRec.detail || (lib && groupOfLib(lib) === group ? await loadDetail(group, lib, seasonRec.link) : {});
    const eps = E.flattenEpisodeList(detail);
    if (types.includes('Episode')) {
      const list = eps.map(({ ep, index }) => E.episodeItem(seasonRec, detail, ep, index, ctx, udb, true));
      return queryResult(list.slice(start, start + limit), list.length, start);
    }
    if (eps.length) return queryResult([E.seasonItem(seasonRec, detail, ctx, udb)], 1, start);
  }

  // 分類資料夾（全部模式）-> 該分類條目
  if (seasonRec && seasonRec.kind === 'catfolder') {
    const lib = libraryByKey(seasonRec.moduleKey);
    if (!lib || groupOfLib(lib) !== group) return queryResult([], 0, start);
    let items = [];
    try {
      items = await loadList(group, lib, Math.floor(start / limit) + 1, { [seasonRec.catParam]: seasonRec.catValue });
    } catch (e) {
      console.error('[list]', lib.key, e.message);
    }
    const out = items.map((it) => embyItemFromRecord(recordFor(group, lib, it), it, ctx, false));
    return queryResult(out.slice(start, start + limit), out.length, start);
  }

  // 库 -> 条目
  const lib = parentId ? libraryFromViewId(parentId) : null;
  const libs = parentId ? (lib && groupOfLib(lib) === group ? [lib] : []) : enabledLibraries(group);
  if (!libs.length) return queryResult([], 0, start);

  // 全部模式：庫裡先顯示每個分類一個資料夾區塊
  if (parentId && lib && !search) {
    const all = libAllParam(group, lib);
    if (all) {
      const folders = all.options.map((o) =>
        categoryFolderItem(categoryFolderRecord(group, lib, all.param.name, o), ctx, udb));
      return queryResult(folders.slice(start, start + limit), folders.length, start);
    }
  }

  const out = [];
  for (const l of libs) {
    let items = [];
    try {
      items = search ? await searchModule(group, l, search, 1) : await loadList(group, l, Math.floor(start / limit) + 1);
    } catch (e) {
      console.error('[list]', l.key, e.message);
      continue;
    }
    for (const it of items) {
      const rec = recordFor(group, l, it);
      out.push(embyItemFromRecord(rec, it, ctx, false));
    }
  }
  let filtered = out;
  if (filters.has('IsPlayed')) filtered = filtered.filter((i) => i.UserData && i.UserData.Played);
  if (filters.has('IsUnplayed')) filtered = filtered.filter((i) => !(i.UserData && i.UserData.Played));
  if (filters.has('IsResumable')) filtered = filtered.filter((i) => i.UserData && i.UserData.PlaybackPositionTicks > 0);
  if (filters.has('IsFavorite')) filtered = filtered.filter((i) => i.UserData && i.UserData.IsFavorite);
  return queryResult(filtered.slice(start, start + limit), filtered.length, start);
}

// 收藏列表：只返回当前分组当前用户 UserData.IsFavorite=true 的条目
async function favoritesFor(ctx, uid, start, limit) {
  const group = ctx.group || defaultGroup();
  const udb = ctx.udb || udbFor(group);
  const ids = [];
  for (const f of store.listFiles()) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -5);
    if (!/^fw[0-9a-f]{24}$/.test(id)) continue;
    const rec = store.getItem(id);
    if (!recordInGroup(rec, group)) continue;
    const d = udb.get(uid + '|' + id);
    if (d && d.IsFavorite) ids.push({ id, at: d.FavoriteAt || d.LastPlayedDate || 0 });
  }
  ids.sort((a, b) => Number(b.at) - Number(a.at));
  const items = [];
  for (const { id } of ids.slice(0, 200)) {
    try { const it = await itemById(id, ctx, uid); if (it) items.push(it); } catch {}
  }
  return queryResult(items.slice(start, start + limit), items.length, start);
}

// 继续观看：读取当前分组用户 UserData 里有播放进度且未看完的条目
async function resumeFor(ctx, uid, start, limit) {
  const group = ctx.group || defaultGroup();
  const udb = ctx.udb || udbFor(group);
  const rows = [];
  for (const f of store.listFiles()) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -5);
    if (!/^fw[0-9a-f]{24}$/.test(id)) continue;
    const rec = store.getItem(id);
    if (!rec || rec.kind === 'season' || !recordInGroup(rec, group)) continue;
    const d = udb.get(uid + '|' + id);
    if (!d || d.Played || !(Number(d.PlaybackPositionTicks) > 0)) continue;
    rows.push({ id, at: Number(d.LastActivityDate || 0) || Date.parse(d.LastPlayedDate || 0) || 0 });
  }
  rows.sort((a, b) => b.at - a.at);
  const items = [];
  for (const { id } of rows.slice(0, 200)) {
    try {
      const it = await itemById(id, ctx, uid);
      if (it) items.push(it);
    } catch {}
  }
  return queryResult(items.slice(start, start + limit), items.length, start);
}

// 已看记录：返回当前分组当前用户标记为已看完的条目
async function playedFor(ctx, uid, start, limit, types) {
  const group = ctx.group || defaultGroup();
  const udb = ctx.udb || udbFor(group);
  const rows = [];
  for (const f of store.listFiles()) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -5);
    if (!/^fw[0-9a-f]{24}$/.test(id)) continue;
    const rec = store.getItem(id);
    if (!rec || rec.kind === 'season' || !recordInGroup(rec, group)) continue;
    const d = udb.get(uid + '|' + id);
    if (!d || !d.Played) continue;
    rows.push({ id, at: Date.parse(d.LastPlayedDate || '') || Number(d.LastActivityDate || 0) || 0 });
  }
  rows.sort((a, b) => b.at - a.at);
  const items = [];
  for (const { id } of rows.slice(0, 300)) {
    try {
      const it = await itemById(id, ctx, uid);
      if (!it) continue;
      if (types && types.length && !types.includes(it.Type)) continue;
      items.push(it);
    } catch {}
  }
  return queryResult(items.slice(start, start + limit), items.length, start);
}

// 下一集：根据已看完的分集，返回同剧下一个未看分集
async function nextUpFor(ctx, uid, start, limit) {
  const group = ctx.group || defaultGroup();
  const udb = ctx.udb || udbFor(group);
  const latest = new Map(); // moduleKey|link -> { index, at, rec }
  for (const f of store.listFiles()) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -5);
    if (!/^fw[0-9a-f]{24}$/.test(id)) continue;
    const d = udb.get(uid + '|' + id);
    if (!d || !d.Played) continue;
    const rec = store.getItem(id);
    if (!rec || rec.kind !== 'ep' || !recordInGroup(rec, group)) continue;
    const key = rec.moduleKey + '|' + rec.link;
    const idx = Number(rec.index || 0);
    const at = Number(d.LastPlayedDate ? Date.parse(d.LastPlayedDate) : 0) || Number(d.LastActivityDate || 0);
    const cur = latest.get(key);
    if (!cur || idx > cur.idx || (idx === cur.idx && at > cur.at)) latest.set(key, { idx, at, rec });
  }
  const rows = [...latest.values()].sort((a, b) => b.at - a.at);
  const items = [];
  for (const { idx, rec } of rows.slice(0, 100)) {
    try {
      const lib = libraryByKey(rec.moduleKey);
      if (!lib || groupOfLib(lib) !== group) continue;
      const detail = await loadDetail(group, lib, rec.link);
      const eps = E.flattenEpisodeList(detail);
      const next = eps.find((x) => x.index > idx && !(udb.get(uid + '|' + store.putItem({ ...rec, kind: 'ep', index: x.index })) || {}).Played);
      if (!next) continue;
      const seriesId = store.putItem({ ...rec, kind: 'item', index: undefined });
      const srec = store.getItem(seriesId) || { ...rec, id: seriesId, kind: 'item' };
      items.push(E.episodeItem(srec, detail, next.ep, next.index, ctx, udb, true));
    } catch {}
  }
  return queryResult(items.slice(start, start + limit), items.length, start);
}

async function childrenFor(id, ctx, uid, start, limit, types) {
  const group = ctx.group || defaultGroup();
  const udb = ctx.udb || udbFor(group);
  const lib = libraryFromViewId(id);
  if (lib && groupOfLib(lib) === group) return handleItems(new URL('http://x/Items?ParentId=' + encodeURIComponent(id) + '&StartIndex=' + start + '&Limit=' + limit), ctx, uid);
  const rec = store.getItem(id);
  if (!rec || !recordInGroup(rec, group)) return queryResult([], 0, 0);
  if (rec.kind === 'catfolder') {
    return handleItems(new URL('http://x/Items?ParentId=' + encodeURIComponent(id) + '&StartIndex=' + start + '&Limit=' + limit), ctx, uid);
  }
  const libDef = libraryByKey(rec.moduleKey);
  const detail = rec.detail || (libDef && groupOfLib(libDef) === group ? await loadDetail(group, libDef, rec.link) : {});
  if (rec.kind === 'season') {
    const eps = E.flattenEpisodeList(detail).map(({ ep, index }) => E.episodeItem(rec, detail, ep, index, ctx, udb, true));
    return queryResult(eps.slice(start, start + limit), eps.length, start);
  }
  if (rec.kind === 'item') {
    const eps = E.flattenEpisodeList(detail);
    if (eps.length) {
      if (types && types.includes('Episode')) {
        const list = eps.map(({ ep, index }) => E.episodeItem(rec, detail, ep, index, ctx, udb, true));
        return queryResult(list.slice(start, start + limit), list.length, start);
      }
      return queryResult([E.seasonItem(rec, detail, ctx, udb)], 1, 0);
    }
  }
  return queryResult([], 0, 0);
}

async function itemById(id, ctx, uid) {
  if (!id) throw Object.assign(new Error('missing id'), { status: 400 });
  const group = ctx.group || defaultGroup();
  const udb = ctx.udb || udbFor(group);

  // 视图
  const lib = libraryFromViewId(id);
  if (lib) {
    if (groupOfLib(lib) !== group) throw Object.assign(new Error('item not found: ' + id), { status: 404 });
    return E.viewItem(lib, ctx, udb);
  }

  const rec = store.getItem(id);
  if (!rec || !recordInGroup(rec, group)) throw Object.assign(new Error('item not found: ' + id), { status: 404 });
  if (rec.kind === 'catfolder') return categoryFolderItem(rec, ctx, udb);
  const libDef = libraryByKey(rec.moduleKey);
  const groupLib = libDef && groupOfLib(libDef) === group ? libDef : null;
  const detail = rec.detail || (groupLib ? await loadDetail(group, groupLib, rec.link) : {});
  if (!rec.detail && groupLib) {
    rec.detail = detail;
    store.putItem(rec);
  }

  if (rec.kind === 'season') return E.seasonItem(rec, detail, ctx, udb);
  if (rec.kind === 'ep') {
    const ep = (detail.episodeItems || [])[rec.index || 0] || { title: rec.meta && rec.meta.title };
    return E.episodeItem(rec, detail, ep, rec.index || 0, ctx, udb, true);
  }

  // 详情
  const merged = { ...(rec.meta || {}), ...(detail || {}) };
  const meta = moduleMetaOf(group, rec.widgetId, rec.moduleId);
  const movie = E.isMovieItem(merged || {}, meta);
  const base = rec.baseUrl || '';
  const fields = E.baseFields(merged, base, ctx);
  const item = {
    ...fields,
    Id: rec.id,
    Type: movie ? 'Movie' : 'Series',
    MediaType: 'Video',
    IsFolder: !movie,
    ParentId: store.viewId(rec.moduleKey),
    UserData: E.userData(rec.id, ctx.uid || uid, udb),
  };
  const eps = Array.isArray(detail.episodeItems) ? detail.episodeItems : [];
  if (!movie && eps.length) {
    item.ChildCount = eps.length;
    item.RecursiveItemCount = eps.length;
    item.Status = 'Continuing';
    const epId = store.putItem({ ...rec, kind: 'ep', index: 0 });
    item.Path = `${ctx.serverUrl}/Videos/${epId}/stream?static=true`;
    item.Container = 'm3u8';
  }
  if (movie) {
    const stub = E.mediaSourceStub(rec.id, ctx, item.Name);
    item.Path = stub.Path;
    item.Container = 'm3u8';
    item.MediaSources = [stub];
  }
  return item;
}

// ---------- 源刷新 ----------
function refreshSources() {
  runtimes.clear();
  for (const g of allGroups()) {
    try { runtimeFor(g); } catch (e) { console.error('[source]', g.slug || '(default)', e.message); }
  }
}

refreshSources();

server.listen(PORT, HOST, () => {
  try { fs.writeFileSync(path.join(store.DATA, 'server.pid'), String(process.pid)); } catch {}
  try { updater.onServerReady({ dataDir: store.DATA, currentVersion: VERSION }); } catch {}
  console.log(`FWEmby listening on http://${HOST}:${PORT}  (Emby base: http://<ip>:${PORT}/emby)`);
  console.log(`panel password: ${cfg.panelPassword}`);
  for (const g of allGroups()) {
    console.log(`group ${g.slug ? '/' + g.slug : '/'} (${g.name}): libraries=${enabledLibraries(g).length}, users=${(g.users || []).length}, sources=${(g.sources || []).length}`);
  }
});

process.on('uncaughtException', (e) => console.error('[uncaught]', e));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.message));
