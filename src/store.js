'use strict';
// 轻量持久化：config.json + items 索引 + 会话
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA = process.env.FWEMBY_DATA || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(path.join(DATA, 'items'), { recursive: true });

const CONFIG_FILE = path.join(DATA, 'config.json');
const SESSION_FILE = path.join(DATA, 'sessions.json');
const ITEMS_DIR = path.join(DATA, 'items');

const DEFAULTS = {
  serverName: 'FWEmby',
  serverId: crypto.randomBytes(8).toString('hex'),
  panelPassword: '',          // 首次运行时由 env FWEMBY_PANEL_PASSWORD 或随机生成
  groups: [],                 // [{ slug, name, serverName, serverId, sources, libraries, users, createdAt }]
  settings: { imageCache: true, defaultLimit: 100, debug: false },
};

let config = null;

function load() {
  if (config) return config;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  config = { ...DEFAULTS, ...raw };
  let changed = false;
  // 旧版单服务器配置迁移为默认分组（路径仍为 / 与 /emby，保持兼容）
  if (!Array.isArray(config.groups) || !config.groups.length) {
    config.groups = [{
      slug: '',
      name: '默认分组',
      serverName: raw.serverName || config.serverName || 'FWEmby',
      serverId: raw.serverId || config.serverId || crypto.randomBytes(8).toString('hex'),
      sources: Array.isArray(raw.sources) ? raw.sources : [],
      libraries: Array.isArray(raw.libraries) ? raw.libraries : [],
      users: Array.isArray(raw.users) ? raw.users : [],
      createdAt: Date.now(),
    }];
    delete config.sources; delete config.libraries; delete config.users;
    changed = true;
  }
  if (!config.groups.some((g) => (g.slug || '') === '')) {
    config.groups.unshift({ slug: '', name: '默认分组', serverName: config.serverName || 'FWEmby', serverId: config.serverId || crypto.randomBytes(8).toString('hex'), sources: [], libraries: [], users: [], createdAt: Date.now() });
    changed = true;
  }
  for (const g of config.groups) {
    if (g.slug === undefined) g.slug = '';
    if (!g.name) g.name = g.slug || '默认分组';
    if (!g.serverName) g.serverName = config.serverName || 'FWEmby';
    if (!g.serverId) g.serverId = crypto.randomBytes(8).toString('hex');
    if (!Array.isArray(g.sources)) g.sources = [];
    if (!Array.isArray(g.libraries)) g.libraries = [];
    if (!Array.isArray(g.users)) g.users = [];
    for (const s of g.sources) if (s.group === undefined) s.group = g.slug;
    for (const l of g.libraries) if (l.group === undefined) l.group = g.slug;
  }
  if (!config.panelPassword) {
    config.panelPassword = process.env.FWEMBY_PANEL_PASSWORD || crypto.randomBytes(9).toString('base64url');
    changed = true;
  }
  if (changed) save();
  return config;
}

function save() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
}

// ---------- 密码 ----------
function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(password), s, 32).toString('hex');
  return { salt: s, hash: h };
}

function verifyPassword(password, salt, hash) {
  if (!salt || !hash) return false;
  const h = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
}

function targetUsers(group) {
  const c = load();
  if (group && typeof group === 'object') return group;
  if (typeof group === 'string') {
    const g = (c.groups || []).find((x) => (x.slug || '') === group);
    if (g) return g;
  }
  const g = (c.groups || []).find((x) => (x.slug || '') === '') || (c.groups || [])[0];
  if (g) return g;
  return c;
}

function addUser(username, password, group) {
  const target = targetUsers(group);
  const { salt, hash } = hashPassword(password);
  const user = { id: crypto.randomBytes(6).toString('hex'), username, salt, hash, createdAt: Date.now() };
  target.users = (target.users || []).filter((u) => u.username !== username).concat(user);
  save();
  return user;
}

function verifyUser(username, password, group) {
  const target = targetUsers(group);
  const u = (target.users || []).find((x) => x.username.toLowerCase() === String(username || '').toLowerCase());
  if (!u || !verifyPassword(password, u.salt, u.hash)) return null;
  return u;
}

// ---------- 会话 ----------
let sessions = null;
function loadSessions() {
  if (sessions) return sessions;
  try { sessions = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); } catch { sessions = {}; }
  return sessions;
}
function saveSessions() { fs.writeFileSync(SESSION_FILE, JSON.stringify(sessions || {}), { mode: 0o600 }); }

function createSession(user, groupSlug) {
  const s = loadSessions();
  const token = crypto.randomBytes(24).toString('hex');
  s[token] = { userId: user.id, username: user.username, group: groupSlug || '', createdAt: Date.now() };
  saveSessions();
  return token;
}
function sessionUser(token, groupSlug) {
  if (!token) return null;
  const s = loadSessions();
  const e = s[token];
  if (!e) return null;
  if ((e.group || '') !== (groupSlug || '')) return null;
  const c = load();
  const g = (c.groups || []).find((x) => (x.slug || '') === (groupSlug || ''));
  const users = g ? (g.users || []) : (c.users || []);
  return users.find((u) => u.id === e.userId) || null;
}

// ---------- Item 索引（无状态 ID -> 还原所需信息） ----------
function itemKey(moduleKey, link, kind, index) {
  return [moduleKey, link, kind || 'item', index === undefined ? '' : index].join('\u0001');
}

function putItem(record) {
  const key = itemKey(record.moduleKey, record.link, record.kind, record.index);
  const id = 'fw' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 24);
  const file = path.join(ITEMS_DIR, id + '.json');
  try { fs.writeFileSync(file, JSON.stringify({ ...record, id, at: Date.now() })); } catch {}
  return id;
}

function getItem(id) {
  if (!/^fw[0-9a-f]{24}$/.test(id || '')) return null;
  try { return JSON.parse(fs.readFileSync(path.join(ITEMS_DIR, id + '.json'), 'utf8')); } catch { return null; }
}

// 库视图 ID
function viewId(moduleKey) {
  return 'fwv' + crypto.createHash('sha1').update(moduleKey).digest('hex').slice(0, 20);
}

function listFiles() {
  return fs.readdirSync(ITEMS_DIR);
}

module.exports = {
  DATA, load, save, hashPassword, verifyPassword, addUser, verifyUser,
  createSession, sessionUser, putItem, getItem, viewId, itemKey, listFiles,
};