// MusicFree plugin loader + compatibility shims.
//
// The feed is a MusicFree subscription index: { baseUrl, plugins: [{ file, url, platform, version }] }.
// Each listed .js is a CommonJS bundle that expects two modules (`axios` and `crypto-js`) and an `env`
// object. We evaluate it inside this YesPlayMusic plugin and proxy those modules onto the host APIs.
//
// Only trusted feeds should be used: the downloaded JavaScript runs with this plugin's permissions.

const FEED_KEY = 'feed.v1';
const SCRIPT_META = 'script.v1';
const FEED_TTL = 6 * 60 * 60 * 1000;
const SCRIPT_TTL = 30 * 24 * 60 * 60 * 1000;
const MAX_SCRIPT = 4 << 20;

const evalCache = new Map();

export function sourceKeyOf(entry) {
  const file = String(entry && entry.file ? entry.file : '')
    .split(/[?#]/)[0]
    .split('/')
    .pop()
    .replace(/\.(?:c|m)?js$/i, '');
  if (file) return file.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  return String((entry && (entry.platform || entry.name)) || 'source')
    .toLowerCase()
    .replace(/^one-/, '')
    .replace(/[^a-z0-9_-]+/g, '-');
}

export function sourceLabelOf(key, entry) {
  const name = String((entry && (entry.name || entry.platform)) || key).trim();
  return name || key;
}

export function resolveEntryURL(entry, feed, feedURL) {
  let raw = String((entry && (entry.url || entry.file)) || '');
  if (!raw) throw new Error('订阅项缺少 url');
  if (/^https?:\/\//i.test(raw)) return raw;
  let base = String((feed && feed.baseUrl) || feedURL || '');
  if (!base) throw new Error('订阅源缺少 baseUrl');
  try {
    return new URL(raw, base).href;
  } catch (_) {
    throw new Error(`无法解析插件地址：${raw}`);
  }
}

function fetchTimeout(url, init, ms) {
  let signal = init && init.signal;
  if (!signal && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
    signal = AbortSignal.timeout(ms || 20000);
  }
  return fetch(url, { ...(init || {}), signal });
}

async function fetchRetry(url, init, ms, attempts = 2) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetchTimeout(url, init, ms);
      if (r.status >= 500 && i + 1 < attempts) {
        try {
          await r.text();
        } catch (_) {}
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      return r;
    } catch (e) {
      last = e;
      if (i + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  throw last || new Error('网络请求失败');
}

function isObject(v) {
  return v !== null && typeof v === 'object';
}

function textOfError(e) {
  if (!e) return '未知错误';
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return '请求超时';
  return e.message ? String(e.message) : String(e);
}

export async function loadFeed({ force = false, url = '' } = {}) {
  let feedURL = String(url || host.setting('feed') || '').trim();
  if (!feedURL) {
    const e = new Error('请先在插件设置里填写订阅源地址');
    e.code = 'setup';
    throw e;
  }
  if (!/^https?:\/\//i.test(feedURL)) {
    const e = new Error('订阅源地址必须是 http(s) 链接');
    e.code = 'setup';
    throw e;
  }

  const saved = host.storage.get(FEED_KEY);
  const fresh =
    isObject(saved) &&
    saved.url === feedURL &&
    isObject(saved.data) &&
    Date.now() - Number(saved.ts || 0) < FEED_TTL;
  if (!force && fresh) return { ...saved.data, url: feedURL };

  try {
    const r = await fetchRetry(
      feedURL,
      { headers: { accept: 'application/json, text/plain, */*' } },
      5000,
    );
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    let text = await r.text();
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const data = JSON.parse(text);
    if (!isObject(data) || !Array.isArray(data.plugins)) {
      throw new Error('不是 MusicFree 插件订阅源（缺少 plugins 数组）');
    }
    if (!data.plugins.length) throw new Error('订阅源里没有插件');
    try {
      host.storage.set(FEED_KEY, { url: feedURL, ts: Date.now(), data });
    } catch (e) {
      console.warn(`[subscription] 缓存订阅源失败：${textOfError(e)}`);
    }
    return { ...data, url: feedURL };
  } catch (e) {
    if (isObject(saved) && saved.url === feedURL && isObject(saved.data)) {
      console.warn(`[subscription] 读取订阅源失败，使用缓存：${textOfError(e)}`);
      return { ...saved.data, url: feedURL };
    }
    const err = new Error(`读取订阅源失败：${textOfError(e)}`);
    throw err;
  }
}

function scriptMeta() {
  const v = host.storage.get(SCRIPT_META);
  return isObject(v) ? v : {};
}

async function loadScript(entry, feed, feedURL, key) {
  const url = resolveEntryURL(entry, feed, feedURL);
  const version = String(entry.version || '');
  const meta = scriptMeta()[key];
  const file = `scripts/${key}.js`;
  const anyCached = host.files.readText(file);
  const cached =
    isObject(meta) && meta.url === url && meta.version === version
      ? anyCached
      : null;

  if (cached && Date.now() - Number(meta.ts || 0) < SCRIPT_TTL) return cached;

  try {
    const r = await fetchRetry(url, { headers: { accept: '*/*' } }, 4000);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    let code = await r.text();
    if (code.charCodeAt(0) === 0xfeff) code = code.slice(1);
    if (!code || code.length > MAX_SCRIPT) {
      throw new Error('插件脚本为空或超过 4 MB');
    }
    if (/^\s*</.test(code)) {
      throw new Error('下载到的不是 MusicFree 插件脚本');
    }
    try {
      host.files.write(file, code);
      const all = scriptMeta();
      all[key] = { url, version, ts: Date.now() };
      host.storage.set(SCRIPT_META, all);
    } catch (e) {
      console.warn(`[subscription] 缓存 ${key} 脚本失败：${textOfError(e)}`);
    }
    return code;
  } catch (e) {
    if (anyCached) {
      console.warn(`[subscription] 更新 ${key} 脚本失败，继续使用缓存：${textOfError(e)}`);
      return anyCached;
    }
    throw new Error(`下载 ${key} 音源失败：${textOfError(e)}`);
  }
}

export async function loadSource(entry, feed, feedURL, key) {
  const url = resolveEntryURL(entry, feed, feedURL);
  const cacheKey = `${key}|${entry.version || ''}|${url}`;
  if (evalCache.has(cacheKey)) return evalCache.get(cacheKey);

  const code = await loadScript(entry, feed, feedURL, key);
  const module = { exports: {} };
  const exportsObj = module.exports;
  const require = makeRequire();
  const env = { appVersion: '9.0.0', os: 'android', lang: 'zh-CN' };

  let fn;
  try {
    fn = new Function(
      'require',
      'module',
      'exports',
      'env',
      'global',
      `${code}\n;return module.exports;`,
    );
  } catch (e) {
    throw new Error(`${key} 音源语法错误：${textOfError(e)}`);
  }

  try {
    fn(require, module, exportsObj, env, globalThis);
  } catch (e) {
    throw new Error(`${key} 音源初始化失败：${textOfError(e)}`);
  }

  let exp = module.exports;
  if (
    (!isObject(exp) || !Object.keys(exp).length) &&
    isObject(exportsObj) &&
    Object.keys(exportsObj).length
  ) {
    exp = exportsObj;
  }
  if (!isObject(exp)) throw new Error(`${key} 音源没有导出对象`);
  if (!exp.platform) exp.platform = entry.platform || key;
  if (!exp.version) exp.version = entry.version || '';

  const usable = ['search', 'getMediaSource', 'getLyric', 'getTopLists', 'getTopListDetail']
    .some((n) => typeof exp[n] === 'function');
  if (!usable) throw new Error(`${key} 音源没有可用的导出函数`);

  evalCache.set(cacheKey, exp);
  return exp;
}

// ── axios shim ──────────────────────────────────────────────────────────────

function headerPairs(h) {
  if (!h) return [];
  if (Array.isArray(h)) return h;
  if (typeof h.forEach === 'function' && typeof h.get === 'function') {
    const out = [];
    h.forEach((v, k) => out.push([k, v]));
    return out;
  }
  return Object.entries(h);
}

function flattenHeaders(h, method) {
  const out = {};
  const put = (k, v) => {
    if (v !== undefined && v !== null) out[k] = String(v);
  };
  const pairs = headerPairs(h);
  const skip = new Set([
    'common',
    'get',
    'post',
    'put',
    'patch',
    'delete',
    'head',
    'options',
  ]);
  for (const [k, v] of pairs) {
    if (!skip.has(String(k).toLowerCase())) put(k, v);
  }
  for (const group of ['common', method]) {
    if (!group) continue;
    const g = h && h[group];
    if (g) for (const [k, v] of headerPairs(g)) put(k, v);
  }
  return out;
}

function getHeader(h, name) {
  const want = String(name).toLowerCase();
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === want) return String(v);
  }
  return '';
}

function setHeader(h, name, value) {
  const want = String(name).toLowerCase();
  for (const k of Object.keys(h)) {
    if (k.toLowerCase() === want) delete h[k];
  }
  h[name] = String(value);
}

function encodeParam(v) {
  return encodeURIComponent(v).replace(/%20/g, '+');
}

function appendParams(out, value, key) {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const v of value) appendParams(out, v, `${key}[]`);
    return;
  }
  if (value instanceof Date) {
    out.push(`${encodeParam(key)}=${encodeParam(value.toISOString())}`);
    return;
  }
  if (typeof value === 'object') {
    for (const k of Object.keys(value)) {
      appendParams(out, value[k], key ? `${key}[${k}]` : k);
    }
    return;
  }
  out.push(`${encodeParam(key)}=${encodeParam(String(value))}`);
}

