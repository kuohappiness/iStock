// 網頁 App 的端對端測試：行情斷線 20 分鐘再接上，開著的分 K 圖自己補回中間那幾根，不用重新整理（docs/tasks/gap-backfill.md GB-10、GB-11）。
// 模擬行情每天 10:05:00 起斷 20 分鐘；行情時鐘用管理指令跳。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Page } from 'playwright';
import { decodeBars } from '@istock/sdk';
import { addToWatchlist, at, chooseMode, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({ instruments: 100, startAt: '10:00', extraArgs: ['--sim-disconnect', '10:05:00/1200'] });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  await addToWatchlist(page, symbols(4));
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const KL = '[data-panel="kline"][data-link="A"]';
const row = (symbol: string) => page.locator(`[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:${symbol}"]`);
const jump = (hms: string) => server.admin('sim.clock', { action: 'jump', ts: at(hms) });

const chart = () => page.evaluate((sel) => {
  const h = document.querySelector(`${sel} .kl-chart`) as HTMLElement | null;
  return { instrument: h?.dataset.instrument, interval: h?.dataset.interval, bars: Number(h?.dataset.bars), firstStart: h?.dataset.firstStart, lastStart: h?.dataset.lastStart };
}, KL);
async function waitChart(instrument: string, interval: string): Promise<void> {
  await page.waitForFunction(([sel, id, iv]) => {
    const h = document.querySelector(`${sel} .kl-chart`) as HTMLElement | null;
    return h?.dataset.instrument === id && h.dataset.interval === iv && (h.getAttribute('aria-label') ?? '').includes(id);
  }, [KL, instrument, interval] as const, { timeout: 15_000 });
}
const waitBars = (bars: number, what: string) => page.waitForFunction(
  ([sel, n]) => Number((document.querySelector(`${sel} .kl-chart`) as HTMLElement | null)?.dataset.bars) === n, [KL, bars] as const, { timeout: 20_000 },
).catch(async () => assert.fail(`${what}：要 ${bars} 根，圖上是 ${JSON.stringify(await chart())}`));

/** 滑鼠從左到右掃過整張圖，收每一根寫的開高低收與量（開始時間 → 那一行字）。 */
async function readBars(): Promise<Record<string, string>> {
  const box = (await page.locator(`${KL} .kl-chart canvas`).first().boundingBox())!;
  const out: Record<string, string> = {};
  for (let x = box.x + 2; x < box.x + box.width - 2; x += 5) {
    await page.mouse.move(x, box.y + box.height * 0.4);
    const info = await page.locator(`${KL} .kl-ohlc`).evaluate((h: HTMLElement) => ({ pointed: h.dataset.pointed, start: h.dataset.start, text: h.textContent ?? '' }));
    if (info.pointed === 'true' && info.start) out[info.start] = info.text;
  }
  await page.mouse.move(5, 5);
  return out;
}

/** 伺服器給的 1 分 K 裡，這一段（沒寫就是斷線那 20 分鐘）有幾根。 */
const filledBars = async (instrument: string, from = '10:05:00', to = '10:25:00') => {
  const body = await page.evaluate(async (id) => [...new Uint8Array(await (await fetch(`/api/bars?instrument=${encodeURIComponent(id)}&interval=1m&from=0`)).arrayBuffer())], instrument);
  return decodeBars(Uint8Array.from(body)).filter((b) => b.start >= at(from) && b.start < at(to)).length;
};

async function setHidden(hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('GB-10 看著 5 分 K 時斷線 20 分鐘：重新接上之後中間那幾根自己出現，不用重新整理', async () => {
  // A002 先看過（留在最近看過的，照樣在收），給下一個測試用
  await row('A002').click();
  await chooseMode(page.locator(KL), '5m');
  await waitChart('SIM:A002', '5m');
  await row('A001').click();
  await waitChart('SIM:A001', '5m');
  await jump('10:03:10');
  await waitBars(13, '斷線前：09:00～10:00');
  // 斷線 10:05:00～10:25:00；接上之後的第一根是 10:25
  await jump('10:25:10');
  await waitBars(18, '接上之後（那一分鐘還沒結束）：09:00～10:25，中間的 10:05～10:20 都在');
  await jump('10:27:10');
  await chooseMode(page.locator(KL), '1m');
  await waitChart('SIM:A001', '1m');
  await waitBars(88, '1 分 K：09:00～10:27');
  await chooseMode(page.locator(KL), '5m');
  await waitChart('SIM:A001', '5m');
});

test('GB-11 這台裝置斷線的時候伺服器才補好：連回來之後切到那一檔，中間不留缺口', async () => {
  // A002 沒在看，盤中不補；這台裝置手上的 1 分 K 缺 10:05～10:24。裝置斷線，伺服器收盤後補好
  assert.equal(await filledBars('SIM:A002'), 0);
  await setHidden(true);
  await server.admin('sim.drop');
  await page.waitForSelector('.status:not([data-device="open"])', { timeout: 15_000 });
  await jump('14:10:00');
  const deadline = Date.now() + 40_000;
  // 等一整天都補好：機器慢時，跳時鐘那一下的 10:27～13:24 寫不進去、下一次才補；只等斷線那 20 分鐘，裝置連回來拿到的就少那一段
  while ((await filledBars('SIM:A002', '09:00:00', '13:25:00')) < 265) {
    assert.ok(Date.now() < deadline, '伺服器收盤後 40 秒內沒補好');
    await page.waitForTimeout(250);
  }
  await setHidden(false);
  await page.waitForSelector('.status[data-device="open"]', { timeout: 15_000 });
  await row('A002').click();
  await waitChart('SIM:A002', '5m');
  await page.waitForTimeout(1500);
  const open = await chart();
  const openBars = await readBars();
  for (const hms of ['10:05:00', '10:10:00', '10:15:00', '10:20:00']) assert.ok(openBars[String(at(hms))], `${hms} 那一根在圖上：${Object.keys(openBars).length} 根`);
  await page.reload();
  await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
  await waitChart('SIM:A002', '5m');
  await page.waitForTimeout(1500);
  assert.deepEqual(open, await chart(), '開著的圖和重新整理後的一樣');
  assert.deepEqual(openBars, await readBars(), '每一根的開高低收與量也一樣');
  assert.deepEqual(errors, []);
});
