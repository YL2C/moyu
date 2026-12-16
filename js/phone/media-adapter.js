import { phoneMediaLocal } from '../db.js';
import { assetPattern } from './model.js';

function mediaSettings(value) {
  const url = new URL(value.url.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('请输入不带凭证、参数和锚点的 HTTPS 地址');
  const token = value.token.trim();
  if (!/^[\x21-\x7e]{32,256}$/.test(token)) throw new Error('媒体口令至少需要 32 个字符');
  return { url: url.href.replace(/\/+$/, ''), token };
}
const validAsset = value => {
  if (typeof value !== 'string' || !assetPattern.test(value)) throw new Error('媒体编号无效');
  return value;
};

function waitFor(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

const retryDelays = [500, 1500, 3000];
const maxCachedImages = 80;

async function readImage(response) {
  if (!/^image\/(?:jpeg|png|webp)$/.test(response.headers.get('Content-Type') || '')) {
    await response.body?.cancel();
    throw new Error('媒体服务返回的文件格式无效');
  }
  return response.blob();
}

function safeDetail(message, token) {
  return typeof message === 'string' ? message.replaceAll(token, '[已隐藏]')
    .replace(/https?:\/\/\S+|Bearer\s+\S+/gi, '[已隐藏]').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}

async function httpFailure(response, token) {
  const { status } = response;
  const fallback = { 401: '媒体口令不正确', 403: '媒体服务拒绝访问', 404: '图片不存在',
    413: '媒体大小或尺寸超过限制', 422: '媒体来源或格式不受支持', 502: '媒体服务无法读取上游图片',
    503: '媒体服务繁忙，稍后重试', 504: '媒体服务响应超时' }[status];
  let reason;
  try {
    const type = response.headers.get('Content-Type') || '';
    if (type.includes('json')) {
      const data = await response.json();
      reason = data?.message || data?.error?.message || data?.error || data?.code;
    } else if (type.startsWith('text/plain')) reason = await response.text();
    else await response.body?.cancel();
  } catch { /* Even an unreadable error body has a useful HTTP status. */ }
  const detail = safeDetail(reason, token) || fallback;
  return Object.assign(new Error('媒体服务返回 HTTP ' + status + (detail ? '：' + detail : '')), { status });
}

function backoff(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    function stop() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', stop, { once: true });
  });
}

