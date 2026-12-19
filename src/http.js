'use strict';
// 复刻 ForwardWidget 的 Widget.http.* 桥（原实现走 Swift/Alamofire，此处走 Node fetch）
// 返回契约：{ data, status, headers } —— data 已按 content-type 解码

const DEFAULT_UA = 'Forward/1.3.19 (iPhone; iOS 18.0) CFNetwork/1.0 Darwin/24.0';

function buildQuery(params) {
  if (!params) return '';
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((x) => usp.append(k, String(x)));
    else usp.append(k, String(v));
  }
  const s = usp.toString();
  return s ? '?' + s : '';
}

function mergeHeaders(base, extra) {
  const h = {};
  for (const [k, v] of Object.entries(base || {})) h[k.toLowerCase()] = v;
  for (const [k, v] of Object.entries(extra || {})) h[k.toLowerCase()] = v;
  return h;
}

function toPlainHeaders(headers) {
  const out = {};
  headers.forEach((v, k) => { out[k] = v; });
  return out;
}

async function request(options = {}) {
  const {
    url, method = 'GET', headers = {}, data,
    params, allow_redirects = true, decodable = true,
    base64Data = false, timeout = 30000, zlibMode = false,
  } = options;

  if (!url) throw new Error('request: url is required');
  const fullUrl = url + buildQuery(params);

  const h = mergeHeaders({ 'user-agent': DEFAULT_UA, accept: '*/*' }, headers);

  let body;
  if (data !== undefined && data !== null) {
    if (typeof data === 'string' || Buffer.isBuffer(data) || data instanceof Uint8Array) {
      body = data;
    } else {
      body = JSON.stringify(data);
      if (!h['content-type']) h['content-type'] = 'application/json';
    }
  }
  // 官方实现依赖 Alamofire 自动加 Content-Length，fetch 自动处理

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(fullUrl, {
      method: method.toUpperCase(),
      headers: h,
      body,
      redirect: allow_redirects ? 'follow' : 'manual',
      signal: ctrl.signal,
      decompress: true,
    });
  } finally {
    clearTimeout(timer);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  const plainHeaders = toPlainHeaders(res.headers);
  const ct = plainHeaders['content-type'] || '';

  let out;
  if (base64Data) {
    out = buf.toString('base64');
  } else if (!decodable) {
    out = buf.toString('latin1');
  } else if (ct.includes('json') || ct.includes('javascript')) {
    const text = buf.toString('utf8');
    try { out = JSON.parse(text); } catch { out = text; }
  } else if (ct.includes('base64') || ct.includes('octet-stream')) {
    out = buf.toString('base64');
  } else if (ct.startsWith('image/') || ct.includes('font') || ct.includes('zip')) {
    out = buf.toString('base64');
  } else {
    out = buf.toString('utf8');
  }
  if (zlibMode) out = buf.toString('base64');

  return { data: out, status: res.status, headers: plainHeaders };
}

function createHttpBridge() {
  return {
    get: (url, options = {}) => request({ url, method: 'GET', ...options }),
    post: (url, data, options = {}) => request({ url, method: 'POST', data, ...options }),
    put: (url, data, options = {}) => request({ url, method: 'PUT', data, ...options }),
    delete: (url, options = {}) => request({ url, method: 'DELETE', ...options }),
    request,
  };
}

module.exports = { createHttpBridge, request, buildQuery };