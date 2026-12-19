'use strict';
// ForwardWidget 运行时复刻核心：沙箱执行 widget JS，暴露 WidgetMetadata 与 handler
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { createHttpBridge } = require('./http');
const { createTmdbBridge } = require('./tmdb');
const { createStorage, createSharedCache } = require('./storage');

const ROOT = path.join(__dirname, '..');
const CHEERIO_SRC = fs.readFileSync(path.join(ROOT, 'lib', 'cheerio.js'), 'utf8');
const DEFAULT_TIMEOUT = Number(process.env.FW_TIMEOUT_MS || 45000);

// ---------- 加密模块（FWENC1） ----------
// 官方：加密文件以 FWENC1 开头，App 内自动解密。此处支持：
//   a) 明文直通
//   b) FWENC1 容器 + FW_ENC_KEY 环境变量（AES-256-GCM，salt/iv/tag 前置）
function decryptIfNeeded(src) {
  if (!src.startsWith('FWENC1')) return src;
  const keyMaterial = process.env.FW_ENC_KEY;
  if (!keyMaterial) throw new Error('模块已加密（FWENC1），需设置 FW_ENC_KEY 才能解密');
  const body = Buffer.from(src.slice(6).replace(/\s+/g, ''), 'base64');
  const salt = body.subarray(0, 16);
  const iv = body.subarray(16, 28);
  const tag = body.subarray(28, 44);
  const ct = body.subarray(44);
  const key = crypto.pbkdf2Sync(keyMaterial, salt, 100000, 32, 'sha256');
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

// ---------- 沙箱 ----------
function makeConsole(sink) {
  const push = (level) => (...args) => {
    const line = args.map((a) => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ');
    sink.push({ level, line, at: Date.now() });
  };
  return { log: push('info'), info: push('info'), debug: push('debug'), warn: push('warn'), error: push('error') };
}

function invokeWithTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`处理超时(${ms}ms): ${label}`)), ms).unref()),
  ]);
}

class WidgetRuntime {
  constructor(options = {}) {
    this.widgets = new Map(); // widgetId -> { meta, ctx, source, file, loadedAt, logs }
    this.logs = [];
    this.sharedCache = createSharedCache();
    this.cheerioCtx = vm.createContext({});
    vm.runInContext(CHEERIO_SRC, this.cheerioCtx);
    this.cheerio = this.cheerioCtx.cheerio;
    this.options = options;
    if (options.widgetDir) this.loadDir(options.widgetDir);
  }

