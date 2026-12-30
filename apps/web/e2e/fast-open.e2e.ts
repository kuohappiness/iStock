// 加快打開 App（docs/tasks/fast-open.md）：iPhone 尺寸。上次的自選股、股名、最後報價存在裝置上，重新載入（像 iOS 把 App 清出記憶體
// 之後再打開）時伺服器還沒回應就先畫出來（灰的，不算即時）；連上之後換成伺服器的、變成即時。開 App 時全市場快照只下載一次（壓縮在 apps/server/tests/http-data.test.ts 測）。
// 跑法：pnpm build:web 之後 node --test apps/web/e2e/fast-open.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addToWatchlist, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({ instruments: 20, startAt: '10:00' });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, { ...devices['iPhone 13'], colorScheme: 'dark' }));
  // 配對後第一次打開時，service worker 可能在版面與模組下載完才接手，那幾個檔就沒進快取，關掉伺服器再開會寫「程式載入失敗」
  // （執行機忙的時候）。這裡測的是平常用的 App：等它接手、重開一次，再開始。
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 30_000 });
  await page.reload();
  await addToWatchlist(page, symbols(6));
  await page.waitForSelector('[data-device="open"]', { state: 'attached', timeout: 15_000 });
  await page.waitForFunction(() => document.querySelector('.phone-list tbody tr .wl-price')?.getAttribute('data-value'), undefined, { timeout: 15_000 });
  // 這一頁用到的檔都進了快取：service worker 是回應之後才存的
  await page.waitForFunction(async () => {
    const files = performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => new URL(name).pathname.startsWith('/assets/'));
    return files.length > 0 && (await Promise.all(files.map((name) => caches.match(name)))).every(Boolean);
  }, undefined, { timeout: 15_000 });
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

/** 畫面上自選股每一列：代碼、價格、是不是灰的。 */
const rows = (p: Page) => p.locator('.phone-list tbody tr').evaluateAll((trs) => trs.map((tr) => ({
  id: (tr as HTMLElement).dataset.instrument,
  price: tr.querySelector('.wl-price')?.getAttribute('data-value') ?? null,
  stale: tr.classList.contains('stale'),
})));

/** 切到背景（iOS 關螢幕、回主畫面時會先送 visibilitychange）：App 在這時候存一份。 */
const toBackground = (p: Page) => p.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
});

test('伺服器關著時重新載入：上次的自選股與價格照樣先畫出來，灰的（不算即時）', async () => {
  const before = await rows(page);
  assert.deepEqual(before.map((r) => r.id), symbols(6).map((s) => `SIM:${s}`));
  await toBackground(page);
  await page.waitForTimeout(500);
  await server.stop();
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 6, undefined, { timeout: 10_000 });
  const cached = await rows(page);
  assert.deepEqual(cached.map((r) => [r.id, r.price]), before.map((r) => [r.id, r.price]), '和關之前一樣的股票與價格');
  assert.ok(cached.every((r) => r.stale), '先畫的都是灰的');
  // 先畫的那一份的開高低可能是前一天的：每列的 K 棒與走勢不畫（獨立查核 1）。每列最多一秒畫一次：等過一次再看
  await page.waitForTimeout(1500);
  const minis = await page.locator('.phone-list tbody tr').evaluateAll((trs) => trs.map((tr) => {
    const candle = tr.querySelector<SVGElement>('.wl-candle');
    return { bar: candle?.dataset.empty === '1' || tr.querySelector('.wl-candle .wl-body')?.hasAttribute('hidden') === true, spark: tr.querySelector<SVGElement>('.wl-spark')?.dataset.empty };
  }));
  assert.ok(minis.every((m) => m.bar && m.spark === '1'), JSON.stringify(minis));
  assert.notEqual(await page.locator('[data-device]').first().getAttribute('data-device'), 'open');
});

test('伺服器回來：連上之後換成伺服器的，變成即時', async () => {
  await server.restart('10:05');
  await page.waitForSelector('[data-device="open"]', { state: 'attached', timeout: 40_000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.phone-list tbody tr')].every((tr) => !tr.classList.contains('stale')), undefined, { timeout: 15_000 });
});

test('伺服器開著時重新載入：全市場快照與商品清單各只下載一次（以前快照下載兩次）', async () => {
  await toBackground(page);
  await page.waitForTimeout(300);
  const seen: string[] = [];
  page.on('response', (res) => {
    const path = new URL(res.url()).pathname;
    if (path === '/api/snapshot' || path === '/api/instruments') seen.push(path);
  });
  await page.reload();
  await page.waitForSelector('[data-device="open"]', { state: 'attached', timeout: 15_000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.phone-list tbody tr')].every((tr) => !tr.classList.contains('stale')), undefined, { timeout: 15_000 });
  await page.waitForTimeout(1000);
  assert.deepEqual(seen.sort(), ['/api/instruments', '/api/snapshot']);
  assert.deepEqual(errors, []);
});