function buildURL(url, params, serializer) {
  if (params === null || params === undefined) return url;
  let qs = '';
  if (typeof serializer === 'function') {
    qs = serializer(params);
  } else if (serializer && typeof serializer.serialize === 'function') {
    qs = serializer.serialize(params);
  } else if (typeof params === 'string') {
    qs = params.replace(/^\?/, '');
  } else if (typeof params.toString === 'function' && params.constructor === URLSearchParams) {
    qs = params.toString();
  } else {
    const out = [];
    appendParams(out, params, '');
    qs = out.join('&');
  }
  if (!qs) return url;
  const hash = url.indexOf('#');
  const base = hash >= 0 ? url.slice(0, hash) : url;
  const tail = hash >= 0 ? url.slice(hash) : '';
  return `${base}${base.includes('?') ? '&' : '?'}${qs}${tail}`;
}

function responseHeaders(h) {
  const out = {};
  if (h && typeof h.forEach === 'function') {
    h.forEach((v, k) => {
      out[String(k).toLowerCase()] = String(v);
    });
  }
  return out;
}

export function createAxios() {
  return makeAxios({ headers: { common: {} } });
}

function makeAxios(defaults) {
  async function request(config) {
    const cfg = { ...defaults, ...(config || {}) };
    const method = String(cfg.method || 'get').toUpperCase();
    let url = String(cfg.url || '');
    if (cfg.baseURL && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      url = `${String(cfg.baseURL).replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
    }
    url = buildURL(url, cfg.params, cfg.paramsSerializer);

    const headers = flattenHeaders(defaults.headers, method.toLowerCase());
    const ownHeaders = flattenHeaders(cfg.headers, method.toLowerCase());
    for (const [k, v] of Object.entries(ownHeaders)) setHeader(headers, k, v);
    if (cfg.auth && cfg.auth.username !== undefined) {
      const user = String(cfg.auth.username || '');
      const pass = String(cfg.auth.password || '');
      setHeader(headers, 'Authorization', `Basic ${btoa(`${user}:${pass}`)}`);
    }

    let body;
    if (method !== 'GET' && method !== 'HEAD' && cfg.data !== undefined && cfg.data !== null) {
      const ct = getHeader(headers, 'content-type');
      const data = cfg.data;
      if (typeof data === 'string' || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        body = data;
      } else if (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams) {
        body = data.toString();
        if (!ct) setHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded;charset=UTF-8');
      } else if (ct.toLowerCase().includes('application/x-www-form-urlencoded')) {
        const out = [];
        appendParams(out, data, '');
        body = out.join('&');
      } else {
        body = JSON.stringify(data);
        if (!ct) setHeader(headers, 'Content-Type', 'application/json;charset=utf-8');
      }
    }

    let signal = cfg.signal;
    let timer = null;
    if (!signal && cfg.timeout > 0) {
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        signal = AbortSignal.timeout(Number(cfg.timeout));
      } else if (typeof AbortController !== 'undefined') {
        const ctl = new AbortController();
        signal = ctl.signal;
        timer = setTimeout(() => ctl.abort(), Number(cfg.timeout));
      }
    }

    let res = null;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(url, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? undefined : body,
          signal,
        });
        if (
          res.status >= 500 &&
          res.status !== 501 &&
          attempt === 0 &&
          typeof cfg.validateStatus !== 'function'
        ) {
          try {
            await res.text();
          } catch (_) {}
          res = null;
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        break;
      } catch (e) {
        lastError = e;
        const aborted = e && (e.name === 'AbortError' || e.name === 'TimeoutError');
        if (aborted || attempt === 2) break;
        await new Promise((r) => setTimeout(r, 350));
      }
    }
    if (!res) {
      if (timer) clearTimeout(timer);
      const e = lastError;
      const err = new Error(
        e && (e.name === 'AbortError' || e.name === 'TimeoutError')
          ? `请求超时：${method} ${url}`
          : `网络错误：${textOfError(e)}`,
      );
      err.code = 'ERR_NETWORK';
      err.config = cfg;
      let hostName = '';
      try {
        hostName = new URL(url).host;
      } catch (_) {}
      console.warn(
        `[subscription] ${method} ${hostName} 请求失败：${textOfError(e)}`,
      );
      throw err;
    }
    if (timer) clearTimeout(timer);

    const status = res.status;
    let data;
    try {
      if (cfg.responseType === 'arraybuffer' || cfg.responseType === 'blob') {
        data = await res.arrayBuffer();
      } else {
        let text = await res.text();
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        if (cfg.responseType === 'text') {
          data = text;
        } else {
          try {
            data = text ? JSON.parse(text) : text;
          } catch (_) {
            data = text;
          }
        }
      }
    } catch (e) {
      const err = new Error(`读取响应失败：${textOfError(e)}`);
      err.code = 'ERR_BAD_RESPONSE';
      err.config = cfg;
      throw err;
    }

    const response = {
      data,
      status,
      statusText: res.statusText || '',
      headers: responseHeaders(res.headers),
      config: cfg,
      request: {},
    };
    const validate =
      typeof cfg.validateStatus === 'function'
        ? cfg.validateStatus
        : (s) => s >= 200 && s < 300;
    if (!validate(status)) {
      const err = new Error(`请求失败（HTTP ${status}）`);
      err.code = 'ERR_BAD_RESPONSE';
      err.response = response;
      err.config = cfg;
      throw err;
    }
    return response;
  }

  const instance = (config) => request(config);
  for (const m of ['get', 'delete', 'head', 'options']) {
    instance[m] = (url, config) => request({ ...(config || {}), url, method: m });
  }
  for (const m of ['post', 'put', 'patch']) {
    instance[m] = (url, data, config) => request({ ...(config || {}), url, data, method: m });
  }
  instance.request = request;
  instance.create = (cfg) =>
    makeAxios({
      ...defaults,
      ...(cfg || {}),
      headers: { ...(defaults.headers || {}), ...((cfg && cfg.headers) || {}) },
    });
  instance.defaults = defaults;
  instance.interceptors = {
    request: { use() {}, eject() {} },
    response: { use() {}, eject() {} },
  };
  instance.getUri = (config) => {
    const cfg = { ...defaults, ...(config || {}) };
    let url = String(cfg.url || '');
    if (cfg.baseURL && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      url = `${String(cfg.baseURL).replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
    }
    return buildURL(url, cfg.params, cfg.paramsSerializer);
  };
  instance.all = (ps) => Promise.all(ps);
  instance.spread = (fn) => (arr) => fn(...arr);
  instance.isAxiosError = (e) => !!(e && e.config && (e.response || e.code));
  instance.default = instance;
  return instance;
}

// ── crypto-js shim ─────────────────────────────────────────────────────────

function utf8Bytes(text) {
  return Array.from(new TextEncoder().encode(String(text)));
}

function utf8Text(bytes) {
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function hexBytes(hex) {
  const s = String(hex).replace(/[^0-9a-f]/gi, '');
  const out = [];
  for (let i = 0; i + 1 < s.length; i += 2) out.push(parseInt(s.slice(i, i + 2), 16));
  return out;
}

function bytesHex(bytes) {
  let out = '';
  for (const b of bytes) out += (b < 16 ? '0' : '') + b.toString(16);
  return out;
}

function bytesBase64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function base64Bytes(s) {
  const text = atob(String(s).replace(/\s+/g, ''));
  const out = [];
  for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i));
  return out;
}

