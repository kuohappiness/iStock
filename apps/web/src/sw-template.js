// service worker（docs/tasks/skeleton.md 5a 第 1 點）。打包時由 vite.config.ts 填入版本與外殼的檔案清單，輸出成 /sw.js。
// - 預先快取的只有外殼；模組的檔（/assets/ 底下其他的檔）第一次用到時才放進快取。
// - 任何資料都不快取：/api/、/ws 不經過這裡（直接交給瀏覽器），其他不認得的路徑也一樣。
// - 外殼用快取優先：伺服器關掉時 App 照樣打開、顯示連不上（5-11）；新版的 sw.js 換了版本，舊的外殼快取在啟用時刪掉。
const VERSION = /*__VERSION__*/;
const PRECACHE = /*__PRECACHE__*/;
const SHELL = `shell-${VERSION}`;
const MODULES = 'modules';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== SHELL && name !== MODULES) await caches.delete(name);
    // 模組的快取只留這一版還用得到的不容易判斷（模組的檔名帶雜湊、舊的不會再被要）：💡 超過 200 個檔時整個清掉，用到再抓。
    const modules = await caches.open(MODULES);
    if ((await modules.keys()).length > 200) await caches.delete(MODULES);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (path.startsWith('/api/') || path === '/ws') return;
  if (request.mode === 'navigate' || path === '/' || path === '/pair') {
    event.respondWith(caches.open(SHELL).then(async (cache) => (await cache.match('/')) ?? fetch(request)));
    return;
  }
  const shellFile = path === '/manifest.webmanifest' || path.startsWith('/icons/');
  if (!shellFile && !path.startsWith('/assets/')) return;
  event.respondWith((async () => {
    const hit = (await caches.match(request, { cacheName: SHELL })) ?? (await caches.match(request, { cacheName: MODULES }));
    if (hit) return hit;
    const response = await fetch(request);
    if (response.ok && path.startsWith('/assets/')) {
      const copy = response.clone();
      event.waitUntil(caches.open(MODULES).then((cache) => cache.put(request, copy)));
    }
    return response;
  })());
});

// 推播：內容是伺服器加密送來的 JSON（{title, body}，第 5 段只有測試通知，不帶行情）。
self.addEventListener('push', (event) => {
  let message = { title: 'iStock', body: '' };
  try { message = { ...message, ...event.data.json() }; } catch { /* 用預設的字 */ }
  event.waitUntil(self.registration.showNotification(String(message.title), { body: String(message.body), icon: '/icons/icon-192.png' }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (list.length) return list[0].focus();
    return self.clients.openWindow('/');
  })());
});
