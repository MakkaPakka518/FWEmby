'use strict';
// Widget.storage（原实现为 UserDefaults，此处落盘 data/storage/<widgetId>.json）
// Widget.sharedCache（原实现为 App 全局共享缓存，此处落盘 data/cache.json，带 TTL 支持）
const fs = require('fs');
const path = require('path');

const DATA = process.env.FWEMBY_DATA || path.join(__dirname, '..', 'data');
const STORAGE_DIR = path.join(DATA, 'storage');
const CACHE_FILE = path.join(DATA, 'cache.json');

fs.mkdirSync(STORAGE_DIR, { recursive: true });

function safeName(id) {
  return String(id).replace(/[^\w.-]/g, '_');
}

function createStorage(widgetId) {
  const file = path.join(STORAGE_DIR, safeName(widgetId) + '.json');
  let mem = null;
  function read() {
    if (mem) return mem;
    try { mem = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { mem = {}; }
    return mem;
  }
  function flush() { fs.writeFileSync(file, JSON.stringify(read())); }
  return {
    get: (key) => (read()[key] === undefined ? null : read()[key]),
    set: (key, value) => { read()[key] = value; flush(); },
    remove: (key) => { delete read()[key]; flush(); },
    clear: () => { mem = {}; flush(); },
    keys: () => Object.keys(read()),
  };
}

let cache = null;
function readCache() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { cache = {}; }
  return cache;
}
function writeCache() { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache || {})); }

function createSharedCache() {
  return {
    get(namespace, key) {
      const ns = readCache()[namespace];
      if (!ns) return null;
      const entry = ns[key];
      if (!entry) return null;
      if (entry.expireAt && entry.expireAt < Date.now()) {
        delete ns[key]; writeCache(); return null;
      }
      return entry.value;
    },
    set(namespace, key, value, ttlSeconds) {
      const c = readCache();
      c[namespace] = c[namespace] || {};
      c[namespace][key] = {
        value,
        expireAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : 0,
      };
      writeCache();
    },
    remove(namespace, key) {
      const c = readCache();
      if (c[namespace]) { delete c[namespace][key]; writeCache(); }
    },
    keys(namespace) { return Object.keys(readCache()[namespace] || {}); },
    clear() { cache = {}; writeCache(); },
  };
}

module.exports = { createStorage, createSharedCache };