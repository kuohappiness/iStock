// 探針的 service worker：只處理推播，不快取任何東西（每次都拿最新的頁面）。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = { title: 'iStock 探針', body: '測試通知' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    // 內容讀不懂時照樣顯示：iOS 收到推播卻不顯示通知，之後可能不再送。
  }
  event.waitUntil(self.registration.showNotification(String(data.title), { body: String(data.body), tag: 'istock-probe' }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (all.length) return all[0].focus();
    return self.clients.openWindow('/');
  })());
});
