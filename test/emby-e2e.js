'use strict';
// Emby 协议端到端自检：客户端视角走一遍 Infuse/SenPlayer 的调用路径
const BASE = process.env.BASE || 'http://127.0.0.1:6789';
const U = process.env.FWEMBY_USER || 'admin';
const P = process.env.FWEMBY_PASS || 'admin';

let TOKEN = '';
async function j(path, opt = {}) {
  const headers = { 'x-emby-token': TOKEN, ...(opt.headers || {}) };
  if (opt.body) headers['content-type'] = 'application/json';
  const r = await fetch(BASE + path, { ...opt, headers });
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  if (!r.ok) throw Object.assign(new Error(`${path} -> ${r.status} ${txt.slice(0, 200)}`), { status: r.status });
  return body;
}

(async () => {
  const info = await j('/emby/System/Info/Public');
  console.log('[1] Info/Public:', info.ServerName, 'v' + info.Version, 'id=' + info.Id);

  const auth = await fetch(`${BASE}/emby/Users/AuthenticateByName`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-emby-authorization': 'MediaBrowser Client="Test", Device="node", DeviceId="t1", Version="1.0"',
    },
    body: JSON.stringify({ Username: U, Pw: P }),
  }).then((r) => r.json());
  if (!auth.AccessToken) throw new Error('登录失败: ' + JSON.stringify(auth));
  TOKEN = auth.AccessToken;
  console.log('[2] 登录:', auth.User.Name, 'token=' + TOKEN.slice(0, 8) + '…');

  const views = await j(`/emby/Users/${auth.User.Id}/Views`);
  console.log('[3] Views:', views.Items.map((v) => `${v.Name}(${v.Id.slice(0, 8)}…)`).join(', '));

  const viewId = views.Items[0].Id;
  const list = await j(`/emby/Users/${auth.User.Id}/Items?ParentId=${viewId}&Limit=5&Recursive=true`);
  console.log('[4] Items:', list.TotalRecordCount, '条；前 3：');
  list.Items.slice(0, 3).forEach((it) => console.log('    -', it.Id, it.Type, it.Name, it.ProductionYear || ''));

  const item = list.Items[0];
  const detail = await j(`/emby/Users/${auth.User.Id}/Items/${item.Id}`);
  console.log('[5] 详情:', detail.Name, detail.Type, 'ChildCount=' + detail.ChildCount, 'genres=' + (detail.Genres || []).join('/'));

  const seasons = await j(`/emby/Shows/${item.Id}/Seasons`);
  console.log('[6] Seasons:', seasons.Items.map((s) => s.Name).join(','));

  const eps = await j(`/emby/Shows/${item.Id}/Episodes?Limit=3`);
  console.log('[7] Episodes:', eps.TotalRecordCount, '集；前 2:', eps.Items.slice(0, 2).map((e) => `${e.IndexNumber}:${e.Name}`).join(' | '));

  const ep = eps.Items[0];
  const pi = await j(`/emby/Items/${ep.Id}/PlaybackInfo`, { method: 'POST', body: '{}' });
  console.log('[8] PlaybackInfo: sources=' + pi.MediaSources.length);
  pi.MediaSources.forEach((s) => console.log('    -', s.Name, '|', s.Protocol, s.Container, '|', s.Path));

  const streamUrl = BASE + new URL(pi.MediaSources[0].Path).pathname + '?api_key=' + TOKEN;
  const r = await fetch(streamUrl, { redirect: 'manual' });
  const loc = r.headers.get('location');
  console.log('[9] stream 302 ->', loc ? loc.slice(0, 90) : '无跳转(' + r.status + ')');

  if (loc) {
    const m3u8 = await fetch(loc, { headers: { 'user-agent': 'Mozilla/5.0' } }).then((x) => x.text());
    console.log('[10] m3u8:', m3u8.split('\n')[0], 'segments=' + m3u8.split('\n').filter((l) => l && !l.startsWith('#')).length);
  }

  const img = await fetch(`${BASE}/emby/Items/${item.Id}/Images/Primary?api_key=${TOKEN}`);
  console.log('[11] 海报:', img.status, img.headers.get('content-type'), img.headers.get('content-length') + 'B');

  const search = await fetch(`${BASE}/emby/Users/${auth.User.Id}/Items?SearchTerm=三体&Limit=5`, { headers: { 'x-emby-token': TOKEN } }).then((x) => x.json());
  console.log('[12] 搜索「三体」:', search.TotalRecordCount, '条', search.Items.map((i) => i.Name).join(' / '));

  console.log('\n✅ 全链路通过');
})().catch((e) => { console.error('❌', e.message); process.exit(1); });