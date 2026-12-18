// 畫線核心在真的 App 裡（畫線第 4 段，docs/tasks/drawing.md 的 DR-4-3、DR-4-7）：打包好的網頁＋模擬行情的伺服器。
// - DR-4-3：畫線模組的程式（mod-drawing*，進入點、畫線的程式、樣式）gzip 合計 ≤ 33 KB（使用者 2026-12-18 從 30 KB 放寬到 32、加工具列收合時再放寬到 33）；第一次點工具到可以畫 ≤ 100 ms（雲端量，基準機第 7 段）。
// - DR-4-7：沒有線的股票不下載畫線的程式（mod-drawing-core）；畫了線之後，另一台裝置打開那一檔才下載，線也同步過去。
// - DR-6-2、DR-6-3（畫線第 6 段）：手機的個股頁有線時，左右滑換股、長按十字線、拖分隔改高度、K 線左右拖都和沒有線一樣；
//   手機點一下線、刪除，電腦那一台跟著不見；按「復原」又回來（電腦畫的線、iPhone 13 的手機）。
// 跑法：pnpm build:web && node --test apps/web/e2e/drawing-app.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { devices } from 'playwright';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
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

async function device(view: BrowserContextOptions = VIEW): Promise<{ page: Page; errors: string[]; urls(): Promise<string[]> }> {
  const { context, page, errors } = await pairedPage(browser, server, view);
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

test('DR-4-3 畫線模組的程式 gzip 合計 ≤ 33 KB（打包的輸出）', () => {
  const files = readdirSync(join(DIST, 'assets')).filter((f) => f.startsWith('mod-drawing'));
  assert.ok(files.some((f) => /^mod-drawing-core-/.test(f)), '畫線的程式是另外一個檔');
  const sizes = Object.fromEntries(files.map((f) => [f, gzipSync(readFileSync(join(DIST, 'assets', f))).length]));
  const total = Object.values(sizes).reduce((a, b) => a + b, 0);
  console.log(`mod-drawing* gzip：${JSON.stringify(sizes)}，合計 ${(total / 1024).toFixed(1)} KB`);
  assert.ok(total <= 33 * 1024, `合計 ${total} bytes`);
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

  // 第一次點工具：沒有先移到工具列上（最慢的情況：點下去才開始下載），到工具亮起來（可以畫）。
  // 工具收著（預設）也一樣：點工具會自己展開（和 Alt＋T 同一條路）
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

test('DR-6-2、DR-6-3 手機的個股頁有線：左右滑換股、長按十字線、拖分隔、K 線左右拖都照舊；點一下線刪除，電腦那一台跟著不見，「復原」又回來', { timeout: 120_000 }, async () => {
  // 電腦：在沒有線的那一檔、現價的位置畫一條水平線（手機的價格範圍比較窄，現價一定看得到）
  const a = await device();
  // 單獨跑這一個時自選股是空的
  await a.page.waitForTimeout(500);
  if (await a.page.locator(`[data-panel="watchlist"] tr[data-instrument="${WITHOUT}"]`).count() === 0) await addToWatchlist(a.page, symbols(2));
  await pick(a.page, WITHOUT);
  const k = kline(a.page);
  // 畫線工具預設收著：先按鉛筆展開
  await k.locator('.dr-pen').click();
  await k.locator('.dr-tool[data-tool="hline"]').click();
  await a.page.waitForFunction(() => document.querySelector('[data-panel="kline"] .dr-tool[data-tool="hline"]')?.classList.contains('active'));
  const chartBox = (await k.locator('.kl-chart canvas').first().boundingBox())!;
  const lastY = async (page: Page, scope: string) => { const b = (await page.locator(`${scope} .kl-tag-last`).first().boundingBox())!; return b.y + b.height / 2; };
  const y0 = await lastY(a.page, '[data-panel="kline"]');
  await a.page.mouse.click(chartBox.x + chartBox.width * 0.5, y0);
  const deskBar = k.locator('.dr-bar');
  await deskBar.waitFor({ state: 'visible', timeout: 5_000 });

  // 手機：打開那一檔的個股頁、技術分頁
  const { deviceScaleFactor: _scale, ...iphone } = devices['iPhone 13'];
  const p = await device({ ...iphone, serviceWorkers: 'block', colorScheme: 'dark' });
  const page = p.page;
  const symbol = WITHOUT.slice(4);
  await page.locator(`.phone-list tr[data-instrument="${WITHOUT}"] .wl-c-name`).tap();
  await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, symbol);
  const tech = page.locator('.phone-stock .pp-upper .pp-tab[data-tab="技術"]');
  if (await tech.getAttribute('aria-selected') !== 'true') await tech.tap();
  const pk = page.locator('.phone-stock [data-panel="kline"]');
  const chart = pk.locator('.kl-chart');
  await page.waitForFunction((s) => { const c = document.querySelector('.phone-stock [data-panel="kline"] .kl-chart'); return c?.getAttribute('data-instrument') === s && Number(c.getAttribute('data-bars')) > 20; }, WITHOUT, { timeout: 30_000 });
  await page.waitForFunction(() => performance.getEntriesByType('resource').some((e) => /mod-drawing-core-/.test(e.name)), undefined, { timeout: 10_000 });
  assert.equal(await pk.locator('.dr-tools').isVisible(), false, '手機沒有工具列');
  // 2 分 K（K 棒夠多才拖得動；水平線每個週期都看得到）
  await pk.locator('.kl-bar > button', { hasText: /^2分$/ }).tap();
  await page.waitForFunction(() => Number(document.querySelector<HTMLElement>('.phone-stock [data-panel="kline"] .kl-chart')!.dataset.bars) > 100, undefined, { timeout: 15_000 });
  await page.waitForTimeout(300);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', pts: { x: number; y: number }[]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
  const swipe = async (from: { x: number; y: number }, to: { x: number; y: number }, ms = 200) => {
    await touch('touchStart', [from]);
    for (let i = 1; i <= 8; i++) { await page.waitForTimeout(ms / 8); await touch('touchMove', [{ x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 }]); }
    await touch('touchEnd', []);
  };
  try {
    const box = (await chart.boundingBox())!;
    const lineAt = async () => ({ x: box.x + box.width * 0.4, y: await lastY(page, '.phone-stock [data-panel="kline"]') });

    // K 線上按在線上往右拖：拖的是圖（看比較舊的 K 棒），不是線，也不回自選股
    const edge = () => chart.evaluate((e) => Number((e as HTMLElement).dataset.rightEdge));
    const before = await edge();
    let at = await lineAt();
    await swipe({ x: box.x + 60, y: at.y }, { x: box.x + 260, y: at.y });
    await page.waitForTimeout(400);
    const after = await edge();
    assert.ok(after < before - 2, `拖到比較舊的 K 棒：${before} → ${after}`);
    assert.equal(await page.locator('section.phone-list').isVisible(), false, '還在個股頁');
    assert.equal(await deskBar.isVisible(), true, '電腦那一台的線沒被改（還選取著）');

    // 長按在線上：十字線那一塊出現（不是選取）
    at = await lineAt();
    await touch('touchStart', [at]);
    await page.waitForTimeout(800);
    await touch('touchEnd', []);
    const pressBox = pk.locator('[data-testid="kline-press"]');
    await pressBox.waitFor({ state: 'visible' });
    assert.equal(await pk.locator('.dr-phone-bar').isVisible(), false, '長按不選取');
    await pressBox.locator('.kl-press-close').tap();
    await pressBox.waitFor({ state: 'hidden' });

    // 拖下層的分頁列改上下兩層的高度
    const upper = page.locator('.phone-stock .pp-upper');
    const h0 = (await upper.boundingBox())!.height;
    const tabs = (await page.locator('.phone-stock .pp-lower .pp-tabs').boundingBox())!;
    await swipe({ x: tabs.x + tabs.width - 30, y: tabs.y + tabs.height / 2 }, { x: tabs.x + tabs.width - 30, y: tabs.y + tabs.height / 2 + 40 }, 400);
    await page.waitForTimeout(200);
    assert.ok(Math.abs((await upper.boundingBox())!.height - (h0 + 40)) < 6, '拖分隔改了高度');
    // 回預設（點兩下），K 線的位置回到原本的
    await page.locator('.phone-stock .pp-lower .pp-tabs').tap({ position: { x: tabs.width - 30, y: tabs.height / 2 } });
    await page.locator('.phone-stock .pp-lower .pp-tabs').tap({ position: { x: tabs.width - 30, y: tabs.height / 2 } });
    await page.waitForTimeout(300);

    // 價格那一塊往左滑：換下一檔，再往右滑回來
    const quote = (await page.locator('.phone-stock [data-panel="quote"]').boundingBox())!;
    const qy = quote.y + quote.height / 2;
    await swipe({ x: 300, y: qy }, { x: 140, y: qy });
    await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent !== s, symbol, { timeout: 5_000 });
    await page.waitForTimeout(400);
    await swipe({ x: 100, y: qy }, { x: 260, y: qy });
    await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, symbol, { timeout: 5_000 });
    await page.waitForFunction((s) => { const c = document.querySelector('.phone-stock [data-panel="kline"] .kl-chart'); return c?.getAttribute('data-instrument') === s && Number(c.getAttribute('data-bars')) > 100; }, WITHOUT, { timeout: 30_000 });
    await page.waitForTimeout(500);

    // 點一下線：選取、「隱藏／刪除」；刪除之後電腦那一台的線不見（選取列收起來）
    at = await lineAt();
    await page.touchscreen.tap(at.x, at.y);
    const bar = pk.locator('.dr-phone-bar');
    await bar.waitFor({ state: 'visible', timeout: 5_000 });
    await bar.locator('button', { hasText: '刪除' }).tap();
    await deskBar.waitFor({ state: 'hidden', timeout: 5_000 });
    // 復原：電腦那一台點同一個位置又選得到
    const undo = pk.locator('.dr-undo');
    await undo.waitFor({ state: 'visible' });
    await undo.locator('button', { hasText: '復原' }).tap();
    for (let i = 0; i < 20 && !(await deskBar.isVisible()); i++) {
      await a.page.mouse.click(chartBox.x + chartBox.width * 0.5, y0);
      await a.page.waitForTimeout(250);
    }
    assert.equal(await deskBar.isVisible(), true, '復原後電腦那一台的線回來了');
    // 量同步（畫線第 7 段）：電腦那一台記了「別台改的線推到這台」、手機記了送出到回覆；效能紀錄頁列出來，只有數字
    const synced = async (page: Page) => JSON.parse(await page.evaluate(() => localStorage.getItem('istock.perf.module.drawing') ?? 'null')) as { rows: { ms: number[] }[] };
    assert.ok((await synced(a.page)).rows[0]!.ms.length >= 1, '電腦：別台改的線推來的時間記了');
    assert.ok((await synced(page)).rows[1]!.ms.length >= 1, '手機：送出到回覆的時間記了');
    await a.page.evaluate(() => { location.hash = '#/perf'; });
    const table = a.page.locator('[data-testid="perf-module"][data-module="istock.perf.module.drawing"]');
    await table.waitFor({ timeout: 5_000 });
    assert.match(await table.innerText(), /別台改的線推到這台/);
    assert.doesNotMatch(await table.innerText(), /SIM/, '只有數字，沒有代號（模擬行情的時鐘不是真的時間，推到這台的毫秒數在這裡沒意義）');
    for (const errors of [a.errors, p.errors]) assert.deepEqual(errors.filter((e) => !/WebSocket|net::ERR/.test(e)), []);
  } finally { await cdp.detach(); }
});
