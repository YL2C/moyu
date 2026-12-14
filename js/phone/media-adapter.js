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

const busyDelays = [500, 1200, 2500];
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
  async function request(path, { signal, method = 'GET', body, json = false } = {}) {
    if (disposed) throw new Error('Phone 页面已关闭');
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
    const settings = await phoneMediaLocal.get();
    combined.throwIfAborted();
    if (!settings) throw new Error('请先配置 Phone 媒体服务');
    const headers = { Authorization: 'Bearer ' + settings.token };
    if (json) headers['Content-Type'] = 'application/json';
    let response;
    for (let attempt = 0; ; attempt++) {
      response = await fetch(settings.url + path, { method, body, headers,
        signal: combined, redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (response.status !== 503 || method === 'DELETE' || attempt >= busyDelays.length) break;
      await response.body?.cancel();
      await backoff(busyDelays[attempt], combined);
    }
    if (!response.ok) {
      await response.body?.cancel();
      const reason = { 401: '媒体口令不正确', 403: '媒体服务拒绝访问', 404: '图片不存在',
        413: '媒体大小或尺寸超过限制', 422: '媒体来源或格式不受支持', 502: '媒体服务无法读取上游图片', 503: '媒体服务繁忙，稍后重试' }[response.status];
      throw Object.assign(new Error('媒体服务返回 HTTP ' + response.status + (reason ? '：' + reason : '')), { status: response.status });
    }
    return response;
  }

  async function assetResult(path, input) {
    const value = await (await request(path, input)).json();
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
      if (!--entry.refs && !entry.url && entries.get(assetId) === entry) evict(assetId, entry);
    };
  }

  function acquireCachedImage(assetId) {
    const entry = entries.get(assetId);
    return entry?.url ? { url: entry.url, release: retain(assetId, entry) } : null;
  }

  return {
    getSettings: async () => (await phoneMediaLocal.get()) ?? null,
    async saveSettings(value) {
      if (disposed) throw new Error('Phone 页面已关闭');
      const settings = value === null ? null : mediaSettings(value);
      await phoneMediaLocal.put(settings);
      clear();
    },
    upload(file, { signal } = {}) {
      const body = new FormData();
      body.append('file', file, 'image');
      return assetResult('/media/assets', { method: 'POST', body, signal });
    },
    importUrl(url, { signal } = {}) {
      return assetResult('/media/import', { method: 'POST', body: JSON.stringify({ url }), json: true, signal });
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
          const response = await request('/media/assets/' + assetId, { signal: loading.controller.signal });
          if (!/^image\/(?:jpeg|png|webp)$/.test(response.headers.get('Content-Type') || '')) {
            await response.body?.cancel();
            throw new Error('媒体服务返回的文件格式无效');
          }
          const blob = await response.blob();
          loading.controller.signal.throwIfAborted();
          loading.url = URL.createObjectURL(blob);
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
      await (await request('/media/assets/' + assetId, { method: 'DELETE', signal })).json();
      if (entries.has(assetId)) evict(assetId, entries.get(assetId));
    },
    dispose() {
      disposed = true;
      clear();
    },
  };
}
