'use strict';
// Forward 模块 -> 假 Emby 兼容层的核心映射
const crypto = require('crypto');
const store = require('./store');

const TICKS = 10000000;

// ---------- 通用 ----------
function q(params) { return new URLSearchParams(params); }

function ticksFromMinutes(min) { return Math.round(Number(min || 0) * 60 * TICKS); }

function guessRuntimeTicks(text) {
  const m = /(\d{2,3})\s*分/.exec(String(text || ''));
  return m ? ticksFromMinutes(m[1]) : undefined;
}

function hashTag(v) { return crypto.createHash('md5').update(String(v)).digest('hex'); }

function cleanText(v) { return String(v == null ? '' : v).replace(/<[^>]+>/g, '').trim(); }

function genresOf(item) {
  const out = [];
  if (Array.isArray(item.genreItems)) out.push(...item.genreItems.map((g) => g.title || g.name).filter(Boolean));
  if (item.genreTitle) String(item.genreTitle).split(/[,/、|]/).map((s) => s.trim()).filter(Boolean).forEach((g) => out.push(g));
  return [...new Set(out)];
}

function normaliseImage(url, base) {
  if (!url) return '';
  let u = String(url);
  if (u.startsWith('//')) u = 'https:' + u;
  if (/^https?:/i.test(u)) return u;
  if (base && /^https?:/i.test(base)) {
    try { return new URL(u, base).toString(); } catch { return ''; }
  }
  return '';
}

function itemPoster(item, base) {
  return normaliseImage(item.detailPoster || item.posterPath || item.posterUrl || item.coverUrl || item.cover || '', base);
}
function itemBackdrop(item, base) {
  return normaliseImage(item.backdropPath || item.backdropUrl || (item.backdropPaths && item.backdropPaths[0]) || item.coverUrl || '', base);
}

function yearOf(item) {
  const m = /(\d{4})/.exec(String(item.releaseDate || item.year || item.airDate || ''));
  return m ? Number(m[1]) : undefined;
}

function isMovieItem(item, moduleMeta) {
  const mt = String(item.mediaType || '').toLowerCase();
  if (mt === 'movie') return true;
  if (mt === 'tv' || mt === 'series') return false;
  if (Array.isArray(item.episodeItems) && item.episodeItems.length) return false;
  // 模块自己声明的类型
  if (moduleMeta && moduleMeta.mediaType) return String(moduleMeta.mediaType).toLowerCase() === 'movie';
  return false; // 资源站默认当剧集（详情里通常能拆出选集）
}

// ---------- 图片代理（带 SSRF 防护） ----------
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^0\./.test(h) || h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  return false;
}

