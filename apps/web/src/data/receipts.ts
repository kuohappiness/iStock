// 手機收到推播的時間（docs/tasks/first-release-batch1.md 第 4 段 4b，B1-4-10）：service worker 在 push 事件記在快取裡
// （sw-template.js），這裡在連上之後拿出來交回伺服器，交出去就刪掉（量測用，掉了不補）。
export const RECEIPTS_CACHE = 'push-receipts';
const MAX_RECEIPTS = 100;

export interface Receipt {
  eventId: number;
  /** 收到推播的時間（裝置的時鐘，epoch 毫秒）。 */
  at: number;
}

export async function takeReceipts(): Promise<Receipt[]> {
  // 沒收過推播就沒有這個快取：不要為了看一眼而開一個空的出來。
  if (typeof caches === 'undefined' || !(await caches.has(RECEIPTS_CACHE))) return [];
  const cache = await caches.open(RECEIPTS_CACHE);
  const out: Receipt[] = [];
  for (const request of await cache.keys()) {
    const match = /^\/receipts\/(\d{1,15})$/.exec(new URL(request.url).pathname);
    const response = await cache.match(request);
    await cache.delete(request);
    const at = Number(await response?.text());
    if (match && Number.isFinite(at) && out.length < MAX_RECEIPTS) out.push({ eventId: Number(match[1]), at });
  }
  return out;
}
