// Generic MusicFree-compatible subscription loader for YesPlayMusic.
//
// This plugin implements the YesPlayMusic plugin protocol on top of a MusicFree subscription feed:
// the feed's JavaScript sources are downloaded once, evaluated in this plugin, and their
// search / stream / lyrics / top-list results are translated into YesPlayMusic's data model.

import {
  errorText,
  loadFeed,
  loadSource,
  pluginError,
  sourceKeyOf,
  sourceLabelOf,
  withTimeout,
} from './mf.mjs';

const CACHE_KEY = 'items.v1';
const MAX_ITEMS = 1500;
const SEARCH_TTL = 10 * 60 * 1000;
const TOP_TTL = 10 * 60 * 1000;
const PAGE_SIZE = 30;

// ── settings ────────────────────────────────────────────────────────────────

function setting(key, fallback = '') {
  try {
    const v = host.setting(key);
    return v === undefined || v === null || v === '' ? fallback : String(v);
  } catch (_) {
    return fallback;
  }
}

function tr(text) {
  try {
    return host.t ? host.t(text) || text : text;
  } catch (_) {
    return text;
  }
}

// ── item cache ──────────────────────────────────────────────────────────────

let items = null;
let saveTimer = null;

function itemMap() {
  if (items) return items;
  items = new Map();
  try {
    const saved = host.storage.get(CACHE_KEY);
    if (Array.isArray(saved)) {
      for (const row of saved) {
        if (!Array.isArray(row) || row.length !== 2) continue;
        const [id, rec] = row;
        if (typeof id === 'string' && rec && typeof rec === 'object') {
          items.set(id, rec);
        }
      }
    }
  } catch (e) {
    console.warn(`[subscription] 读取歌曲缓存失败：${errorText(e)}`);
  }
  return items;
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      host.storage.set(CACHE_KEY, [...itemMap().entries()]);
    } catch (e) {
      console.warn(`[subscription] 保存歌曲缓存失败：${errorText(e)}`);
      try {
        const map = itemMap();
        const drop = Math.max(1, map.size >> 1);
        for (let i = 0; i < drop; i++) map.delete(map.keys().next().value);
        host.storage.set(CACHE_KEY, [...map.entries()]);
      } catch (e2) {
        console.warn(`[subscription] 精简歌曲缓存后仍保存失败：${errorText(e2)}`);
      }
    }
  }, 250);
}

function cachePut(kind, source, raw, value) {
  if (raw === undefined || raw === null || raw === '') return '';
  const id = `${kind}:${source}:${String(raw)}`;
  const map = itemMap();
  map.delete(id);
  map.set(id, { k: kind, s: source, v: value });
  while (map.size > MAX_ITEMS) map.delete(map.keys().next().value);
  scheduleSave();
  return id;
}

function cacheEnsure(kind, source, raw, value) {
  if (raw === undefined || raw === null || raw === '') return '';
  const id = `${kind}:${source}:${String(raw)}`;
  if (!itemMap().has(id)) cachePut(kind, source, raw, value);
  return id;
}

function cacheGet(id) {
  if (!id) return null;
  return itemMap().get(String(id)) || null;
}

// ── source loading ──────────────────────────────────────────────────────────

let sourceCacheKey = '';
let sourceCacheValue = null;
let sourceCacheTs = 0;
let feedCache = null;
let feedCacheURL = '';
let feedCacheTs = 0;
const singleSourceCache = new Map();

async function currentFeed() {
  const feedURL = setting('feed', '').trim();
  if (
    feedCache &&
    feedCacheURL === feedURL &&
    Date.now() - feedCacheTs < 10 * 60 * 1000
  ) {
    return feedCache;
  }
  try {
    feedCache = await loadFeed({ url: feedURL });
    feedCacheURL = feedURL;
    feedCacheTs = Date.now();
    return feedCache;
  } catch (e) {
    throw pluginError(tr(errorText(e)), e.code || 'setup');
  }
}

async function getSources() {
  const feedURL = setting('feed', '').trim();
  let lang = '';
  try {
    lang = host.language ? host.language() : '';
  } catch (_) {}
  const key = `${feedURL}|${lang}`;
  if (
    sourceCacheValue &&
    sourceCacheKey === key &&
    Date.now() - sourceCacheTs < 10 * 60 * 1000
  ) {
    return sourceCacheValue;
  }

  const feed = await currentFeed();

  const entries = [];
  const seen = new Set();
  for (let i = 0; i < feed.plugins.length; i++) {
    const entry = feed.plugins[i];
    if (!entry || typeof entry !== 'object') continue;
    let sk = sourceKeyOf(entry);
    if (!sk) continue;
    if (seen.has(sk)) sk = `${sk}-${i + 1}`;
    seen.add(sk);
    entries.push({ key: sk, entry });
  }

  if (!entries.length) throw pluginError(tr('订阅源里没有可用的音源'), 'setup');
  const chosen = entries;

  const sources = [];
  const failures = [];
  const loads = await Promise.all(
    chosen.map(async ({ key: sk, entry }) => {
      try {
        const exp = await loadSource(entry, feed, feedURL, sk);
        return {
          key: sk,
          label: tr(sourceLabelOf(sk, entry)),
          entry,
          exp,
          feedURL: feed.url,
        };
      } catch (e) {
        failures.push(`${sourceLabelOf(sk, entry)}：${errorText(e)}`);
        console.warn(`[subscription] 加载 ${sk} 失败：${errorText(e)}`);
        return null;
      }
    }),
  );
  for (const s of loads) if (s) sources.push(s);

  if (!sources.length) {
    throw pluginError(
      tr(`音源加载失败：${failures.join('；') || '未知原因'}`),
      'setup',
    );
  }
  sourceCacheKey = key;
  sourceCacheValue = sources;
  sourceCacheTs = Date.now();
  return sources;
}