export function createPhoneMediaAdapter() {
  const entries = new Map();
  let controller = new AbortController();
  let disposed = false;

  function evict(id, entry) {
    if (entries.get(id) === entry) entries.delete(id);
    entry.controller.abort();
    if (entry.url) URL.revokeObjectURL(entry.url);
    entry.url = null;
  }
  function clear() {
    controller.abort();
    for (const [id, entry] of entries) evict(id, entry);
    controller = new AbortController();
  }
  async function request(path, { signal, method = 'GET', body, json = false, retry = true }, read = response => response.json()) {
    if (disposed) throw new Error('Phone 页面已关闭');
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
    const settings = await phoneMediaLocal.get();
    combined.throwIfAborted();
    if (!settings) throw new Error('请先配置 Phone 媒体服务');
    const headers = { Authorization: 'Bearer ' + settings.token };
    if (json) headers['Content-Type'] = 'application/json';
    // Reuse the original FormData/JSON. Only the per-attempt deadline is renewed.
    for (let attempt = 0; ; attempt++) {
      combined.throwIfAborted();
      const deadline = AbortSignal.any([combined, AbortSignal.timeout(30_000)]);
      try {
        const response = await fetch(settings.url + path, { method, body, headers,
          signal: deadline, redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (response.ok) return await read(response);
        throw await httpFailure(response, settings.token);
      } catch (error) {
        combined.throwIfAborted();
        const transient = [502, 503, 504].includes(error.status) ||
          ['TypeError', 'NetworkError', 'TimeoutError', 'AbortError'].includes(error.name);
        if (!retry || !transient || method === 'DELETE' || attempt >= retryDelays.length) {
          if (error.status || !transient) throw error;
          const detail = safeDetail(error.message, settings.token);
          const kind = error.name === 'TimeoutError' ? '媒体服务响应超时' : error.name;
          throw new Error(kind + (detail ? '：' + detail : ''), { cause: error });
        }
        await backoff(retryDelays[attempt], combined);
      }
    }
  }

  async function assetResult(path, input) {
    const value = await request(path, input);
    return { assetId: validAsset(value.assetId), mime: value.mime,
      width: value.width, height: value.height, bytes: value.bytes };
  }

  function retain(assetId, entry) {
    entry.refs++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Loaded URLs belong to the Phone session, including gaps between views.
      if (--entry.refs || entries.get(assetId) !== entry) return;
      if (!entry.url) evict(assetId, entry);
      else trimCache();
    };
  }

  // Map insertion order tracks recency. In-flight reads have no Blob to reclaim.
  function touch(assetId, entry) {
    entries.delete(assetId);
    entries.set(assetId, entry);
    trimCache();
  }

  // Live handles pin a URL until the last view releases it. If all are pinned
  // the cache may briefly exceed the limit, then shrinks on release.
  function trimCache() {
    if (entries.size <= maxCachedImages) return;
    let loaded = 0;
    for (const entry of entries.values()) if (entry.url) loaded++;
    for (const [id, entry] of entries) {
      if (loaded <= maxCachedImages) break;
      if (entry.url && !entry.refs) {
        evict(id, entry);
        loaded--;
      }
    }
  }

  function acquireCachedImage(assetId) {
    const entry = entries.get(assetId);
    if (!entry?.url) return null;
    const release = retain(assetId, entry);
    touch(assetId, entry);
    return { url: entry.url, release };
  }

  return {
    getSettings: async () => (await phoneMediaLocal.get()) ?? null,
    async saveSettings(value) {
      if (disposed) throw new Error('Phone 页面已关闭');
      const settings = value === null ? null : mediaSettings(value);
      await phoneMediaLocal.put(settings);
      clear();
    },
    upload(file, { signal, profile } = {}) {
      const body = new FormData();
      body.append('file', file, 'image');
      return assetResult(profile === 'vision' ? '/media/assets?profile=vision' : '/media/assets', { method: 'POST', body, signal, retry: profile !== 'vision' });
    },
    importUrl(url, { signal } = {}) {
      return assetResult('/media/import', { method: 'POST', body: JSON.stringify({ url }), json: true, signal });
    },
    readImage(assetId, { signal } = {}) {
      return request('/media/assets/' + validAsset(assetId), { signal }, readImage);
    },
    acquireCachedImage,
    invalidateImage(assetId, url) {
      const entry = entries.get(assetId);
      if (entry && entry.url === url) evict(assetId, entry);
    },
    async acquireImage(assetId, { signal } = {}) {
      validAsset(assetId);
      signal?.throwIfAborted();
      if (disposed) throw new Error('Phone 页面已关闭');
      const cached = acquireCachedImage(assetId);
      if (cached) return cached;
      let entry = entries.get(assetId);
      if (!entry) {
        entry = { controller: new AbortController(), refs: 0, url: null };
        entries.set(assetId, entry);
        const loading = entry;
        loading.promise = (async () => {
          const blob = await request('/media/assets/' + assetId, { signal: loading.controller.signal }, readImage);
          loading.controller.signal.throwIfAborted();
          loading.url = URL.createObjectURL(blob);
          touch(assetId, loading);
          return loading.url;
        })();
      }
      const release = retain(assetId, entry);
      try {
        const url = await waitFor(entry.promise, signal);
        entry.controller.signal.throwIfAborted();
        return { url, release };
      } catch (error) { release(); throw error; }
    },
    async delete(assetId, { signal } = {}) {
      validAsset(assetId);
      await request('/media/assets/' + assetId, { method: 'DELETE', signal });
      if (entries.has(assetId)) evict(assetId, entries.get(assetId));
    },
    dispose() {
      disposed = true;
      clear();
    },
  };
}
