// 畫線核心在真的 App 裡（畫線第 4 段，docs/tasks/drawing.md 的 DR-4-3、DR-4-7）：打包好的網頁＋模擬行情的伺服器。
// - DR-4-3：畫線模組的程式（mod-drawing*，進入點、畫線的程式、樣式）gzip 合計 ≤ 30 KB；第一次點工具到可以畫 ≤ 100 ms（雲端量，基準機第 7 段）。
// - DR-4-7：沒有線的股票不下載畫線的程式（mod-drawing-core）；畫了線之後，另一台裝置打開那一檔才下載，線也同步過去。
// 跑法：pnpm build:web && node --test apps/web/e2e/drawing-app.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addToWatchlist, DIST, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

const VIEW = { viewport: { width: 1536, height: 864 }, colorScheme: 'dark' as const, serviceWorkers: 'block' as const };
const CORE = /\/assets\/mod-drawing-core-[\w-]+\.js$/;
const ENTRY = /\/assets\/mod-drawing-[\w-]{8}\.js$/;

let server: E2EServer;
let browser: Browser;
const contexts: BrowserContext[] = [];
// 新的裝置打開時 K 線圖先看自選股的第一檔：沒有線的放第一檔
const [WITHOUT, WITH_LINE] = symbols(2).map((s) => `SIM:${s}`) as [string, string];

before(async () => {
  server = await startServer({ instruments: 20, startAt: '10:30', history: { ids: [WITH_LINE, WITHOUT], from: '2026-07-01', to: '2026-11-30', minuteDays: 2 } });
  browser = await launchBrowser();
});
after(async () => {
  for (const c of contexts) await c.close();
  await browser?.close();
  await server?.dispose();
});

async function device(): Promise<{ page: Page; errors: string[]; urls(): Promise<string[]> }> {
  const { context, page, errors } = await pairedPage(browser, server, VIEW);
  contexts.push(context);
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  // 網路紀錄：這一頁打開以來下載過的每個檔（配對前就開始的也算）
  const urls = () => page.evaluate(() => performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname));
  return { page, errors, urls };
}
const kline = (page: Page) => page.locator('[data-panel="kline"][data-link="A"]').first();
async function pick(page: Page, id: string): Promise<void> {
  await page.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"]`).click();
  await page.waitForFunction((s) => {
    const c = document.querySelector('[data-panel="kline"] .kl-chart');
    return c?.getAttribute('data-instrument') === s && Number(c.getAttribute('data-bars')) > 50;
  }, id, { timeout: 30_000 });
}

test('DR-4-3 畫線模組的程式 gzip 合計 ≤ 30 KB（打包的輸出）', () => {
  const files = readdirSync(join(DIST, 'assets')).filter((f) => f.startsWith('mod-drawing'));
  assert.ok(files.some((f) => /^mod-drawing-core-/.test(f)), '畫線的程式是另外一個檔');
  const sizes = Object.fromEntries(files.map((f) => [f, gzipSync(readFileSync(join(DIST, 'assets', f))).length]));
  const total = Object.values(sizes).reduce((a, b) => a + b, 0);
  console.log(`mod-drawing* gzip：${JSON.stringify(sizes)}，合計 ${(total / 1024).toFixed(1)} KB`);
  assert.ok(total <= 30 * 1024, `合計 ${total} bytes`);
});

test('DR-4-7、DR-4-3 沒有線的股票不下載畫線的程式；第一次點工具 ≤ 100 ms 可以畫；畫了線，另一台打開那一檔才下載、線同步過去', async () => {
  const a = await device();
  await addToWatchlist(a.page, symbols(2));
  await pick(a.page, WITHOUT);
  const tools = kline(a.page).locator('.dr-tools');
  await tools.waitFor({ state: 'visible', timeout: 10_000 });
  assert.ok((await a.urls()).some((u) => ENTRY.test(u)), '畫線的進入點（工具列）跟著 K 線圖載入');
  assert.ok(!(await a.urls()).some((u) => CORE.test(u)), `沒有線：不下載畫線的程式 ${JSON.stringify((await a.urls()).filter((u) => u.includes('drawing')))}`);
  await pick(a.page, WITH_LINE);
  assert.ok(!(await a.urls()).some((u) => CORE.test(u)), '換一檔（也沒有線）還是不下載');

  // 第一次點工具：沒有先移到工具列上（最慢的情況：點下去才開始下載），到工具亮起來（可以畫）
  const ms = await a.page.evaluate(() => new Promise<number>((resolve) => {
    const b = document.querySelector<HTMLButtonElement>('[data-panel="kline"] .dr-tool[data-tool="trend"]')!;
    const t0 = performance.now();
    new MutationObserver((_, o) => { if (b.classList.contains('active')) { o.disconnect(); resolve(performance.now() - t0); } }).observe(b, { attributes: true });
    b.click();
  }));
  console.log(`第一次點工具到可以畫：${ms.toFixed(1)} ms`);
  assert.ok(ms <= 100, `${ms} ms`);
  assert.ok((await a.urls()).some((u) => CORE.test(u)), '點了工具才下載');

  // 畫一條（點兩下）
  const box = (await kline(a.page).locator('.kl-chart canvas').first().boundingBox())!;
  await a.page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.4);
  await a.page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.3, { steps: 4 });
  await a.page.mouse.click(box.x + box.width * 0.7, box.y + box.height * 0.3);
  await kline(a.page).locator('.dr-bar:not([hidden])').waitFor({ timeout: 5_000 });

  // 另一台：先看沒有線的那一檔，不下載；換到有線的那一檔才下載
  const b = await device();
  await pick(b.page, WITHOUT);
  await kline(b.page).locator('.dr-tools').waitFor({ state: 'visible', timeout: 10_000 });
  await b.page.waitForTimeout(500);
  assert.ok(!(await b.urls()).some((u) => CORE.test(u)), '另一台、沒有線的那一檔：不下載');
  await pick(b.page, WITH_LINE);
  await b.page.waitForFunction(() => performance.getEntriesByType('resource').some((e) => /mod-drawing-core-/.test(e.name)), undefined, { timeout: 10_000 });
  assert.ok((await b.urls()).some((u) => CORE.test(u)), '有線的那一檔：下載畫線的程式');
  for (const errors of [a.errors, b.errors]) assert.deepEqual(errors.filter((e) => !/WebSocket|net::ERR/.test(e)), []);
});