async function sourceFor(key) {
  const feed = await currentFeed();
  const entry = feed.plugins.find((e) => sourceKeyOf(e) === key);
  if (!entry) return null;

  let lang = '';
  try {
    lang = host.language ? host.language() : '';
  } catch (_) {}
  const cacheKey = `${feed.url}|${key}|${lang}`;
  const hit = singleSourceCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < 10 * 60 * 1000) return hit.src;

  const exp = await loadSource(entry, feed, feed.url, key);
  const src = {
    key,
    label: tr(sourceLabelOf(key, entry)),
    entry,
    exp,
    feedURL: feed.url,
  };
  singleSourceCache.set(cacheKey, { ts: Date.now(), src });
  return src;
}

function supportsType(src, type) {
  const list = src.exp && src.exp.supportedSearchType;
  if (!Array.isArray(list) || !list.length) return true;
  return list.includes(type);
}

// ── mapping ─────────────────────────────────────────────────────────────────

function num(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  const n = Number(v);
  return isFinite(n) ? n : 0;
}

function str(v) {
  return v === undefined || v === null ? '' : String(v);
}

function textValue(v) {
  if (v && typeof v === 'object' && Array.isArray(v.__bytes)) {
    try {
      return new TextDecoder().decode(new Uint8Array(v.__bytes));
    } catch (_) {}
  }
  return str(v);
}

function plain(v) {
  let s = str(v);
  if (!s) return '';
  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  return s.trim();
}

