// 網頁 App 換新版（apps/web/src/update.ts；升級規劃第 3 題）：伺服器換了新版的網頁 App，開著的 App 出現「有新版本，點一下更新」，
// 點了就是新版的外殼；第一次安裝時不出現。伺服器的網頁 App 資料夾用一份複本，測試裡改它就是換新版。
// 跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { DESKTOP, DIST, launchBrowser, pairedPage, startServer } from './harness.ts';
import type { E2EServer } from './harness.ts';

let root: string;
let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'istock-web-'));
  cpSync(DIST, root, { recursive: true });
  server = await startServer({ instruments: 20, startAt: '10:00', webRoot: root });
  browser = await launchBrowser();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
  rmSync(root, { recursive: true, force: true });
});

const shellCaches = (p: Page) => p.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('shell-')));
const marker = (p: Page) => p.evaluate(() => document.querySelector('meta[name="e2e-release"]')?.getAttribute('content') ?? null);

/** 換新版：sw.js 換一個版本，index.html 加一個標記（只改 index.html 的內容，檔名不變）。 */
function release(name: string): string {
  const sw = join(root, 'sw.js');
  const version = `e2e-${name}`;
  writeFileSync(sw, readFileSync(sw, 'utf8').replace(/const VERSION = "[^"]*";/, `const VERSION = "${version}";`));
  const html = join(root, 'index.html');
  const original = readFileSync(html, 'utf8').replace(/<meta name="e2e-release"[^>]*>/, '');
  writeFileSync(html, original.replace('<head>', `<head><meta name="e2e-release" content="${name}">`));
  return `shell-${version}`;
}

test('第一次安裝：service worker 在打開的頁面上接手，不出現更新的提示', async () => {
  // 第一次打開（配對頁）時還沒有 service worker，裝好後接手的就是這一頁。
  const fresh = await browser.newContext({ ...DESKTOP, baseURL: server.origin });
  try {
    const p = await fresh.newPage();
    await p.goto('/');
    await p.waitForSelector('#pair-code');
    await p.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15_000 });
    await p.waitForTimeout(500);
    assert.equal(await p.locator('.update-banner').count(), 0);
    assert.equal((await shellCaches(p)).length, 1);
  } finally {
    await fresh.close();
  }
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15_000 });
  assert.equal(await page.locator('.update-banner').count(), 0);
});

test('伺服器換了新版：切回前景時發現，出現提示；點了重新載入，拿到的是新版的外殼', async () => {
  const shell = release('v2');
  // 從背景切回前景（主畫面 App 多半是這樣回來的，不會重新打開）。
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const banner = page.locator('.update-banner');
  await banner.waitFor({ timeout: 15_000 });
  assert.equal(await banner.textContent(), '有新版本，點一下更新');
  assert.equal(await marker(page), null, '點之前畫面還是舊的');
  await Promise.all([page.waitForEvent('load'), banner.click()]);
  await page.waitForSelector('[data-panel="watchlist"]', { timeout: 15_000 });
  assert.equal(await marker(page), 'v2');
  assert.deepEqual(await shellCaches(page), [shell]);
  assert.equal(await page.locator('.update-banner').count(), 0);
  assert.deepEqual(errors, []);
});

