// 網頁 App 的端對端測試：K 線與「是不是即時」在斷線重連、離開再回來、換日之後還是對的（第 5 段第一輪審查 R1-M1、R1-M2）。
// 做法：行情時鐘停住之後，開著的圖（根數、最後一根的 start）和同一個時間重新整理（從伺服器重新拿）的一樣。
// 測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addToWatchlist, at, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({ instruments: 100, startAt: '10:00' });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  await addToWatchlist(page, symbols(12));
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const KL = '[data-panel="kline"][data-link="A"]';
const row = (symbol: string) => page.locator(`[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:${symbol}"]`);

/** 圖上畫的：哪一檔、哪個週期、幾根、最後一根的 start。 */
const chart = () => page.evaluate((sel) => {
  const h = document.querySelector(`${sel} .kl-chart`) as HTMLElement | null;
  return { instrument: h?.dataset.instrument, interval: h?.dataset.interval, bars: Number(h?.dataset.bars), lastStart: h?.dataset.lastStart };
}, KL);

async function waitChart(instrument: string, interval: string): Promise<void> {
  await page.waitForFunction(([sel, id, iv]) => {
    const h = document.querySelector(`${sel} .kl-chart`) as HTMLElement | null;
    return h?.dataset.instrument === id && h.dataset.interval === iv && (h.getAttribute('aria-label') ?? '').includes(id);
  }, [KL, instrument, interval] as const, { timeout: 15_000 });
}

/** 時鐘停住，開著的圖和重新整理後的一樣；之後時鐘照走。 */
async function sameAsReload(instrument: string, interval: string): Promise<void> {
  await server.pause();
  try {
    await page.waitForTimeout(1500);
    const open = await chart();
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await waitChart(instrument, interval);
    await page.waitForTimeout(1500);
    const fresh = await chart();
    assert.ok(fresh.bars > 0, `重新整理後有 K 棒（${fresh.bars}）`);
    assert.deepEqual(open, fresh, '開著的圖和重新整理後的一樣');
  } finally {
    await server.resume();
  }
}

test('分 K 看著、離開（退出最近看過）再回來：中間那幾分鐘有補', async () => {
  await row('A001').click();
  await page.locator(`${KL} button[data-mode="1m"]`).click();
  await waitChart('SIM:A001', '1m');
  await server.admin('sim.clock', { action: 'jump', ts: at('10:03:10') });
  await page.waitForTimeout(2000);
  // 看別的 9 檔：A001 擠出最近看過（5 檔）與預先載入（2 檔）
  for (const s of symbols(9, 2)) { await row(s).click(); await waitChart(`SIM:${s}`, '1m'); await page.waitForTimeout(200); }
  await page.mouse.move(1300, 800);
  await server.admin('sim.clock', { action: 'jump', ts: at('10:15:10') });
  await page.waitForTimeout(2000);
  await row('A001').click();
  await waitChart('SIM:A001', '1m');
  await page.waitForTimeout(2000);
  await sameAsReload('SIM:A001', '1m');
});

test('重新連上（斷線期間行情走了幾分鐘）：分 K 補上；正在看的那一檔還是即時，不是只有快照', async () => {
  await waitChart('SIM:A001', '1m');
  await page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A001"][data-from="live"]', { timeout: 15_000 });
  await server.admin('sim.drop');
  await server.admin('sim.clock', { action: 'jump', ts: at('10:23:10') });
  await page.waitForSelector('.status[data-device="open"]', { timeout: 15_000 });
  await page.waitForTimeout(3000);
  // 重新連上之後：正在看的那一列與報價面板是即時的
  await page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A001"][data-from="live"]', { timeout: 15_000 });
  assert.doesNotMatch(await page.locator('[data-panel="quote"][data-link="A"]').textContent() ?? '', /快照/);
  await sameAsReload('SIM:A001', '1m');
});

test('換日（圖一直開著）：分 K 換成新的一天，和重新整理後的一樣', async () => {
  await waitChart('SIM:A001', '1m');
  await server.admin('sim.clock', { action: 'jump', ts: at('14:40:00') });
  await page.waitForTimeout(3000);
  await server.admin('sim.clock', { action: 'jump', ts: at('09:04:10', '2026-12-02') });
  await page.waitForFunction(() => /，\d+ 根$/.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''));
  await page.waitForTimeout(4000);
  await sameAsReload('SIM:A001', '1m');
  const { lastStart } = await chart();
  assert.ok(Number(lastStart) >= at('09:00:00', '2026-12-02'), '最後一根是新的一天');
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
