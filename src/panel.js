'use strict';
// 面板：分组管理、源管理、模块映射、账号、预览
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
  return !!(m && currentToken() && m[1] === currentToken());
}

function setCookie(res, value) {
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
}

const RESERVED_SLUGS = new Set(['panel', 'api', 'emby', 'system', 'users', 'items', 'shows', 'videos', 'sessions', 'search', 'genres', 'branding', 'library', 'devices', 'studios', 'persons', 'web', 'favicon.ico']);

async function handle(req, res, p, url, ctx) {
  const { cfg, store, send, readBody, baseUrl, VERSION, updater, allGroups, defaultGroup, groupBySlug, groupPath, runtimeFor, reloadRuntime, dropRuntime } = ctx;
  res.setHeader('Cache-Control', 'no-store');

  // 登录（面板密码全局共用）
  if (p === '/api/panel/login' && req.method === 'POST') {
    const body = await readBody(req);
    if (String(body.password || '') === String(cfg.panelPassword)) {
      panelToken = crypto.randomBytes(16).toString('hex');
      try { fs.writeFileSync(TOKEN_FILE, panelToken, { mode: 0o600 }); } catch {}
      setCookie(res, panelToken);
      return send(res, 200, { ok: true });
    }
    return send(res, 401, { error: '密码错误' });
  }
  if (p === '/api/panel/logout') { panelToken = null; try { fs.unlinkSync(TOKEN_FILE); } catch {} setCookie(res, ''); return send(res, 200, { ok: true }); }

  if (p === '/panel' || p === '/' || p.startsWith('/panel/')) {
    return send(res, 200, HTML, 'text/html; charset=utf-8');
  }

  if (!panelAuthed(req)) return send(res, 401, { error: 'unauthorized' });

  function pickGroup(body) {
    const slug = body && body.group !== undefined ? String(body.group) : (url.searchParams.get('group') || '');
    return groupBySlug(slug) || defaultGroup();
  }

  if (p === '/api/panel/state') {
    const groups = allGroups().map((g) => {
      const rt = runtimeFor(g);
      return {
        slug: g.slug || '',
        name: g.name || (g.slug || '默认分组'),
        serverName: g.serverName || 'FWEmby',
        serverId: g.serverId,
        path: groupPath(g) || '/',
        embyUrl: baseUrl(req) + groupPath(g) + '/emby',
        sources: g.sources || [],
        libraries: (g.libraries || []).map((l) => ({
          ...l, handler: handlerOf(l), viewId: store.viewId(l.key),
        })),
        users: (g.users || []).map((u) => ({ id: u.id, username: u.username })),
        widgets: rt.list().map((w) => ({
          id: w.id, metaId: w.metaId || w.id, title: w.title, version: w.version, file: w.file,
          modules: (w.modules || []).map((m) => ({
            id: m.id, title: m.title, type: m.type || null,
            functionName: m.functionName, params: (m.params || []).map((x) => ({ name: x.name, title: x.title, type: x.type, value: x.value, default: x.default })),
            cacheDuration: m.cacheDuration,
          })),
          search: w.search ? { functionName: w.search.functionName, title: w.search.title } : null,
        })),
      };
    });
    return send(res, 200, {
      version: VERSION,
      update: updater ? updater.publicSnapshot(store.DATA, VERSION) : null,
      groups,
    });
  }

  // ---------- 分组 ----------
  if (p === '/api/panel/groups' && req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (/^https?:\/\//i.test(name)) return send(res, 400, { error: '「分组名称」请填名称（如 瓜子），模块地址填到下方「添加 Forward 模块」' });
    const slug = String(body.slug || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(slug)) return send(res, 400, { error: '路径后缀只能用小写字母、数字、-、_（1-32 位）' });
    if (RESERVED_SLUGS.has(slug)) return send(res, 400, { error: '该路径后缀为保留路径' });
    if (groupBySlug(slug)) return send(res, 400, { error: '该路径后缀已存在' });
    const displayName = name || slug;
    const g = {
      slug, name: displayName,
      serverName: String(body.serverName || '').trim() || ('FWEmby · ' + displayName),
      serverId: crypto.randomBytes(8).toString('hex'),
      sources: [], libraries: [], users: [], createdAt: Date.now(),
    };
    allGroups().push(g);
    store.save();
    return send(res, 200, { ok: true, group: g });
  }
  if (p === '/api/panel/groups/update' && req.method === 'POST') {
    const body = await readBody(req);
    const g = groupBySlug(String(body.slug || ''));
    if (!g) return send(res, 404, { error: '分组不存在' });
    if (body.name !== undefined) {
      const n = String(body.name).trim();
      if (/^https?:\/\//i.test(n)) return send(res, 400, { error: '「分组名称」请填名称，不能填模块地址' });
      if (n) g.name = n;
    }
    if (body.serverName !== undefined) { const n = String(body.serverName).trim(); if (n) g.serverName = n; }
    store.save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/panel/groups' && req.method === 'DELETE') {
    const slug = url.searchParams.get('slug');
    if (slug === null || slug === '') return send(res, 400, { error: '默认分组不可删除' });
    const g = groupBySlug(slug);
    if (!g) return send(res, 404, { error: '分组不存在' });
    const idx = allGroups().findIndex((x) => x.slug === slug);
    if (idx >= 0) allGroups().splice(idx, 1);
    if (dropRuntime) dropRuntime(slug);
    store.save();
    return send(res, 200, { ok: true });
  }

  // ---------- 模块源（按分组独立） ----------
  if (p === '/api/panel/sources' && req.method === 'POST') {
    const body = await readBody(req, 8 * 1024 * 1024);
    const group = pickGroup(body);
    let content = body.content || '';
    let name = String(body.name || '');
    if (!content && body.url) {
      const r = await fetch(body.url, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
      if (!r.ok) return send(res, 502, { error: `下载失败 ${r.status}` });
      content = await r.text();
      if (!name) name = path.basename(new URL(body.url).pathname) || 'widget.js';
    }
    if (!content) return send(res, 400, { error: '缺少 content 或 url' });
    name = (name || 'widget').replace(/[^\w.-]/g, '_');
    if (!name.endsWith('.js')) name += '.js';
    const relFile = group.slug ? (group.slug + '/' + name) : name;
    const absFile = path.join(WIDGETS_DIR, relFile);
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    fs.writeFileSync(absFile, content);
    const old = (group.sources || []).find((s) => s.file === relFile);
    const rt = runtimeFor(group);
    const widOpt = old && old.widgetId ? old.widgetId : (group.slug ? ('grp:' + group.slug + ':' + name) : null);
    let widgetId;
    try {
      widgetId = widOpt ? rt.loadFile(absFile, { widgetId: widOpt }) : rt.loadFile(absFile);
    } catch (e) { return send(res, 400, { error: '加载失败: ' + e.message }); }
    const meta = rt.get(widgetId).meta;
    if (old && old.widgetId && old.widgetId !== widgetId) {
      group.libraries = (group.libraries || []).filter((l) => l.widgetId !== old.widgetId);
    }
    group.sources = (group.sources || []).filter((s) => s.file !== relFile);
    group.sources.push({
      file: relFile, widgetId, title: meta.title, version: meta.version,
      enabled: true, addedAt: Date.now(), group: group.slug || '',
    });
    // 自动把该 widget 的列表类模块登记为当前分组的库
    for (const m of meta.modules || []) {
      if (m.type === 'stream' || m.type === 'danmu' || m.type === 'subtitle') continue;
      const key = widgetId + '/' + m.id;
      if (!(group.libraries || []).some((l) => l.key === key)) {
        group.libraries.push({
          key, widgetId, moduleId: m.id, group: group.slug || '',
          name: `${meta.title} · ${m.title}`,
          collection: 'movies', enabled: true, params: {}, order: group.libraries.length,
        });
      }
    }
    store.save();
    reloadRuntime(group);
    return send(res, 200, { ok: true, widgetId, title: meta.title, group: group.slug || '' });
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

  // 更新库配置
  if (p === '/api/panel/libraries' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const lib = (group.libraries || []).find((l) => l.key === body.key);
    if (!lib) return send(res, 404, { error: 'library not found' });
    for (const k of ['name', 'collection', 'enabled', 'params', 'order']) {
      if (body[k] !== undefined) lib[k] = body[k];
    }
    store.save();
    return send(res, 200, { ok: true });
  }

  // 预览
  if (p === '/api/panel/preview' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const lib = (group.libraries || []).find((l) => l.key === body.key);
    if (!lib) return send(res, 404, { error: 'library not found' });
    const rt = runtimeFor(group);
    const w = rt.get(lib.widgetId);
    if (!w) return send(res, 400, { error: 'widget 未加载' });
    const mod = (w.meta.modules || []).find((m) => m.id === lib.moduleId);
    const params = { ...(lib.params || {}), ...(body.params || {}) };
    for (const pr of (mod && mod.params) || []) if (params[pr.name] === undefined && pr.value !== undefined) params[pr.name] = pr.value;
    if (body.page) params.page = body.page;
    try {
      const out = await rt.invoke(lib.widgetId, (mod && mod.functionName) || 'loadList', params, { timeout: 60000 });
      return send(res, 200, { elapsedMs: out.elapsedMs, count: Array.isArray(out.result) ? out.result.length : 0, items: (out.result || []).slice(0, 8) });
    } catch (e) {
      return send(res, 500, { error: e.message });
    }
  }

  // 账号（按分组独立）
  if (p === '/api/panel/users' && req.method === 'POST') {
    const body = await readBody(req);
    const group = pickGroup(body);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || password.length < 4) return send(res, 400, { error: '用户名必填，密码至少 4 位' });
    const u = store.addUser(username, password, group);
    return send(res, 200, { ok: true, id: u.id, username: u.username, group: group.slug || '' });
  }
  if (p === '/api/panel/users' && req.method === 'DELETE') {
    const group = pickGroup({});
    const id = url.searchParams.get('id');
    group.users = (group.users || []).filter((u) => u.id !== id);
    store.save();
    return send(res, 200, { ok: true });
  }

  // 在线更新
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

  // 修改面板密码
  if (p === '/api/panel/password' && req.method === 'POST') {
    const body = await readBody(req);
    if (String(body.old || '') !== String(cfg.panelPassword)) return send(res, 401, { error: '原密码错误' });
    if (String(body.new || '').length < 6) return send(res, 400, { error: '新密码至少 6 位' });
    cfg.panelPassword = String(body.new);
    store.save();
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'no route' });
}

function handlerOf(lib) {
  return lib.moduleId;
}

// ---------- 前端 ----------
const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FWEmby 面板</title>
<style>
:root{--bg:#0e1116;--card:#161b22;--line:#242c36;--fg:#e6edf3;--dim:#8b949e;--acc:#3fb950;--blue:#58a6ff;--red:#f85149}
*{box-sizing:border-box}
html,body{max-width:100%;overflow-x:hidden}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-text-size-adjust:100%}
.wrap{width:100%;max-width:1080px;margin:0 auto;padding:18px 18px calc(28px + env(safe-area-inset-bottom))}
h1{font-size:19px;margin:0 0 4px}h2{font-size:15px;margin:0 0 12px;color:var(--blue)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:14px;min-width:0}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;min-width:0}
input,select,textarea,button{font:inherit;color:var(--fg);background:#0d1117;border:1px solid var(--line);border-radius:8px;padding:8px 10px;max-width:100%;min-width:0}
textarea{width:100%;min-height:90px;font-family:ui-monospace,Menlo,monospace;font-size:12px}
button{cursor:pointer;background:#1f6feb;border-color:#1f6feb;flex-shrink:0}
button.ghost{background:transparent;border-color:var(--line)}
button.danger{background:transparent;border-color:#5a1f1f;color:var(--red)}
button:active{transform:scale(.98)}
table{width:100%;border-collapse:collapse}
td,th{padding:7px 6px;border-bottom:1px solid var(--line);text-align:left;font-size:13px}
th{color:var(--dim);font-weight:500}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px;color:var(--dim);word-break:break-all}
.tag{display:inline-block;padding:2px 7px;border-radius:99px;border:1px solid var(--line);font-size:11px;color:var(--dim)}
.ok{color:var(--acc)}.err{color:var(--red)}
#login{max-width:340px;margin:12vh auto}
.hint{color:var(--dim);font-size:12px}
pre{background:#0d1117;border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto;max-height:280px;font-size:12px}
.group-list{display:flex;flex-direction:column;gap:8px}
.group-item{border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:#0d1117;display:flex;gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap;min-width:0}
.group-item.active{border-color:var(--blue)}
.group-item .gmeta{min-width:0;flex:1}
.group-item .gtitle{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.lib-list{display:flex;flex-direction:column;gap:10px}
.lib-item{border:1px solid var(--line);border-radius:10px;padding:12px;background:#0d1117;min-width:0}
.lib-top{display:flex;gap:8px;align-items:center;margin-bottom:8px}
.lib-top .lname{flex:1;min-width:0;width:auto}
.lib-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr);gap:8px;margin-bottom:8px}
.lib-item label{display:block;font-size:11px;color:var(--dim);margin-bottom:3px}
.lib-item select,.lib-item .lparam{width:100%}
.lib-item .lparam{margin-top:0}
.lib-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:8px}
.lib-enable{display:flex!important;align-items:center;gap:6px;font-size:12px;color:var(--dim);margin:0!important}
.lib-enable input{width:18px;height:18px;padding:0}
.spinner{width:16px;height:16px;border:2px solid rgba(88,166,255,.25);border-top-color:var(--blue);border-radius:50%;display:inline-block;animation:spin .8s linear infinite;flex:0 0 auto}
@keyframes spin{to{transform:rotate(360deg)}}
.upd-track{height:8px;background:#0d1117;border:1px solid var(--line);border-radius:99px;overflow:hidden}
.upd-fill{height:100%;width:0;background:var(--blue);transition:width .45s ease}
.upd-fill.running{background:linear-gradient(90deg,var(--blue),#79c0ff,var(--blue));background-size:200% 100%;animation:updflow 1.3s linear infinite}
@keyframes updflow{to{background-position:-200% 0}}
.upd-done{width:16px;height:16px;border-radius:50%;background:var(--acc);display:inline-block;flex:0 0 auto;color:#0d1117;font-size:11px;line-height:16px;text-align:center;font-weight:700}
.upd-fail{width:16px;height:16px;border-radius:50%;background:var(--red);display:inline-block;flex:0 0 auto;color:#fff;font-size:11px;line-height:16px;text-align:center;font-weight:700}
@media(max-width:600px){
 .wrap{padding:12px 12px calc(22px + env(safe-area-inset-bottom))}
 .card{padding:14px;margin-bottom:12px}
 .row{gap:8px}
 .row>input,.row>select{flex:1 1 100%!important;width:100%}
 .row>button{flex:1 1 auto}
 #login{max-width:100%;margin:10vh auto 0;padding:0 4px}
 #login .row>input{flex:1 1 0!important;width:auto}
 #login .row>button{flex:0 0 auto}
 .lib-grid{grid-template-columns:1fr}
 table{font-size:12px}
 td,th{padding:7px 4px}
}
</style></head><body>
<div class="wrap">
<div id="login" style="display:none"><div class="card"><h1>FWEmby</h1>
<p class="hint">输入面板管理密码（服务端启动日志里有）</p>
<div class="row"><input id="pw" type="password" placeholder="面板密码" style="flex:1"><button onclick="login()">进入</button></div>
<div id="loginmsg" class="err" style="margin-top:8px"></div></div></div>

<div id="app" style="display:none">
<div class="row" style="justify-content:space-between"><div><h1>FWEmby</h1>
<div class="hint">把 Forward 资源模块伪装成 Emby，支持多分组多服务器，数据互不共享</div></div>
<button class="ghost" onclick="logout()">退出</button></div>

<div class="card"><h2>Emby 分组（多服务器）</h2>
<div id="groups" class="group-list"></div>
<div class="hint" style="margin-top:8px">每个分组有独立的访问路径、模块、库映射、账号和观看数据；默认分组路径为 /。</div>
<div class="row" style="margin-top:10px"><input id="gname" placeholder="分组名称，如 瓜子">
<input id="gslug" placeholder="路径后缀，如 maka"><button onclick="addGroup()">创建分组</button></div>
<div id="gmsg" class="hint"></div></div>

<div class="card"><h2>连接信息</h2>
<div id="conn"></div></div>

<div class="card"><h2>版本与在线更新</h2>
<div class="row"><div>当前版本 <b id="curver"></b></div><div class="hint" id="updmsg"></div></div>
<div class="row" style="margin-top:10px"><button class="ghost" onclick="checkUpdate()">检查更新</button>
<button onclick="startUpdate()" id="updbtn" style="display:none">立即更新</button></div>
<div id="updbar" style="display:none;margin-top:10px">
 <div class="row" style="justify-content:space-between;flex-wrap:nowrap;gap:8px">
  <div class="row" style="gap:8px;flex-wrap:nowrap;min-width:0"><span id="updspin" class="spinner"></span><b id="updphase">正在更新</b></div>
  <span id="updpercent" class="mono" style="flex:0 0 auto">0%</span></div>
 <div class="upd-track" style="margin-top:8px"><div id="updfill" class="upd-fill"></div></div>
 <div class="hint" id="updsub" style="margin-top:6px"></div>
 <pre id="updlog" style="display:none"></pre>
 <div class="hint" style="margin-top:8px">更新在后台独立助手进程里执行：下载 → 校验 → 备份 → 替换 → 重启 → 健康检查，失败自动回滚。点击后可以离开或关闭页面，回来打开面板会自动显示进度。</div></div>
</div>

<div class="card" id="addmodule"><h2>添加 Forward 模块</h2>
<div class="hint" style="margin-bottom:8px">当前添加到分组：<b id="curgroup"></b></div>
<div class="row"><input id="srcUrl" placeholder="模块 JS 地址 https://..." style="flex:1">
<button onclick="addSourceUrl()">从 URL 添加</button></div>
<div style="height:8px"></div>
<div class="row"><input id="srcName" placeholder="文件名（可选）" style="flex:1">
<button class="ghost" onclick="document.getElementById('srcFile').click()">选择本地 .js</button>
<input id="srcFile" type="file" accept=".js" style="display:none" onchange="addSourceFile(this)"></div>
<div style="height:8px"></div>
<textarea id="srcPaste" placeholder="或直接粘贴模块 JS 源码（WidgetMetadata = {...}）"></textarea>
<div class="row" style="margin-top:8px"><button onclick="addSourcePaste()">粘贴添加</button></div>
<div id="srcMsg" class="hint"></div>
</div>

<div class="card"><h2>已加载模块</h2><div id="widgets"></div></div>

<div class="card"><h2>库映射（每个模块 = 一个 Emby 库）</h2>
<div id="libs" class="lib-list"></div>
<div class="hint" style="margin-top:8px">点「预览」可实测该模块是否能出数据；参数是该模块的默认参数（JSON），改动即时保存。</div></div>

<div class="card"><h2>Emby 账号</h2>
<table><thead><tr><th>用户名</th><th>ID</th><th></th></tr></thead><tbody id="users"></tbody></table>
<div class="row" style="margin-top:10px"><input id="nu" placeholder="用户名"><input id="np" type="password" placeholder="密码">
<button onclick="addUser()">创建</button></div>
<div id="userMsg" class="hint"></div></div>

<div class="card"><h2>面板密码</h2>
<div class="row"><input id="op" type="password" placeholder="原密码"><input id="nwp" type="password" placeholder="新密码">
<button class="ghost" onclick="changePw()">修改</button></div><div id="pwMsg" class="hint"></div></div>
</div></div>

<script>
const $=s=>document.querySelector(s);
const api=async(path,opt)=>{const init=opt&&opt.body?{method:opt.method||'POST',headers:{'content-type':'application/json'},body:JSON.stringify(opt.body)}:{...(opt||{})};init.cache='no-store';init.credentials='same-origin';
 const r=await fetch(path,init);
 const j=await r.json().catch(()=>({})); if(!r.ok) throw new Error(j.error||j.ErrorMessage||r.status); return j;};
let S={};
let G=localStorage.getItem('fw_group')||'';
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
function curGroup(){return (S.groups||[]).find(g=>g.slug===G)||(S.groups||[])[0]||{slug:'',libraries:[],sources:[],users:[],widgets:[],name:'默认分组',path:'/',embyUrl:''}}
async function login(){try{await api('/api/panel/login',{body:{password:$('#pw').value}});await boot();}catch(e){$('#loginmsg').textContent=e.message}}
async function logout(){await api('/api/panel/logout',{method:'POST'});location.reload()}
async function boot(){
 try{S=await api('/api/panel/state');}catch(e){$('#login').style.display='block';return}
 if(!(S.groups||[]).some(g=>g.slug===G)){G=((S.groups||[]).find(g=>!g.slug)||(S.groups||[])[0]||{slug:''}).slug||'';localStorage.setItem('fw_group',G);}
 const cg=curGroup();
 $('#login').style.display='none';$('#app').style.display='block';
 renderUpdate(S.update);
 $('#groups').innerHTML=(S.groups||[]).map(g=>'<div class="group-item'+(g.slug===G?' active':'')+'"><div class="gmeta"><div class="gtitle"><b>'+esc(g.name)+'</b><span class="tag">'+esc(g.path)+'</span></div>'+
  '<div class="mono">'+esc(g.embyUrl)+'</div></div><div class="row">'+
  '<button class="ghost" onclick="switchGroup(\\''+esc(g.slug)+'\\')">'+(g.slug===G?'当前管理':'切换管理')+'</button>'+
  '<button class="ghost" onclick="renameGroup(\\''+esc(g.slug)+'\\')">改名</button>'+
  (g.slug?'<button class="danger" onclick="delGroup(\\''+esc(g.slug)+'\\')">删除</button>':'')+'</div></div>').join('');
 $('#conn').innerHTML='<div class="mono">分组：'+esc(cg.name)+'（路径 '+esc(cg.path)+'）</div>'+
  '<div class="mono" style="margin-top:4px">服务器地址（Emby）：'+esc(cg.embyUrl)+'</div>'+
  '<div class="hint" style="margin-top:6px">播放器里选「Emby / 媒体服务器」，填上面地址，用下方该分组的账号登录。版本 '+esc(S.version)+'</div>'+
  (!(cg.widgets||[]).length?'<div class="hint" style="margin-top:8px;color:var(--red)">当前分组还没有添加模块，播放器会显示「没有内容」。请先在下方「添加 Forward 模块」为这个分组添加模块。</div>':'');
 $('#curgroup').textContent=cg.name+'（'+cg.path+'）';
 $('#widgets').innerHTML=(cg.widgets||[]).map(w=>'<div style="margin-bottom:8px"><b>'+esc(w.title)+'</b> <span class="tag">'+esc(w.metaId||w.id)+'</span> <span class="tag">v'+esc(w.version)+'</span>'+
  '<div class="mono" style="margin-top:4px">'+ (w.modules||[]).map(m=>esc(m.id)+(m.type?' ('+esc(m.type)+')':'')).join('、') +'</div></div>').join('')||'<div class="hint">当前分组还没有模块，先在上面添加</div>';
 $('#libs').innerHTML=(cg.libraries||[]).map(l=>'<div class="lib-item">'+
  '<div class="lib-top"><input class="lname" value="'+esc(l.name)+'" placeholder="库名" onchange="setLib(\\''+l.key+'\\',{name:this.value})">'+
  '<button class="ghost" onclick="preview(\\''+l.key+'\\')">预览</button></div>'+
  '<div class="lib-grid"><div><label>模块</label><div class="mono" style="padding:8px 0">'+esc(l.moduleId)+'</div></div>'+
  '<div><label>类型</label><select onchange="setLib(\\''+l.key+'\\',{collection:this.value})">'+
   ['movies','tvshows','mixed'].map(c=>'<option value="'+c+'"'+(l.collection===c?' selected':'')+'>'+c+'</option>').join('')+'</select></div></div>'+
  '<div><label>参数（JSON）</label><input class="lparam" value="'+esc(JSON.stringify(l.params||{}))+'" onchange="setLib(\\''+l.key+'\\',{params:this.value})"></div>'+
  '<div class="lib-foot"><label class="lib-enable"><input type="checkbox" '+(l.enabled!==false?'checked':'')+' onchange="setLib(\\''+l.key+'\\',{enabled:this.checked})"> 启用</label>'+
  '<span class="hint">改动即时保存</span></div></div>').join('')||'<div class="hint">当前分组还没有库映射，先在上面添加模块</div>';
 $('#users').innerHTML=(cg.users||[]).map(u=>'<tr><td>'+esc(u.username)+'</td><td class="mono">'+esc(u.id)+'</td>'+
  '<td><button class="danger" onclick="delUser(\\''+u.id+'\\')">删除</button></td></tr>').join('')||'<tr><td colspan="3" class="hint">当前分组还没有账号，创建一个给播放器用</td></tr>';
 const s=(cg.sources||[]).map(x=>'<span class="tag" style="margin-right:6px">'+esc(x.file)+' <a href="#" onclick="delSource(\\''+esc(x.file)+'\\');return false" style="color:var(--red)">×</a></span>').join('');
 $('#srcMsg').innerHTML=s;
 $('#userMsg').textContent='';
}
async function switchGroup(slug){G=slug;localStorage.setItem('fw_group',G);await boot()}
async function renameGroup(slug){const g=(S.groups||[]).find(x=>x.slug===slug);const v=prompt('修改分组名称（例如：瓜子）',g?g.name:'');if(v===null)return;try{await api('/api/panel/groups/update',{body:{slug,name:v}});await boot()}catch(e){alert(e.message)}}
async function addGroup(){try{const r=await api('/api/panel/groups',{body:{name:$('#gname').value,slug:$('#gslug').value}});$('#gname').value='';$('#gslug').value='';G=r.group.slug;localStorage.setItem('fw_group',G);await boot();$('#gmsg').textContent='已创建分组 /'+r.group.slug+'，请继续在下方「添加 Forward 模块」为它添加模块';const el=document.getElementById('addmodule');if(el)el.scrollIntoView({behavior:'smooth',block:'start'})}catch(e){$('#gmsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}}
async function delGroup(slug){if(!confirm('删除分组 /'+slug+'？该分组的模块/库/账号/观看数据配置将被移除。'))return;try{await api('/api/panel/groups?slug='+encodeURIComponent(slug),{method:'DELETE'});if(G===slug){G='';localStorage.setItem('fw_group','')}await boot()}catch(e){alert(e.message)}}
async function addSourceUrl(){const u=$('#srcUrl').value.trim();if(!u)return;$('#srcMsg').textContent='下载中…';
 try{const r=await api('/api/panel/sources',{body:{group:G,url:u}});$('#srcMsg').textContent='已添加 '+r.title;boot()}catch(e){$('#srcMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}}
function addSourceFile(inp){const f=inp.files[0];if(!f)return;const rd=new FileReader();
 rd.onload=async()=>{try{const r=await api('/api/panel/sources',{body:{group:G,name:f.name,content:rd.result}});$('#srcMsg').textContent='已添加 '+r.title;boot()}catch(e){$('#srcMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};rd.readAsText(f)}
async function addSourcePaste(){const c=$('#srcPaste').value.trim();if(!c)return;
 try{const r=await api('/api/panel/sources',{body:{group:G,name:$('#srcName').value||'pasted',content:c}});$('#srcMsg').textContent='已添加 '+r.title;$('#srcPaste').value='';boot()}catch(e){$('#srcMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}}
async function delSource(f){if(!confirm('从当前分组删除模块 '+f+' ?'))return;await api('/api/panel/sources?group='+encodeURIComponent(G)+'&file='+encodeURIComponent(f),{method:'DELETE'});boot()}
async function setLib(key,patch){try{await api('/api/panel/libraries',{body:{group:G,key,...patch}});S=await api('/api/panel/state');await boot()}catch(e){alert(e.message)}}
async function preview(key){try{const r=await api('/api/panel/preview',{body:{group:G,key,page:1}});alert('耗时 '+r.elapsedMs+'ms，共 '+r.count+' 条\\n\\n'+JSON.stringify(r.items.slice(0,3),null,1).slice(0,1200))}catch(e){alert('失败: '+e.message)}}
async function addUser(){try{const r=await api('/api/panel/users',{body:{group:G,username:$('#nu').value,password:$('#np').value}});$('#userMsg').textContent='已创建 '+r.username;boot()}catch(e){$('#userMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}}
async function delUser(id){if(!confirm('删除该账号?'))return;await api('/api/panel/users?group='+encodeURIComponent(G)+'&id='+id,{method:'DELETE'});boot()}
async function changePw(){try{await api('/api/panel/password',{body:{old:$('#op').value,new:$('#nwp').value}});$('#pwMsg').textContent='已修改'}catch(e){$('#pwMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}}
let updTimer=null, updReloaded=false, updWasRunning=false;
function setUpdIcon(mode){
 const sp=$('#updspin'); if(!sp)return;
 if(mode==='running'){sp.className='spinner';sp.textContent='';}
 else if(mode==='success'){sp.className='upd-done';sp.textContent='✓';}
 else if(mode==='fail'){sp.className='upd-fail';sp.textContent='!';}
}
function renderUpdate(u){
 if(!u)return;
 $('#curver').textContent=u.current+(u.remote?' → '+u.remote:'');
 if(u.running){
   updWasRunning=true;
   $('#updbar').style.display='block';$('#updbtn').style.display='none';
   setUpdIcon('running');$('#updfill').classList.add('running');
   const pct=Number(u.percent||0)||0;
   $('#updfill').style.width=Math.max(2,pct)+'%';
   $('#updpercent').textContent=pct+'%';
   $('#updphase').textContent=(u.phase||'准备')+' 进行中';
   $('#updsub').textContent=(u.message||'正在更新…')+'　后台执行中，可离开页面';
   if(u.log&&u.log.length){$('#updlog').style.display='block';$('#updlog').textContent=u.log.slice(-12).join('\\n');}
   if(!updTimer)updTimer=setInterval(pollUpdate,1200);
 }else{
   if(updTimer){clearInterval(updTimer);updTimer=null;}
   if(u.status==='success'||u.status==='done'){
     $('#updbar').style.display='block';$('#updbtn').style.display='none';
     setUpdIcon('success');$('#updfill').classList.remove('running');$('#updfill').style.width='100%';
     $('#updpercent').textContent='100%';$('#updphase').textContent='更新完成';
     $('#updsub').innerHTML='<span class="ok">'+esc(u.message||('已更新到 '+(u.resultVersion||'')))+'</span>';
     if(u.log&&u.log.length){$('#updlog').style.display='block';$('#updlog').textContent=u.log.slice(-8).join('\\n');}
     if(!updReloaded&&updWasRunning){updReloaded=true;setTimeout(()=>location.reload(),1800);}
   }else if(u.status==='failed'){
     updWasRunning=false;
     $('#updbar').style.display='block';$('#updbtn').style.display=u.hasUpdate?'inline-block':'none';
     setUpdIcon('fail');$('#updfill').classList.remove('running');
     $('#updphase').textContent='更新失败';
     $('#updsub').innerHTML='<span class="err">'+esc(u.message||'更新失败')+'</span>';
     if(u.log&&u.log.length){$('#updlog').style.display='block';$('#updlog').textContent=u.log.slice(-10).join('\\n');}
   }else{
     $('#updbar').style.display='none';
     $('#updbtn').style.display=u.hasUpdate?'inline-block':'none';
   }
   if(u.status!=='success'&&u.status!=='done'&&u.status!=='failed') $('#updmsg').textContent=u.hasUpdate?('发现新版本 v'+u.remote+'，可更新'):(u.remote?'已是最新':'');
 }
}
async function pollUpdate(){
 try{
   const u=await api('/api/panel/update/status');renderUpdate(u);
 }catch(e){
   $('#updbar').style.display='block';$('#updbtn').style.display='none';
   setUpdIcon('running');$('#updfill').classList.add('running');
   $('#updphase').textContent='服务重启中';
   $('#updsub').textContent='正在等待新版本启动，页面会自动重连…';
   if(!updTimer)updTimer=setInterval(pollUpdate,1200);
 }
}
let updChecking=false;
async function checkUpdate(){
 if(updChecking)return;updChecking=true;
 const btn=document.querySelector('button[onclick="checkUpdate()"]');
 const old=btn?btn.textContent:'';
 if(btn){btn.disabled=true;btn.textContent='检查中…';}
 $('#updmsg').textContent='检查中…';
 try{const u=await api('/api/panel/update/check',{body:{}});renderUpdate(u);$('#updmsg').textContent=u.hasUpdate?('发现新版本 v'+u.remote+'，可更新'):'已是最新'}
 catch(e){$('#updmsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}
 finally{updChecking=false;if(btn){btn.disabled=false;btn.textContent=old||'检查更新';}}
}
async function startUpdate(){
 if(!confirm('立即更新并重启服务？正在播放的会话会断开。'))return;
 try{
   await api('/api/panel/update/start',{body:{}});
   updWasRunning=true;
   $('#updbtn').style.display='none';$('#updbar').style.display='block';
   setUpdIcon('running');$('#updfill').classList.add('running');
   $('#updphase').textContent='正在启动更新';$('#updpercent').textContent='1%';
   $('#updsub').textContent='更新助手已在后台启动，可以离开此页面。';
   pollUpdate();
 }catch(e){alert(e.message)}
}
boot();
setTimeout(()=>{if(S&&S.update)renderUpdate(S.update)},300);
</script></body></html>`;

module.exports = { handle, panelAuthed };