  loadDir(dir) {
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.js')) continue;
      try {
        const id = this.loadFile(path.join(dir, f));
        out.push(id);
      } catch (e) {
        this.logs.push({ level: 'error', line: `加载 ${f} 失败: ${e.message}`, at: Date.now() });
      }
    }
    return out;
  }

  loadFile(file, opts = {}) {
    return this.loadSource(fs.readFileSync(file, 'utf8'), { file, ...opts });
  }

  loadSource(rawSrc, meta = {}) {
    const src = decryptIfNeeded(rawSrc);
    const logs = [];
    const ctx = vm.createContext({});

    const base = {
      console: makeConsole(logs),
      URL, URLSearchParams,
      TextEncoder, TextDecoder,
      atob, btoa,
      setTimeout, clearTimeout, setInterval, clearInterval,
      queueMicrotask,
      AbortController, AbortSignal,
      crypto: {
        randomUUID: () => crypto.randomUUID(),
        getRandomValues: (arr) => crypto.getRandomValues(arr),
        createHash: (alg) => crypto.createHash(alg || 'sha256'),
      },
      structuredClone,
      cheerio: this.cheerio,           // 部分脚本直接用全局 cheerio
      fetch: (url, opts) => createHttpBridge().get(String(url), opts || {}).then((r) => r.data),
      WidgetMetadata: undefined,
    };
    Object.assign(ctx, base);

    const widgetId = meta.widgetId || meta.file || 'widget:' + crypto.randomUUID();
    const Widget = {
      http: createHttpBridge(),
      tmdb: createTmdbBridge(),
      storage: createStorage(widgetId),
      sharedCache: {
        get: (ns, k) => this.sharedCache.get(ns, k),
        set: (ns, k, v) => this.sharedCache.set(ns, k, v),
        remove: (ns, k) => this.sharedCache.remove(ns, k),
        keys: (ns) => this.sharedCache.keys(ns),
      },
      html: {
        load: (html) => this.cheerio.load(String(html)),
        // 类原生两步式 API 的兼容实现
        dom: null,
      },
      utils: {
        stringify: (v) => { try { return JSON.stringify(v, null, 2); } catch { return '[Object]'; } },
      },
      // 桥接方法同步/异步兼容层（部分第三方脚本会调用）
      callSync: (name, params) => ({ name, params }),
      callAsync: async () => { throw new Error('callAsync 未在该运行时实现'); },
      version: '1.3.19',
    };
    // Widget.dom：parse/select
    Widget.dom = {
      parse(html) { return 'dom:' + crypto.randomBytes(4).toString('hex'); },
      select() { return []; },
    };
    ctx.Widget = Widget;

    // 尾部导出钩子：在同一脚本作用域内 eval，能拿到 const/let 声明的 handler
    const epilogue = `
;(function(){
  globalThis.__fw = {
    meta: (typeof WidgetMetadata !== 'undefined') ? WidgetMetadata : null,
    get: function(name) {
      try { var v = eval(name); return (typeof v === 'function') ? v : undefined; } catch (e) { return undefined; }
    }
  };
})();`;

    try {
      vm.runInContext(src + '\n' + epilogue, ctx, { filename: meta.file || widgetId, timeout: 15000 });
    } catch (e) {
      throw new Error(`脚本执行失败: ${e.message}`);
    }

    const fw = ctx.__fw || {};
    const metaObj = fw.meta;
    if (!metaObj || !metaObj.id) throw new Error('缺少 WidgetMetadata（或未定义 id）');
    // 部分模組的 modules 沒有 id，
    // 用 functionName+序號合成穩定 id，否則建媒體庫時全部撞成同一個。
    const seenIds = new Set();
    (metaObj.modules || []).forEach((m, i) => {
      if (!m || typeof m !== 'object') return;
      if (!m.id) m.id = (m.functionName || 'module') + '-' + i;
      let id = String(m.id);
      let n = 2;
      while (seenIds.has(id)) id = String(m.id) + '-' + (n++);
      m.id = id;
      seenIds.add(id);
    });

    const entryId = meta.widgetId || metaObj.id;
    const entry = {
      id: entryId,
      metaId: metaObj.id,
      meta: metaObj,
      ctx,
      get: fw.get,
      logs,
      file: meta.file || null,
      loadedAt: Date.now(),
      sourceLength: src.length,
    };
    this.widgets.set(entryId, entry);
    return entryId;
  }

  list() {
    return [...this.widgets.values()].map((w) => {
      const funcs = new Set();
      for (const m of w.meta.modules || []) if (m.functionName) funcs.add(m.functionName);
      return {
        id: w.id,
        metaId: w.metaId || w.meta.id,
        title: w.meta.title,
        version: w.meta.version,
        requiredVersion: w.meta.requiredVersion,
        description: w.meta.description,
        author: w.meta.author,
        icon: w.meta.icon || w.meta.iconurl,
        site: w.meta.site,
        modules: (w.meta.modules || []).map((m) => ({
          id: m.id, title: m.title, type: m.type || null,
          functionName: m.functionName, params: m.params || null,
          cacheDuration: m.cacheDuration,
        })),
        meta: undefined,
        search: w.meta.search || null,
        globalParams: w.meta.globalParams || null,
        handlers: [...funcs],
        file: w.file,
      };
    });
  }

  get(id) { return this.widgets.get(id); }

  handlers(id) {
    const w = this.get(id);
    if (!w) throw new Error(`widget 不存在: ${id}`);
    const names = new Set();
    for (const m of w.meta.modules || []) if (m.functionName) names.add(m.functionName);
    if (w.meta.search && w.meta.search.functionName) names.add(w.meta.search.functionName);
    const map = {};
    for (const n of names) {
      const fn = w.get(n);
      if (fn) map[n] = fn;
    }
    return map;
  }

  // 统一调用入口：合并 globalParams -> module params -> 调用参数
  async invoke(widgetId, functionName, params = {}, { timeout = DEFAULT_TIMEOUT } = {}) {
    const w = this.get(widgetId);
    if (!w) throw new Error(`widget 不存在: ${widgetId}`);
    const fn = w.get(functionName);
    if (!fn) throw new Error(`${widgetId} 中未找到函数 ${functionName}`);

    // loadDetail / loadResource 等允许直接传字符串 link（App 真实调用形态）
    if (typeof params === 'string') {
      const t0 = Date.now();
      const r = await invokeWithTimeout(Promise.resolve(fn(params)), timeout, functionName);
      return { result: r, elapsedMs: Date.now() - t0, logs: w.logs.slice(-20) };
    }
    const merged = {};
    for (const p of w.meta.globalParams || []) {
      if (!p || !p.name) continue;
      if (p.default !== undefined) merged[p.name] = p.default;
      else if (p.value !== undefined && p.value !== '') merged[p.name] = p.value;
    }
    Object.assign(merged, params);

    const started = Date.now();
    const result = await invokeWithTimeout(Promise.resolve(fn(merged)), timeout, functionName);
    return { result, elapsedMs: Date.now() - started, logs: w.logs.slice(-20) };
  }

  remove(id) { return this.widgets.delete(id); }
}

module.exports = { WidgetRuntime, decryptIfNeeded };