function splitArtists(v) {
  let parts = [];
  if (Array.isArray(v)) {
    parts = v.map((x) => (x && typeof x === 'object' ? x.name : x));
  } else {
    const s = str(v).trim();
    if (!s) return [];
    parts = s.split(/\s*(?:&|\/|、|,|，|;|；)\s*/);
  }
  const out = [];
  const seen = new Set();
  for (const p of parts) {
    const name = str(p).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function msDuration(v) {
  if (typeof v === 'string' && v.includes(':')) {
    const parts = v.split(':').map(Number);
    if (parts.every((x) => isFinite(x))) {
      let sec = 0;
      for (const x of parts) sec = sec * 60 + x;
      return Math.round(sec * 1000);
    }
  }
  const n = num(v);
  if (n <= 0) return 0;
  return Math.round(n * 1000);
}

function artworkOf(item) {
  return str(
    item.artwork ||
      item.coverImg ||
      item.cover ||
      item.pic ||
      item.img ||
      item.albumArt ||
      (item.album && item.album.artwork) ||
      '',
  );
}

function albumNameOf(item) {
  const a = item.album;
  if (a && typeof a === 'object') return str(a.name || a.title);
  return str(a || item.albumName || '');
}

function albumRawId(item) {
  if (item.albumId !== undefined && item.albumId !== null && item.albumId !== '') {
    return item.albumId;
  }
  if (item.albumid !== undefined && item.albumid !== null && item.albumid !== '') {
    return item.albumid;
  }
  if (item.album && typeof item.album === 'object' && item.album.id) {
    return item.album.id;
  }
  return '';
}

function firstValue(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return '';
}

function trackRawId(item) {
  return firstValue(
    item.id,
    item.songmid,
    item.hash,
    item.rid,
    item.contentId,
    item.songId,
    item.tid,
  );
}

function rawKeyOf(item) {
  return str(
    firstValue(
      item.id,
      item.songmid,
      item.hash,
      item.rid,
      item.contentId,
      item.songId,
      item.tid,
      item.albumId,
      item.albumid,
      item.name,
      item.title,
    ),
  );
}

function artistObjects(names, src, imageUrl) {
  return names.map((name) => ({
    id: `r:${src.key}:${name}`,
    name,
    imageUrl: imageUrl || '',
  }));
}

function mapTrack(item, src) {
  if (!item || typeof item !== 'object') return null;
  const raw = trackRawId(item);
  if (raw === '') return null;
  if (!item.platform) item.platform = src.exp.platform || src.entry.platform || src.key;
  const id = cachePut('t', src.key, raw, item);
  const artwork = artworkOf(item);
  const names = splitArtists(item.artist ?? item.artists ?? item.singer ?? item.albumArtist);
  const albumName = albumNameOf(item);
  const albumRaw = str(albumRawId(item));
  if (albumRaw) {
    cacheEnsure('a', src.key, albumRaw, {
      id: albumRaw,
      albumId: albumRaw,
      albummid: item.albummid || item.albumMid || '',
      title: albumName,
      artist: names.join('&'),
      artistId: item.artistId || item.artistid || '',
      artwork,
    });
  }
  const albumId = albumRaw ? `a:${src.key}:${albumRaw}` : '';
  const album = {
    id: albumId,
    name: plain(albumName),
    imageUrl: artwork,
    artists: artistObjects(names, src, artwork),
  };
  const track = {
    id,
    name: plain(item.title || item.name || item.songName) || tr('未知歌曲'),
    artists: artistObjects(names, src),
    album,
    duration: msDuration(item.duration ?? item.interval ?? item.dt),
    url: str(item.url || item.webUrl || item.songUrl || ''),
    unavailable: item.unavailable === true,
  };
  const desc = plain(item.description || item.desc || '').slice(0, 2000);
  if (desc) track.description = desc;
  const published = str(item.date || item.publishTime || item.pubTime || '');
  if (published) track.published = published;
  if (item.showId) track.showId = str(item.showId);
  return track;
}

function mapAlbum(item, src) {
  if (!item || typeof item !== 'object') return null;
  const raw = str(albumRawId(item) || item.id || item.albumMid || item.title || '');
  if (raw === '') return null;
  const id = cachePut('a', src.key, raw, item);
  const artwork = artworkOf(item);
  const names = splitArtists(item.artist ?? item.singers ?? item.singer);
  let released = str(
    item.date || item.publishTime || item.releaseDate || item.createAt || '',
  );
  const releasedNum = Number(released);
  if (isFinite(releasedNum) && releasedNum > 100000000000 && released === String(releasedNum)) {
    try {
      released = new Date(releasedNum).toISOString().slice(0, 10);
    } catch (_) {}
  }
  return {
    id,
    name: plain(item.title || item.name || item.albumName) || tr('未知专辑'),
    imageUrl: artwork,
    artists: artistObjects(names, src, artwork),
    released,
    trackCount: num(item.worksNum ?? item.songCount ?? item.trackCount),
  };
}

function mapArtist(item, src) {
  if (!item || typeof item !== 'object') return null;
  const name = plain(item.name || item.title) || tr('未知歌手');
  const raw = firstValue(name, item.id, item.artistId);
  const id = cachePut('r', src.key, raw, item);
  const artwork = str(item.avatar || item.artwork || item.image || item.pic || '');
  return {
    id,
    name,
    imageUrl: artwork,
  };
}

function mapPlaylist(item, src, kind = 'p') {
  if (!item || typeof item !== 'object') return null;
  const raw = firstValue(item.id, item.sheetId, item.playlistId, item.title);
  if (raw === '') return null;
  const id = cachePut(kind, src.key, raw, item);
  const artwork = artworkOf(item);
  const count = num(
    item.worksNum ?? item.songCount ?? item.trackCount ?? item.total ?? 0,
  );
  return {
    id,
    name: plain(item.title || item.name) || tr('未知歌单'),
    imageUrl: artwork,
    description: plain(item.description || item.desc || '').slice(0, 2000),
    owner: plain(item.artist || item.creator || item.nickName || ''),
    subtitle: count ? tr('{n} 首').replace('{n}', String(count)) : '',
    trackCount: count,
    plays: num(item.playCount ?? item.play_count ?? item.listenCount),
  };
}

function mapTopList(item, src) {
  if (!item || typeof item !== 'object') return null;
  const raw = firstValue(item.id, item.topId, item.title);
  if (raw === '') return null;
  const id = cachePut('l', src.key, raw, item);
  const artwork = artworkOf(item);
  return {
    id,
    name: plain(item.title || item.name) || tr('排行榜'),
    imageUrl: artwork,
    description: plain(item.description || item.desc || '').slice(0, 1000),
    owner: plain(item.period || item.updateTime || ''),
    trackCount: num(item.worksNum ?? item.songCount ?? 0),
    plays: num(item.playCount),
  };
}

function fingerprint(item) {
  const title = plain(item.title || item.name || '')
    .toLowerCase()
    .replace(/[\s\-_.·•()（）[\]【】]/g, '');
  const artist = str(item.artist || item.singer || '')
    .toLowerCase()
    .replace(/[\s\-_.·•&/、,，]/g, '');
  return `${title}|${artist}`;
}

function dedupe(itemsIn, keyOf) {
  const out = [];
  const seen = new Set();
  for (const item of itemsIn) {
    const key = keyOf(item);
    if (!key) {
      out.push(item);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

// ── search ──────────────────────────────────────────────────────────────────

const searchCache = new Map();

function searchState(key) {
  let st = searchCache.get(key);
  if (st && Date.now() - st.ts < SEARCH_TTL) return st;
  st = null;
  searchCache.delete(key);
  return st;
}

function setSearchState(key, st) {
  st.ts = Date.now();
  searchCache.delete(key);
  searchCache.set(key, st);
  while (searchCache.size > 24) {
    searchCache.delete(searchCache.keys().next().value);
  }
}

function resultList(r) {
  if (!r) return [];
  if (Array.isArray(r)) return r;
  if (Array.isArray(r.data)) return r.data;
  if (Array.isArray(r.musicList)) return r.musicList;
  if (Array.isArray(r.list)) return r.list;
  return [];
}

async function searchSourcePage(src, query, type, page, timeoutMs = 10000) {
  if (!src.exp || typeof src.exp.search !== 'function') return { data: [], isEnd: true };
  const ms = Math.max(2000, Math.min(10000, Number(timeoutMs) || 10000));
  const r = await withTimeout(
    Promise.resolve(src.exp.search(query, page, type)),
    ms,
    `${src.label}搜索`,
  );
  return { data: resultList(r), isEnd: r && r.isEnd === true };
}

async function searchOne(src, query, type, offset, want) {
  const key = `one|${src.feedURL || ''}|${src.key}|${type}|${query}`;
  let st = searchState(key);
  if (!st) {
    st = { items: [], page: 1, done: false, ts: Date.now() };
  }
  let guard = 0;
  const deadline = Date.now() + 10000;
  while (
    !st.done &&
    st.items.length < offset + want &&
    guard < 30 &&
    Date.now() < deadline
  ) {
    guard++;
    let r;
    try {
      r = await searchSourcePage(src, query, type, st.page, deadline - Date.now());
    } catch (e) {
      if (!st.items.length) throw e;
      console.warn(`[subscription] ${src.label}搜索第 ${st.page} 页失败：${errorText(e)}`);
      break;
    }
    if (!r.data.length) {
      st.done = true;
      break;
    }
    const before = st.items.length;
    st.items.push(...r.data);
    st.items = dedupe(st.items, (x) => rawKeyOf(x) || str(x.id));
    st.page++;
    if (r.isEnd || st.items.length === before) st.done = true;
  }
  setSearchState(key, st);
  const data = st.items.slice(offset, offset + want);
  return { data, more: !st.done || st.items.length > offset + want };
}

async function searchAll(sources, query, type, offset, want) {
  const list = sources.filter((s) => supportsType(s, type));
  if (!list.length) return { entries: [], more: false };
  const key = `all|${list.map((s) => `${s.feedURL || ''}|${s.key}`).join(',')}|${type}|${query}`;
  let st = searchState(key);
  if (!st) {
    st = {
      states: new Map(
        list.map((s) => [s.key, { items: [], page: 1, done: false, err: false }]),
      ),
      merged: [],
      ts: Date.now(),
    };
  }

  const merge = () => {
    const arrays = [];
    for (const s of list) {
      const sst = st.states.get(s.key);
      if (sst && sst.items.length) arrays.push({ src: s, items: sst.items });
    }
    let max = 0;
    for (const a of arrays) max = Math.max(max, a.items.length);
    const out = [];
    const seen = new Set();
    for (let i = 0; i < max; i++) {
      for (const a of arrays) {
        const item = a.items[i];
        if (!item) continue;
        const fp = fingerprint(item);
        if (fp !== '|' && seen.has(fp)) continue;
        if (fp !== '|') seen.add(fp);
        out.push({ src: a.src, item });
      }
    }
    st.merged = out;
  };
  merge();

  let guard = 0;
  const deadline = Date.now() + 10000;
  while (
    st.merged.length < offset + want &&
    guard < 12 &&
    Date.now() < deadline
  ) {
    guard++;
    const pending = list.filter((s) => {
      const sst = st.states.get(s.key);
      return sst && !sst.done && !sst.err;
    });
    if (!pending.length) break;
    let progressed = false;
    await Promise.all(
      pending.map(async (s) => {
        const sst = st.states.get(s.key);
        try {
          const r = await searchSourcePage(
            s,
            query,
            type,
            sst.page,
            deadline - Date.now(),
          );
          if (!r.data.length) {
            sst.done = true;
            return;
          }
          const before = sst.items.length;
          sst.items.push(...r.data);
          sst.items = dedupe(sst.items, (x) => rawKeyOf(x) || str(x.id));
          sst.page++;
          if (r.isEnd || sst.items.length === before) sst.done = true;
          if (sst.items.length > before) progressed = true;
        } catch (e) {
          sst.err = true;
          sst.error = errorText(e);
          console.warn(`[subscription] ${s.label}搜索失败：${sst.error}`);
        }
      }),
    );
    merge();
    if (!progressed) break;
  }
  setSearchState(key, st);

  const pending = list.some((s) => {
    const sst = st.states.get(s.key);
    return sst && !sst.done && !sst.err;
  });
  const failed = [...st.states.values()].filter((x) => x.err).length;
  if (!st.merged.length && failed === list.length) {
    searchCache.delete(key);
    const first = [...st.states.values()].find((x) => x.err);
    throw new Error(tr(`搜索失败：${(first && first.error) || '所有音源都不可用'}`));
  }
  return {
    entries: st.merged.slice(offset, offset + want),
    more: st.merged.length > offset + want || pending,
  };
}

function emptySearch(kind) {
  if (kind === 'albums') return { albums: [], more: false };
  if (kind === 'artists') return { artists: [], more: false };
  if (kind === 'playlists') return { playlists: [], more: false };
  return { tracks: [], more: false };
}

export async function search(params = {}) {
  const query = str(params.query).trim();
  const kind = str(params.kind || 'tracks');
  if (!query) return emptySearch(kind);
  const offset = Math.max(0, num(params.offset));
  const want = PAGE_SIZE;
  const type =
    kind === 'albums'
      ? 'album'
      : kind === 'artists'
        ? 'artist'
        : kind === 'playlists'
          ? 'sheet'
          : 'music';

  const sources = await getSources();
  const usable = sources.filter((s) => supportsType(s, type));
  if (!usable.length) return emptySearch(kind);

  let payload;
  let more;
  if (usable.length === 1) {
    const r = await searchOne(usable[0], query, type, offset, want);
    payload = r.data.map((item) => ({ src: usable[0], item }));
    more = r.more;
  } else {
    const r = await searchAll(usable, query, type, offset, want);
    payload = r.entries;
    more = r.more;
  }

  if (kind === 'albums') {
    return {
      albums: dedupe(
        payload.map((x) => mapAlbum(x.item, x.src)).filter(Boolean),
        (x) => x.id,
      ),
      more,
    };
  }
  if (kind === 'artists') {
    return {
      artists: dedupe(
        payload.map((x) => mapArtist(x.item, x.src)).filter(Boolean),
        (x) => x.id,
      ),
      more,
    };
  }
  if (kind === 'playlists') {
    return {
      playlists: dedupe(
        payload.map((x) => mapPlaylist(x.item, x.src, 'p')).filter(Boolean),
        (x) => x.id,
      ),
      more,
    };
  }
  return {
    tracks: dedupe(
      payload.map((x) => mapTrack(x.item, x.src)).filter(Boolean),
      (x) => x.id,
    ),
    more,
  };
}

// ── home / browse ───────────────────────────────────────────────────────────

const topCache = new Map();

async function topLists(src) {
  const cacheKey = `${src.feedURL || ''}|${src.key}`;
  const hit = topCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < TOP_TTL) return hit.data;
  if (!src.exp || typeof src.exp.getTopLists !== 'function') return [];
  try {
    const r = await withTimeout(
      Promise.resolve(src.exp.getTopLists()),
      8000,
      `${src.label}排行榜`,
    );
    const data = Array.isArray(r) ? r : [];
    topCache.set(cacheKey, { ts: Date.now(), data });
    return data;
  } catch (e) {
    console.warn(`[subscription] ${src.label}排行榜加载失败：${errorText(e)}`);
    return [];
  }
}

async function buildHome(onlyKey, allGroups) {
  const sources = await getSources();
  const chosen = onlyKey ? sources.filter((s) => s.key === onlyKey) : sources;
  const groups = await Promise.all(chosen.map(async (s) => ({ src: s, groups: await topLists(s) })));

  const sections = [];
  for (const g of groups) {
    const wanted = allGroups ? g.groups : g.groups.slice(0, 1);
    for (const group of wanted) {
      const lists = Array.isArray(group && group.data) ? group.data : [];
      if (!lists.length) continue;
      sections.push({
        title: `${g.src.label} · ${plain(group.title || tr('排行榜'))}`,
        style: 'shelf',
        playlists: lists.slice(0, 12).map((x) => mapTopList(x, g.src)).filter(Boolean),
      });
    }
  }

  const tabs = [];
  if (sources.length > 1) {
    tabs.push({ title: tr('全部'), page: '', selected: !onlyKey });
    for (const s of sources) {
      tabs.push({
        title: s.label,
        page: `src:${s.key}`,
        selected: onlyKey === s.key,
      });
    }
  }
  return { sections, tabs };
}

export async function home() {
  return buildHome('', false);
}

export async function browse(params = {}) {
  const page = str(params.page);
  if (page.startsWith('src:')) return buildHome(page.slice(4), true);
  return buildHome('', true);
}

// ── stream / lyrics ─────────────────────────────────────────────────────────

function qualityFor(q) {
  if (q === 'lossless') return 'super';
  if (q === 'high') return 'high';
  return 'standard';
}

function streamOf(r) {
  if (!r) return null;
  if (typeof r === 'string') return { url: r };
  if (typeof r !== 'object') return null;
  if (r.data && typeof r.data === 'object') return streamOf(r.data);
  if (typeof r.data === 'string') return streamOf(r.data);
  const url = str(r.url || r.src || r.playUrl || '');
  if (!url) return null;
  const out = { url };
  if (r.type) out.type = str(r.type);
  if (r.bitRate) out.bitRate = num(r.bitRate);
  if (r.size) out.size = num(r.size);
  const headers = r.headers || r.header;
  if (headers && typeof headers === 'object') {
    const h = {};
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null) h[String(k)] = String(v);
    }
    if (Object.keys(h).length) out.headers = h;
  }
  if (!out.type) {
    const m = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(url);
    if (m) out.type = m[1].toLowerCase();
  }
  return out;
}

async function mediaFor(src, item, quality, timeoutMs = 50000) {
  if (!src.exp || typeof src.exp.getMediaSource !== 'function') {
    throw pluginError(`${tr('不支持播放')}：${src.label}`, 'unsupported');
  }
  const r = await withTimeout(
    Promise.resolve(src.exp.getMediaSource(item, quality)),
    timeoutMs,
    `${src.label}获取播放地址`,
  );
  return streamOf(r);
}

export async function stream(params = {}) {
  const rec = cacheGet(params.id);
  if (!rec || rec.k !== 't') {
    throw pluginError(tr('找不到这首歌的播放信息，请重新搜索'), 'unavailable');
  }
  const src = await sourceFor(rec.s);
  if (!src) throw pluginError(tr('这首歌所属的音源已不在订阅源里'), 'unavailable');

  const wanted = qualityFor(str(params.quality));
  const tries =
    wanted === 'super'
      ? ['super', 'high', 'standard']
      : wanted === 'high'
        ? ['high', 'standard']
        : ['standard'];
  const deadline = Date.now() + 35000;
  let out = null;
  let lastError = null;

  for (const quality of tries) {
    const left = deadline - Date.now();
    if (left < 2000) break;
    try {
      const r = await mediaFor(src, rec.v, quality, Math.min(35000, left));
      if (r && r.url) {
        out = r;
        out.quality = quality === 'super' ? 'lossless' : quality;
        break;
      }
    } catch (e) {
      lastError = e;
      if (e.code === 'unsupported') break;
      console.warn(
        `[subscription] ${src.label} ${quality} 获取失败：${errorText(e)}`,
      );
    }
  }

  if (!out || !out.url) {
    if (lastError && lastError.code === 'unsupported') throw lastError;
    throw pluginError(
      lastError
        ? `${tr(src.label)}：${errorText(lastError)}`
        : tr('这首歌暂时没有可用的播放地址'),
      'unavailable',
    );
  }
  if (out.url.startsWith('//')) out.url = `https:${out.url}`;
  return out;
}

export async function lyrics(params = {}) {
  const rec = cacheGet(params.id);
  if (!rec || rec.k !== 't') return {};
  let src;
  try {
    src = await sourceFor(rec.s);
  } catch (e) {
    console.warn(`[subscription] 歌词音源加载失败：${errorText(e)}`);
    return {};
  }
  if (!src || typeof src.exp.getLyric !== 'function') return {};
  try {
    const r = await withTimeout(
      Promise.resolve(src.exp.getLyric(rec.v)),
      10000,
      `${src.label}歌词`,
    );
    if (!r) return {};
    if (typeof r === 'string') return { lrc: r };
    const lrc = textValue(r.rawLrc || r.lrc || r.lyric || '');
    if (!lrc) return {};
    const out = { lrc };
    const trans = textValue(r.translation || r.trans || r.tlyric || '');
    if (trans) out.translation = trans;
    return out;
  } catch (e) {
    console.warn(`[subscription] ${src.label}歌词加载失败：${errorText(e)}`);
    return {};
  }
}

// ── album / artist / playlist ───────────────────────────────────────────────

async function fetchDetail(src, rec, page, timeoutMs = 12000) {
  const ms = Math.max(2000, Math.min(12000, Number(timeoutMs) || 12000));
  if (rec.k === 'a') {
    if (typeof src.exp.getAlbumInfo !== 'function') {
      throw pluginError(`${tr('不支持专辑详情')}：${src.label}`, 'unsupported');
    }
    return withTimeout(
      Promise.resolve(src.exp.getAlbumInfo(rec.v, page)),
      ms,
      `${src.label}专辑详情`,
    );
  }
  if (rec.k === 'p') {
    if (typeof src.exp.getMusicSheetInfo !== 'function') {
      throw pluginError(`${tr('不支持歌单详情')}：${src.label}`, 'unsupported');
    }
    return withTimeout(
      Promise.resolve(src.exp.getMusicSheetInfo(rec.v, page)),
      ms,
      `${src.label}歌单详情`,
    );
  }
  if (rec.k === 'l') {
    if (typeof src.exp.getTopListDetail !== 'function') {
      throw pluginError(`${tr('不支持排行榜详情')}：${src.label}`, 'unsupported');
    }
    return withTimeout(
      Promise.resolve(src.exp.getTopListDetail(rec.v, page)),
      ms,
      `${src.label}排行榜详情`,
    );
  }
  return null;
}

async function collectPages(src, rec, maxPages, limit, fromPage = 1, deadline = 0) {
  const out = [];
  const seen = new Set();
  let first = null;
  for (let page = fromPage; page <= maxPages; page++) {
    const left = deadline ? deadline - Date.now() : 12000;
    if (left < 1500) break;
    let r;
    try {
      r = await fetchDetail(src, rec, page, left);
    } catch (e) {
      if (!out.length) throw e;
      console.warn(
        `[subscription] ${src.label}详情第 ${page} 页加载失败：${errorText(e)}`,
      );
      break;
    }
    if (page === fromPage) first = r;
    const list = resultList(r);
    const before = out.length;
    for (const item of list) {
      const key = rawKeyOf(item);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out.push(item);
      if (out.length >= limit) break;
    }
    if (out.length >= limit) break;
    if (!r || r.isEnd === true || !list.length || out.length === before) break;
  }
  return { list: out, first };
}

export async function album(params = {}) {
  const rec = cacheGet(params.id);
  if (!rec || rec.k !== 'a') throw pluginError(tr('找不到这张专辑'), 'unavailable');
  const src = await sourceFor(rec.s);
  if (!src) throw pluginError(tr('这张专辑所属的音源已不在订阅源里'), 'unavailable');

  const pages = await collectPages(src, rec, 3, 90, 1, Date.now() + 10000);
  const albumItem = pages.first && pages.first.albumItem ? pages.first.albumItem : rec.v;
  return {
    album: mapAlbum(albumItem, src) || mapAlbum(rec.v, src),
    tracks: pages.list.map((x) => mapTrack(x, src)).filter(Boolean),
  };
}

export async function artist(params = {}) {
  let rec = cacheGet(params.id);
  let src = rec ? await sourceFor(rec.s) : null;

  // Track/album rows link to artists by name, and those artist records may not
  // have been searched yet (or may have been evicted from the cache). Look the
  // name up in the source's artist search as a fallback.
  if (!rec || rec.k !== 'r') {
    const parts = str(params.id).split(':');
    const sourceKey = parts[1] || '';
    const name = parts.slice(2).join(':');
    if (sourceKey && name) {
      const s = await sourceFor(sourceKey);
      if (s && typeof s.exp.search === 'function') {
        try {
          const found = resultList(
            await withTimeout(
              Promise.resolve(s.exp.search(name, 1, 'artist')),
              15000,
              `${s.label}查找歌手`,
            ),
          );
          const item =
            found.find((x) => plain(x.name || x.title) === name) || found[0];
          if (item) {
            cachePut('r', s.key, name, item);
            rec = { k: 'r', s: s.key, v: item };
            src = s;
          }
        } catch (e) {
          console.warn(`[subscription] ${s.label}查找歌手失败：${errorText(e)}`);
        }
      }
    }
  }

  if (!rec || rec.k !== 'r') throw pluginError(tr('找不到这位歌手'), 'unavailable');
  src = src || (await sourceFor(rec.s));
  if (!src) throw pluginError(tr('这位歌手所属的音源已不在订阅源里'), 'unavailable');
  if (typeof src.exp.getArtistWorks !== 'function') {
    throw pluginError(`${tr('不支持歌手作品')}：${src.label}`, 'unsupported');
  }
  const r = await withTimeout(
    Promise.resolve(src.exp.getArtistWorks(rec.v, 1, 'music')),
    10000,
    `${src.label}歌手作品`,
  );
  return {
    artist: mapArtist(rec.v, src),
    tracks: resultList(r).map((x) => mapTrack(x, src)).filter(Boolean),
    albums: [],
    related: [],
  };
}

export async function playlist(params = {}) {
  const rec = cacheGet(params.id);
  if (!rec || (rec.k !== 'p' && rec.k !== 'l')) {
    throw pluginError(tr('找不到这个歌单'), 'unavailable');
  }
  const src = await sourceFor(rec.s);
  if (!src) throw pluginError(tr('这个歌单所属的音源已不在订阅源里'), 'unavailable');

  const deadline = Date.now() + 10000;
  const firstPage = await collectPages(src, rec, 1, 120, 1, deadline);
  const first = firstPage.first;
  let rows = firstPage.list;
  if ((!first || first.isEnd !== true) && rows.length < 120) {
    try {
      const rest = await collectPages(
        src,
        rec,
        rec.k === 'l' ? 3 : 4,
        120 - rows.length,
        2,
        deadline,
      );
      rows = rows.concat(rest.list);
    } catch (e) {
      console.warn(
        `[subscription] ${src.label}详情后续页加载失败：${errorText(e)}`,
      );
    }
  }
  const tracks = dedupe(
    rows.map((x) => mapTrack(x, src)).filter(Boolean),
    (x) => x.id,
  );

  const sheet = first && first.sheetItem ? first.sheetItem : rec.v;
  const base = mapPlaylist(sheet, src, rec.k) || mapPlaylist(rec.v, src, rec.k);
  if (!base) throw pluginError(tr('歌单信息无效'), 'unavailable');
  base.tracks = tracks;
  if (!base.trackCount) base.trackCount = tracks.length;
  return base;
}

// ── comments ────────────────────────────────────────────────────────────────

function commentTime(v) {
  if (typeof v === 'string' && !/^\d+(?:\.\d+)?$/.test(v.trim())) {
    const t = Date.parse(v);
    if (isFinite(t)) return Math.round(t);
  }
  const n = num(v);
  if (!n) return 0;
  return n > 100000000000 ? Math.round(n) : Math.round(n * 1000);
}

const commentsCache = new Map();

function mapComment(c) {
  if (!c || typeof c !== 'object') return null;
  return {
    id: str(firstValue(c.id, c.commentId)),
    text: plain(c.comment || c.content || c.text || ''),
    user: {
      id: str(firstValue(c.userId, c.uid)),
      name: plain(c.nickName || c.userName || c.nickname || ''),
      imageUrl: str(c.avatar || c.userAvatar || ''),
    },
    time: commentTime(c.time || c.createTime || c.createAt),
    likes: num(c.likeCount ?? c.likesCount ?? c.praiseCount ?? c.likedCount),
    liked: c.liked === true,
  };
}

export async function comments(params = {}) {
  const rec = cacheGet(params.id);
  if (!rec || rec.k !== 't') return { comments: [], more: false };
  let src;
  try {
    src = await sourceFor(rec.s);
  } catch (e) {
    console.warn(`[subscription] 评论音源加载失败：${errorText(e)}`);
    return { comments: [], more: false };
  }
  if (!src || typeof src.exp.getMusicComments !== 'function') {
    return { comments: [], more: false };
  }
  const offset = Math.max(0, num(params.offset));
  const sort = str(params.sort || 'hot');
  const key = `${setting('feed', '')}|${params.id}|${sort}`;
  let st = commentsCache.get(key);
  if (!st || Date.now() - st.ts > 5 * 60 * 1000) {
    st = { items: [], page: 1, done: false, ts: Date.now() };
  }

  let guard = 0;
  const deadline = Date.now() + 10000;
  while (
    !st.done &&
    st.items.length < offset + PAGE_SIZE &&
    guard < 20 &&
    Date.now() < deadline
  ) {
    guard++;
    try {
      const r = await withTimeout(
        Promise.resolve(src.exp.getMusicComments(rec.v, st.page)),
        Math.max(2000, Math.min(10000, deadline - Date.now())),
        `${src.label}评论`,
      );
      const rows = resultList(r);
      if (!rows.length) {
        st.done = true;
        break;
      }
      const before = st.items.length;
      st.items.push(...rows.map(mapComment).filter(Boolean));
      st.items = dedupe(st.items, (x) => x.id);
      st.page++;
      if (r && r.isEnd === true) st.done = true;
      if (st.items.length === before) st.done = true;
    } catch (e) {
      if (!st.items.length) {
        console.warn(`[subscription] ${src.label}评论加载失败：${errorText(e)}`);
        commentsCache.delete(key);
        return { comments: [], more: false };
      }
      break;
    }
  }
  st.ts = Date.now();
  commentsCache.delete(key);
  commentsCache.set(key, st);
  while (commentsCache.size > 16) commentsCache.delete(commentsCache.keys().next().value);

  return {
    comments: st.items.slice(offset, offset + PAGE_SIZE),
    more: !st.done || st.items.length > offset + PAGE_SIZE,
  };
}

// ── test connection ─────────────────────────────────────────────────────────

export async function testConnection(params = {}) {
  const settings = params.settings || {};
  const feedURL = str(settings.feed || setting('feed', '')).trim();
  let feed;
  try {
    feed = await loadFeed({ force: true, url: feedURL });
  } catch (e) {
    throw new Error(tr(errorText(e)));
  }
  const entries = feed.plugins.filter(Boolean);
  if (!entries.length) throw new Error(tr('订阅源里没有可用的音源'));
  const keys = entries.map((e) => sourceKeyOf(e)).filter(Boolean);

  const results = await Promise.all(
    keys.map(async (key) => {
      const entry = entries.find((e) => sourceKeyOf(e) === key);
      if (!entry) return { key, ok: false, error: 'not found' };
      try {
        await loadSource(entry, feed, feedURL, key);
        return { key, ok: true };
      } catch (e) {
        return { key, ok: false, error: errorText(e) };
      }
    }),
  );
  const failed = results.filter((r) => !r.ok);
  if (failed.length === results.length) {
    const first = failed[0];
    throw new Error(
      tr(`音源加载失败：${(first && first.error) || '未知原因'}`),
    );
  }
  const ok = results.length - failed.length;
  const text = tr('订阅源可用，共 {n} 个音源').replace('{n}', String(ok));
  return failed.length
    ? `${text}（${failed.length} 个加载失败）`
    : text;
}