async function fetchImage(url, headers = {}) {
  let u;
  try { u = new URL(url); } catch { throw new Error('bad image url'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('bad image scheme');
  if (isPrivateHost(u.hostname)) throw new Error('blocked host');
  const hdrs = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36', ...headers };
  // 防盜鏈圖片常要求同站 Referer；模組沒給時用圖片自己的網域當後備
  if (!Object.keys(hdrs).some((k) => k.toLowerCase() === 'referer')) hdrs.Referer = u.origin + '/';
  const res = await fetch(u, {
    headers: hdrs,
    redirect: 'follow',
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('image http ' + res.status);
  const ct = res.headers.get('content-type') || '';
  if (!/^image\//i.test(ct)) throw new Error('not an image: ' + ct);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > 12 * 1024 * 1024) throw new Error('image too large');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 12 * 1024 * 1024) throw new Error('image too large');
  return { buf, contentType: ct };
}

// ---------- Emby 对象构造 ----------
function makeContext(ctx) {
  const { serverId, serverUrl } = ctx;
  return { serverId, serverUrl, uid: ctx.uid };
}

function userData(id, uid, udb) {
  const d = (udb && udb.get(uid + '|' + id)) || {};
  return {
    PlaybackPositionTicks: d.PlaybackPositionTicks || 0,
    PlayCount: d.PlayCount || 0,
    IsFavorite: !!d.IsFavorite,
    LastPlayedDate: d.LastPlayedDate || undefined,
    Played: !!d.Played,
    Key: id,
    ItemId: id,
  };
}

function baseFields(item, base, ctx) {
  const poster = itemPoster(item, base);
  const backdrop = itemBackdrop(item, base);
  const genres = genresOf(item);
  const people = Array.isArray(item.peoples) ? item.peoples.slice(0, 20).map((p) => ({
    Name: p.title || p.name, Id: p.id || undefined, Role: p.role || undefined,
    Type: p.role ? 'Actor' : undefined, ImageTag: p.avatar ? hashTag(p.avatar) : undefined,
  })) : [];
  return {
    Name: cleanText(item.title || item.name || '未命名'),
    ServerId: ctx.serverId,
    PremiereDate: item.releaseDate || undefined,
    ProductionYear: yearOf(item),
    CommunityRating: item.rating ? Number(item.rating) : undefined,
    Overview: cleanText(item.description || item.overview || '') || undefined,
    Genres: genres.length ? genres : undefined,
    People: people.length ? people : undefined,
    ImageTags: poster ? { Primary: hashTag(poster) } : {},
    BackdropImageTags: backdrop ? [hashTag(backdrop)] : [],
    ProviderIds: {},
    LocationType: 'FileSystem',
    MediaType: 'Video',
  };
}

function embyImageUrl(ctx, id, kind, tag) {
  return `${ctx.serverUrl}/Items/${id}/Images/${kind}/0?tag=${tag || ''}&maxWidth=400`;
}

// View（虚拟库）
function viewItem(lib, ctx, udb) {
  const id = store.viewId(lib.key);
  return {
    Name: lib.name,
    ServerId: ctx.serverId,
    Id: id,
    Type: 'CollectionFolder',
    CollectionType: lib.collection || 'movies',
    IsFolder: true,
    ImageTags: { Primary: 'lib-' + id },
    BackdropImageTags: [],
    UserData: userData(id, ctx.uid, udb),
  };
}

function libraryFolderItem(lib, ctx, udb) {
  const id = store.viewId(lib.key);
  return {
    Name: lib.name, ServerId: ctx.serverId, Id: id, Type: 'CollectionFolder',
    CollectionType: lib.collection || 'movies', IsFolder: true, ImageTags: { Primary: 'lib-' + id },
    BackdropImageTags: [], UserData: userData(id, ctx.uid, udb),
  };
}

// 列表里的条目（未加载详情）
function listItem(record, item, ctx, udb, moduleMeta, detailKnown) {
  const base = item.posterPath && /^https?:/.test(item.posterPath) ? undefined : record.baseUrl;
  const movie = isMovieItem(item, moduleMeta);
  const id = record.id;
  const fields = baseFields(item, base, ctx);
  if (movie) {
    const stub = mediaSourceStub(id, ctx, fields.Name);
    return {
      ...fields,
      Id: id, Type: 'Movie', IsFolder: false,
      ParentId: store.viewId(record.moduleKey),
      Container: 'm3u8',
      Path: stub.Path,
      MediaSources: [stub],
      UserData: userData(id, ctx.uid, udb),
    };
  }
  return {
    ...fields,
    Id: id, Type: 'Series', IsFolder: true,
    ParentId: store.viewId(record.moduleKey),
    ChildCount: detailKnown && Array.isArray(item.episodeItems) ? item.episodeItems.length : undefined,
    RecursiveItemCount: detailKnown && Array.isArray(item.episodeItems) ? item.episodeItems.length : undefined,
    Status: 'Continuing',
    UserData: userData(id, ctx.uid, udb),
  };
}

function seasonItem(record, item, ctx, udb) {
  const seriesId = (record.kind === 'season' || record.kind === 'ep')
    ? store.putItem({ ...record, kind: 'item', index: undefined })
    : record.id;
  const seasonId = store.putItem({ ...record, kind: 'season', index: undefined });
  const count = Array.isArray(item.episodeItems) ? item.episodeItems.length : 0;
  const fields = baseFields(item, record.baseUrl, ctx);
  return {
    Name: '第 1 季', ServerId: ctx.serverId, Id: seasonId, Type: 'Season', IsFolder: true,
    MediaType: 'Video', IndexNumber: 1, ParentId: seriesId, SeriesId: seriesId,
    SeriesName: fields.Name, ChildCount: count, RecursiveItemCount: count,
    ImageTags: fields.ImageTags, BackdropImageTags: fields.BackdropImageTags,
    Overview: fields.Overview, UserData: userData(seasonId, ctx.uid, udb),
  };
}

function episodeItem(record, item, ep, index, ctx, udb, withStreams) {
  // record 可能是剧集、季或分集记录，统一还原为剧集 ID 与规范季 ID
  const seriesId = (record.kind === 'season' || record.kind === 'ep')
    ? store.putItem({ ...record, kind: 'item', index: undefined })
    : record.id;
  const seasonId = store.putItem({ ...record, kind: 'season', index: undefined });
  const epId = store.putItem({ ...record, kind: 'ep', index });
  const fields = baseFields({ ...item, title: ep.title || item.title }, record.baseUrl, ctx);
  const epNumber = Number(ep.episode || index + 1) || index + 1;
  const out = {
    Name: cleanText(ep.title || `第 ${epNumber} 集`),
    ServerId: ctx.serverId, Id: epId, Type: 'Episode', MediaType: 'Video',
    IndexNumber: epNumber, ParentIndexNumber: 1,
    ParentId: seasonId,
    SeasonId: seasonId,
    SeasonName: '第 1 季',
    SeriesId: seriesId, SeriesName: cleanText(item.title || ''),
    SeriesPrimaryImageTag: fields.ImageTags && fields.ImageTags.Primary,
    ParentBackdropItemId: seriesId, ParentBackdropImageTags: fields.BackdropImageTags,
    PremiereDate: ep.releaseDate || undefined,
    Overview: cleanText(ep.description || '') || undefined,
    ImageTags: fields.ImageTags, BackdropImageTags: fields.BackdropImageTags,
    Container: 'm3u8',
    UserData: userData(epId, ctx.uid, udb),
    _epLink: ep.link || ep.id,
  };
  if (withStreams) {
    const stub = mediaSourceStub(epId, ctx, out.Name);
    out.Path = stub.Path;
    out.MediaSources = [stub];
  }
  return out;
}

function flattenEpisodeList(item) {
  const eps = Array.isArray(item.episodeItems) ? item.episodeItems : [];
  return eps.map((ep, index) => ({ ep, index }));
}

// ---------- MediaSources ----------
// 列表/详情用的轻量 MediaSource：只指向 FWEmby 自己的代理流地址，真正解析线路延迟到 PlaybackInfo/播放时
function mediaSourceStub(itemId, ctx, name) {
  const streamUrl = `${ctx.serverUrl}/Videos/${itemId}/stream?static=true`;
  return {
    Id: itemId + '-src-0', Name: name || '在线播放', ItemId: itemId,
    Protocol: 'Http', Type: 'Default', Container: 'm3u8', IsRemote: true,
    Path: streamUrl, DirectStreamUrl: streamUrl, AddApiKeyToDirectStreamUrl: false,
    SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
    IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false,
    SupportsProbing: true, VideoType: 'VideoFile',
    MediaStreams: [
      { Index: 0, Type: 'Video', IsDefault: true, Codec: 'h264', DisplayTitle: '视频' },
      { Index: 1, Type: 'Audio', IsDefault: true, Codec: 'aac', DisplayTitle: '音频' },
    ],
    DefaultAudioStreamIndex: 1,
    Formats: [],
  };
}

function mediaSourceFor(epId, stream, probe, ctx) {
  const name = stream.name || '线路';
  const headers = { ...(stream.customHeaders || {}), ...(stream.headers || {}) };
  const streamUrl = `${ctx.serverUrl}/Videos/${epId}/stream`;
  const streams = [
    {
      Index: 0, Type: 'Video', IsDefault: true, IsExternal: false,
      Codec: probe && probe.videoCodec || undefined,
      Width: probe && probe.width || undefined, Height: probe && probe.height || undefined,
      BitRate: probe && probe.bandwidth || undefined,
      DisplayTitle: probe && probe.width && probe.height ? `${probe.width}x${probe.height}` : '视频',
    },
    { Index: 1, Type: 'Audio', IsDefault: true, IsExternal: false, Codec: probe && probe.audioCodec || undefined, DisplayTitle: '音频' },
  ];
  (probe && probe.subtitles ? probe.subtitles : []).forEach((sub, i) => {
    streams.push({
      Index: 2 + i, Type: 'Subtitle', Codec: 'vtt', Language: sub.language,
      DisplayTitle: sub.name || sub.language || `字幕 ${i + 1}`,
      IsExternal: true, IsTextSubtitleStream: true, DeliveryMethod: 'External',
      DeliveryUrl: sub.url, IsDefault: !!sub.default,
    });
  });
  return {
    Id: epId + '-src-0', Name: name, ItemId: epId,
    Protocol: 'Http', Type: 'Default', Container: 'm3u8', IsRemote: true,
    Path: streamUrl, DirectStreamUrl: streamUrl, AddApiKeyToDirectStreamUrl: false,
    SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
    IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false,
    SupportsProbing: true, VideoType: 'VideoFile',
    Bitrate: probe && probe.bandwidth || undefined,
    RunTimeTicks: probe && probe.duration ? Math.round(probe.duration * TICKS) : undefined,
    MediaStreams: streams,
    DefaultAudioStreamIndex: 1,
    DefaultSubtitleStreamIndex: streams.length > 2 ? 2 : undefined,
    Formats: [],
    _headers: headers,
    _sourceUrl: stream.url,
  };
}

module.exports = {
  TICKS, q, ticksFromMinutes, hashTag, cleanText, normaliseImage, itemPoster, itemBackdrop,
  isMovieItem, fetchImage, baseFields, viewItem, libraryFolderItem, listItem, seasonItem,
  episodeItem, flattenEpisodeList, mediaSourceFor, mediaSourceStub, embyImageUrl, userData, yearOf, genresOf,
  isPrivateHost,
};