test('到價提醒的推播（第一批 4b）：service worker 照 tag 合成一則、只開 App 裡的網址、記下收到的時間；App 連上後交回伺服器', async (t) => {
  // 精簡版的無頭 Chromium 一律拒絕通知的權限：這一個用完整版的（新的無頭模式）。
  const full = await chromium.launch({ channel: 'chromium' });
  t.after(() => full.close());
  const opened = await pairedPage(full, server, DESKTOP);
  const page = opened.page;
  await opened.context.grantPermissions(['notifications'], { origin: server.origin });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15_000 });
  const cdp = await opened.context.newCDPSession(page);
  const registration = new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', (event) => {
      const found = event.registrations.find((r) => !r.isDeleted);
      if (found) resolve(found.registrationId);
    });
  });
  await cdp.send('ServiceWorker.enable');
  const registrationId = await registration;
  const deliver = (data: Record<string, unknown>) => cdp.send('ServiceWorker.deliverPushMessage', { origin: server.origin, registrationId, data: JSON.stringify(data) });
  const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({ tag: n.tag, url: (n.data as { url?: string } | null)?.url ?? null })));
  // 顯示完才讀：Chromium 正在顯示通知的那一刻有人呼叫 getNotifications，會把剛存的那一筆刪掉，之後永遠讀不到
  // （一直輪詢 30 次壞 18 次）。所以在 service worker 裡數顯示完的次數，不靠輪詢 getNotifications。
  const worker = opened.context.serviceWorkers()[0]!;
  await worker.evaluate(() => {
    const scope = self as unknown as { registration: ServiceWorkerRegistration; shownCount: number };
    const show = scope.registration.showNotification.bind(scope.registration);
    scope.shownCount = 0;
    scope.registration.showNotification = async (title, options) => { await show(title, options); scope.shownCount++; };
  });
  const shownCount = () => worker.evaluate(() => (self as unknown as { shownCount: number }).shownCount);
  // 反斜線開頭的網址瀏覽器會解成別的網站：改開首頁。
  await deliver({ kind: 'alert', title: 'SIM 甲', body: '漲到 10.00', tag: 'alert:a1:2026-12-01', url: '/\\evil.example/x', eventId: 42 });
  // waitForFunction 不等非同步的條件：自己輪詢。
  // 等不到時寫出卡在哪一步：收到時間記下了就是推播進了 service worker、卡在顯示通知；
  // 沒記下就是推播沒送進去。
  const state = () => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    const receipts = (await caches.has('push-receipts')) ? (await (await caches.open('push-receipts')).keys()).map((r) => new URL(r.url).pathname) : [];
    return { permission: Notification.permission, active: registration?.active?.state ?? null, waiting: registration?.waiting !== null, installing: registration?.installing !== null, receipts };
  }).catch((error: unknown) => String(error));
  const until = async (check: () => Promise<boolean>, what: string) => {
    const end = Date.now() + 10_000;
    while (!(await check())) { if (Date.now() > end) throw new Error(`等不到：${what}（${JSON.stringify(await state())}）`); await page.waitForTimeout(100); }
  };
  await until(async () => (await shownCount()) === 1, '通知');
  assert.deepEqual(await shown(), [{ tag: 'alert:a1:2026-12-01', url: '/' }]);
  // 同一個 tag 的重送：還是一則，網址換成新的那一則的。
  await deliver({ kind: 'alert', title: 'SIM 甲', body: '漲到 10.00', tag: 'alert:a1:2026-12-01', url: '/?instrument=SIM%3AA001', eventId: 42 });
  await until(async () => (await shownCount()) === 2, '換成新的那一則');
  assert.deepEqual(await shown(), [{ tag: 'alert:a1:2026-12-01', url: '/?instrument=SIM%3AA001' }]);
  const receipts = () => page.evaluate(async () => ((await caches.has('push-receipts')) ? (await (await caches.open('push-receipts')).keys()).map((r) => new URL(r.url).pathname) : []));
  assert.deepEqual(await receipts(), ['/receipts/42']);
  // 重新連上：量到第一次來回時間之後交回，交出去就刪掉。
  const frames: string[] = [];
  page.on('websocket', (ws) => ws.on('framesent', (frame) => frames.push(String(frame.payload))));
  await page.reload();
  await page.waitForSelector('.status[data-device="open"]', { timeout: 15_000 });
  const deadline = Date.now() + 15_000;
  while (!frames.some((f) => f.includes('"alert.received"')) && Date.now() < deadline) await page.waitForTimeout(100);
  const message = JSON.parse(frames.find((f) => f.includes('"alert.received"'))!) as { now: number; rtt?: number; receipts: { eventId: number; at: number }[] };
  assert.equal(message.receipts.length, 1);
  assert.equal(message.receipts[0]!.eventId, 42);
  assert.ok(message.now >= message.receipts[0]!.at && message.now - message.receipts[0]!.at < 60_000);
  assert.equal(typeof message.rtt, 'number');
  assert.deepEqual(await receipts(), []);
  assert.deepEqual(opened.errors, []);
});
