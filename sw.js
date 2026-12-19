// 墨游 · 离线缓存
// 只缓存本站的页面文件；API 请求一律不经过缓存。
// 先向服务器核验最新文件，取不到再用离线缓存；安装时绕过 HTTP 旧缓存。
const CACHE_PREFIX = 'moyu-yl2c-personal-';
const APP_VERSION = '0.6.16-personal.75-phone-v1.1.16';
const CACHE = CACHE_PREFIX + APP_VERSION;
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/main.js',
  './js/util.js',
  './js/pwa-update.js',
];
const OPTIONAL_ASSETS = [
  './assets/phone/settings.png',
  './assets/phone/wallpaper.jpg',
  './assets/phone/wechat.png',
  './assets/phone/weibo.png',
  './js/phone/api-adapter.js',
  './js/phone/context-adapter.js',
  './js/phone/connection-settings.js',
  './js/phone/icons.js',
  './js/phone/image-adapter.js',
  './js/phone/image-card.js',
  './js/phone/image-provider.js',
  './js/phone/image-settings.js',
  './js/phone/media-adapter.js',
  './js/phone/media-settings.js',
  './js/phone/model.js',
  './js/phone/shell.js',
  './js/phone/storage-adapter.js',
  './js/phone/wechat.js',
  './js/phone/wechat-chat.js',
  './js/phone/wechat-directory.js',
  './js/phone/wechat-dom.js',
  './js/phone/wechat-moments.js',
  './js/phone/wechat-service.js',
  './css/phone.css',
  './js/phone/identity-settings.js',
  './js/phone/social-service.js',
  './js/phone/social-app.js',
  './js/phone/community-service.js',
  './js/phone/generated-json.js',
  './js/phone/phone-actions.js',
  './js/phone/session-tasks.js',
  './js/phone/phone-controls.js',
  './js/phone/rednote-adapter.js',
  './js/phone/weibo-view.js',
  './css/phone-wechat.css',
  './css/phone-social.css',
  './css/phone-v11.css',
  './js/views/phone.js',
  './css/patent.css',
  './css/deeptalk.css',
  './assets/kinghwa-old-song.css',
  './assets/paper-grain.jpg',
  './js/state.js',
  './js/reading-fonts.js',
  './js/db.js',
  './js/backup-store.js',
  './js/cloud-backup.js',
  './js/views/cloud-backup.js',
  './js/vault-crypto.js',
  './js/vault-data.js',
  './js/vault-backup.js',
  './js/views/vault-backup.js',
  './js/views/vault-preview.js',
  './js/migration.js',
  './js/personal.js',
  './js/inline.js',
  './js/rules.js',
  './js/preset-docx.js',
  './js/attachments.js',
  './js/protagonist.js',
  './js/api.js',
  './js/flex-tool-check.js',
  './js/reasoning.js',
  './js/relay.js',
  './js/background.js',
  './js/prompt.js',
  './js/prompt-cache.js',
  './js/parse.js',
  './js/cost.js',
  './js/fanwai.js',
  './js/extra-recall.js',
  './js/extra-playbooks.js',
  './js/extra-layout.js',
  './js/extra-options.js',
  './js/memory.js',
  './js/story-recall.js',
  './js/story-guests.js',
  './js/story-guest-recall.js',
  './js/exporter.js',
  './js/tavern.js',
  './js/vertex.js',
  './js/vertex-routes.js',
  './server/vertex-policy.mjs', // Shared browser/relay module imported by js/api.js.
  './js/discuss.js',
  './js/deeptalk.js',
  './js/deeptalk-images.js',
  './js/long-term-memory-data.js',
  './js/long-term-memory.js',
  './js/long-term-memory-recall.js',
  './js/long-term-write-rules.js',
  './js/long-term-writer.js',
  './js/views/long-term-memory.js',
  './js/deeptalk-context.js',
  './js/deeptalk-window.js',
  './js/deeptalk-timeline.js',
  './js/deeptalk-history.js',
  './js/deeptalk-search-tool.js',
  './js/deeptalk-web-search.js',
  './js/deeptalk-materials.js',
  './js/deeptalk-topics.js',
  './js/deeptalk-story-recall.js',
  './js/deeptalk-story-index.js',
  './js/deeptalk-memory.js',
  './js/views/document-reader.js',
  './js/views/discuss.js',
  './js/views/deeptalk.js',
  './js/views/deeptalk-library.js',
  './js/views/attachment-ui.js',
  './js/views/rules-ui.js',
  './js/views/word-import.js',
  './js/views/library.js',
  './js/views/story-edit.js',
  './js/views/story.js',
  './js/views/extras.js',
  './js/views/memory.js',
  './js/views/chars.js',
  './js/views/story-guests.js',
  './js/views/packs-ui.js',
  './js/views/play.js',
  './js/views/play-status.js',
  './js/views/play-journal.js',
  './js/views/settings.js',
  './js/views/migration.js',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

function assetRequest(path, signal) {
  return new Request(new URL(path, self.location.href), { cache: 'reload', signal });
}

async function cacheOptional(cache) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const results = await Promise.allSettled(OPTIONAL_ASSETS.map(async path => cache.add(assetRequest(path, controller.signal))));
    const failed = OPTIONAL_ASSETS.filter((_, index) => results[index].status === 'rejected');
    if (failed.length) console.warn('[墨游 PWA] 可选资源预缓存失败', failed);
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      await cache.addAll(CORE_ASSETS.map(path => assetRequest(path, controller.signal)));
    } finally {
      clearTimeout(timer);
    }
    await cacheOptional(cache);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    await self.clients.claim();
    try {
      const keys = await caches.keys();
      await Promise.allSettled(keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE).map(key => caches.delete(key)));
    } catch (error) { console.warn('[墨游 PWA] 旧缓存清理失败', error); }
  })());
});

self.addEventListener('message', event => {
  if (event.data?.type === 'moyu:pwa-version') event.ports[0]?.postMessage({ version: APP_VERSION });
});

function timeout(ms) {
  return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname === new URL(self.location.href).pathname) return;
  // 启用纸书主题后按字形范围加载字体，不受普通在线资源的 4 秒回退限制。
  if (req.destination === 'font' && /\/assets\/kinghwa-old-song-v\d+-\d+\.woff2$/.test(url.pathname)) {
    e.respondWith(caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      if (cached) return cached;
      const response = await fetch(req);
      if (response.ok) await cache.put(req, response.clone()).catch(() => {});
      return response;
    }));
    return;
  }
  e.respondWith(
    Promise.race([fetch(req, { cache: 'no-cache' }), timeout(4000)])
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') return (await cache.match('./index.html')) ?? Response.error();
        return Response.error();
      })
  );
});
