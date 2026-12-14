// 墨游 · 离线缓存
// 只缓存本站的页面文件；API 请求一律不经过缓存。
// 先向服务器核验最新文件，取不到再用离线缓存；安装时绕过 HTTP 旧缓存。
const CACHE_PREFIX = 'moyu-yl2c-personal-';
const CACHE = CACHE_PREFIX + '0.6.16-personal.75-phone-v1.1.3';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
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
  './js/main.js',
  './js/util.js',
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
  './server/vertex-policy.mjs',
  './js/discuss.js',
  './js/deeptalk.js',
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
  './js/views/settings.js',
  './js/views/migration.js',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(ASSETS.map((path) => new Request(new URL(path, self.location.href), { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function timeout(ms) {
  return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 不碰 API 和其他网站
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
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() =>
        caches.open(CACHE).then(async (c) => (await c.match(req, { ignoreSearch: true })) || c.match('./index.html'))
      )
  );
});
