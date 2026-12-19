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
  sources: [],                // [{ file, widgetId, title, version, enabled }]
  libraries: [],              // [{ key, widgetId, moduleId, name, collection, enabled, params, order }]
  users: [],                  // [{ id, username, salt, hash }]
  settings: { imageCache: true, defaultLimit: 100, debug: false },
};

let config = null;

function load() {
  if (config) return config;
  try {
    config = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    config = { ...DEFAULTS };
  }
  if (!config.panelPassword) {
    config.panelPassword = process.env.FWEMBY_PANEL_PASSWORD || crypto.randomBytes(9).toString('base64url');
    save();
  }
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

function addUser(username, password) {
  const c = load();
  const { salt, hash } = hashPassword(password);
  const user = { id: crypto.randomBytes(6).toString('hex'), username, salt, hash, createdAt: Date.now() };
  c.users = (c.users || []).filter((u) => u.username !== username).concat(user);
  save();
  return user;
}

function verifyUser(username, password) {
  const c = load();
  const u = (c.users || []).find((x) => x.username.toLowerCase() === String(username || '').toLowerCase());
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

function createSession(user) {
  const s = loadSessions();
  const token = crypto.randomBytes(24).toString('hex');
  s[token] = { userId: user.id, username: user.username, createdAt: Date.now() };
  saveSessions();
  return token;
}
function sessionUser(token) {
  if (!token) return null;
  const s = loadSessions();
  const e = s[token];
  if (!e) return null;
  const c = load();
  return (c.users || []).find((u) => u.id === e.userId) || null;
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