function wordArrayText(value) {
  if (value && value.__bytes) return utf8Text(value.__bytes);
  if (typeof value === 'string') return value;
  if (value && typeof value.__utf8 === 'string') return value.__utf8;
  if (value && typeof value.toString === 'function') return value.toString();
  return String(value);
}

export function createCrypto() {
  const enc = {};

  const wordArray = (bytes) => {
    const arr = {
      __bytes: bytes,
      sigBytes: bytes.length,
      toString(encoder) {
        if (encoder === enc.Utf8) return utf8Text(bytes);
        if (encoder === enc.Hex) return bytesHex(bytes);
        if (encoder === enc.Base64) return bytesBase64(bytes);
        if (encoder === enc.Latin1) {
          let s = '';
          for (const b of bytes) s += String.fromCharCode(b);
          return s;
        }
        return bytesHex(bytes);
      },
      concat(other) {
        if (!other || !other.__bytes) return this;
        this.__bytes = this.__bytes.concat(other.__bytes);
        this.sigBytes = this.__bytes.length;
        return this;
      },
      clone() {
        return wordArray(this.__bytes.slice());
      },
    };
    return arr;
  };

  enc.Hex = {
    parse: (s) => wordArray(hexBytes(s)),
    stringify: (w) => bytesHex(w.__bytes || []),
  };
  enc.Utf8 = {
    parse: (s) => wordArray(utf8Bytes(s)),
    stringify: (w) => utf8Text(w.__bytes || []),
  };
  enc.Latin1 = {
    parse: (s) => wordArray(Array.from(String(s), (c) => c.charCodeAt(0) & 0xff)),
    stringify: (w) => {
      let s = '';
      for (const b of w.__bytes || []) s += String.fromCharCode(b);
      return s;
    },
  };
  enc.Base64 = {
    parse: (s) => wordArray(base64Bytes(s)),
    stringify: (w) => bytesBase64(w.__bytes || []),
  };

  const MD5 = (input) => {
    const text =
      input && input.__bytes ? utf8Text(input.__bytes) : wordArrayText(input);
    const digest = host.crypto.md5(text);
    return {
      toString: () => digest,
      valueOf: () => digest,
    };
  };

  const AES = {
    encrypt(message, key, options) {
      const text = wordArrayText(message);
      const pass = wordArrayText(key);
      const out = host.crypto.aesEcbEncrypt(pass, text);
      return {
        toString: () => out,
        ciphertext: wordArray(hexBytes(out)),
      };
    },
    decrypt() {
      throw new Error('crypto-js AES.decrypt 暂不支持');
    },
  };

  return {
    MD5,
    HmacMD5: MD5,
    enc,
    AES,
    mode: { ECB: { name: 'ECB' }, CBC: { name: 'CBC' } },
    pad: { Pkcs7: { name: 'Pkcs7' }, NoPadding: { name: 'NoPadding' } },
    lib: { WordArray: { create: (b) => wordArray(b || []) } },
  };
}

function makeRequire() {
  const axios = createAxios();
  const crypto = createCrypto();
  return (name) => {
    if (name === 'axios') return axios;
    if (name === 'crypto-js') return crypto;
    throw new Error(`不支持的模块：${name}`);
  };
}

// ── helpers ────────────────────────────────────────────────────────────────

export function errorText(e) {
  return textOfError(e);
}

export function pluginError(message, code) {
  const e = new Error(message);
  if (code) e.code = code;
  return e;
}

export function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let timer = setTimeout(() => {
      timer = null;
      reject(new Error(`${label}超时`));
    }, ms);
    Promise.resolve(promise).then(
      (v) => {
        if (timer) clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (timer) clearTimeout(timer);
        reject(e);
      },
    );
  });
}
