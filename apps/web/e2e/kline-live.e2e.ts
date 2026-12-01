// 網頁 App 的端對端測試：K 線與「是不是即時」在斷線重連、離開再回來、換日之後還是對的（第 5 段第一輪審查 R1-M1、R1-M2）。
// 做法：行情時鐘停住之後，開著的圖（根數、最後一根的 start）和同一個時間重新整理（從伺服器重新拿）的一樣。
// 基準可靠的前提：`/api/bars` 不含形成中的那一根，重新整理後的圖靠訂閱時推來的最新一筆補上；推播漏了的話兩邊都會不一樣。
// 只比根數與頭尾：某一根的數值是舊的（例如停在斷線當時）抓不到，圖上每一根的數值在 DOM 讀不到。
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

/** 圖上畫的：哪一檔、哪個週期、幾根、第一根與最後一根的 start。 */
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

/** 模擬分頁進背景、回前景（連線在背景時不重連）。 */
async function setHidden(hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

/** 換日真的處理完：裝置換日時會重新拿商品清單（center.ts 的 #advanceDay 之後）。在跳時鐘之前叫，跳完 await 它。 */
const dayHandled = () => page.waitForRequest((r) => new URL(r.url()).pathname === '/api/instruments', { timeout: 40_000 });

/** A001 的日 K 從伺服器拿到的大小（位元組）：用頁面裡的 fetch（帶這台裝置的 cookie）。 */
const dailyBytes = () => page.evaluate(async () => (await (await fetch('/api/bars?instrument=SIM%3AA001&interval=1d&from=0')).arrayBuffer()).byteLength);

/** 跳到那一天收盤後，等伺服器把那一天的日 K 寫好（收盤後那一份全市場快照查完才寫；沒寫好就換日的話那一天就沒有日 K）。
 *  不等固定時間：CPU 忙的時候 3 秒不夠（第四輪審查 R4-S4）。 */
async function closeDay(day: string): Promise<void> {
  const before = await dailyBytes();
  await server.admin('sim.clock', { action: 'jump', ts: at('14:40:00', day) });
  const deadline = Date.now() + 30_000;
  while ((await dailyBytes()) <= before) {
    assert.ok(Date.now() < deadline, `${day} 的日 K 30 秒內沒寫好`);
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(1000);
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

test('盤中才開始看的那一檔：伺服器回補今天前面的 1 分 K（一根一根推來、比圖上的早），開著的圖畫上去（第四輪審查 R4-S1）', async () => {
  await row('A001').click();
  await page.locator(`${KL} button[data-mode="1m"]`).click();
  await waitChart('SIM:A001', '1m');
  // 伺服器沒有這一檔的歷史：圖一開始只有開 App 之後的幾根；行情走到下一分鐘時伺服器向來源回補 09:00 起的 1 分 K
  await server.admin('sim.clock', { action: 'jump', ts: at('10:01:10') });
  await page.waitForFunction((sel) => Number((document.querySelector(`${sel} .kl-chart`) as HTMLElement | null)?.dataset.bars) >= 60, KL, { timeout: 20_000 });
  // 回補推的是舊的幾根，伺服器記的「最新一筆」也變成舊的；等下一筆成交再推一次形成中的那一根，重新整理的基準才有它（backlog〈已知的限制〉）
  await page.waitForTimeout(2000);
  await sameAsReload('SIM:A001', '1m');
});

test('分 K 看著、離開（退出最近看過）再回來：中間那幾分鐘有補', async () => {
  await row('A001').click();
  await page.locator(`${KL} button[data-mode="1m"]`).click();
  await waitChart('SIM:A001', '1m');
  await server.admin('sim.clock', { action: 'jump', ts: at('10:03:10') });
  await page.waitForTimeout(2000);
  // 看別的 9 檔：A001 擠出最近看過（5 檔）與預先載入（2 檔）
  for (const s of symbols(9, 2)) { await row(s).click(); await waitChart(`SIM:${s}`, '1m'); await page.waitForTimeout(200); }
  await page.mouse.move(1300, 800);
  // 確認 A001 真的退出了即時訂閱（之後最近看過的檔數改了，這條才不會靜靜地空過）
  await page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A001"][data-from="snapshot"]', { timeout: 15_000 });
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

test('換日（圖一直開著、連線沒斷）：分 K 換成新的一天，和重新整理後的一樣', async () => {
  await waitChart('SIM:A001', '1m');
  await closeDay('2026-12-01');
  const handled = dayHandled();
  await server.admin('sim.clock', { action: 'jump', ts: at('09:04:10', '2026-12-02') });
  await handled;
  // 換日處理完之後行情再走 2 分鐘：這段只有換日之後重新接上的圖才收得到（第二輪審查 R2-M3：之前這條在換日處理完之前就讀了）
  await page.waitForTimeout(2000);
  await server.admin('sim.clock', { action: 'jump', ts: at('09:06:10', '2026-12-02') });
  await page.waitForTimeout(3000);
  assert.ok(Number((await chart()).lastStart) >= at('09:06:00', '2026-12-02'), '開著的圖接到換日之後的 K 棒');
  await sameAsReload('SIM:A001', '1m');
});

test('背景分頁、連線沒斷、開盤前換日：日 K 不多一根用昨天的報價組的「今天」（第二輪審查 R2-M2）', async () => {
  await page.locator(`${KL} button[data-mode="1d"]`).click();
  await waitChart('SIM:A001', '1d');
  await closeDay('2026-12-02');
  await setHidden(true);
  const handled = dayHandled();
  await server.admin('sim.clock', { action: 'jump', ts: at('08:10:00', '2026-12-03') });
  await handled;
  await page.waitForTimeout(3000);
  const before = await chart();
  assert.ok(before.bars > 0 && Number(before.lastStart) < at('00:00:00', '2026-12-03'), `開盤前最後一根是昨天（${before.bars} 根）`);
  await setHidden(false);
  await page.waitForTimeout(3000);
  const after = await chart();
  assert.ok(after.bars > 0 && Number(after.lastStart) < at('00:00:00', '2026-12-03'), `回到前景、快照更新之後還是昨天（${after.bars} 根）`);
  await sameAsReload('SIM:A001', '1d');
});

test('沒連線時換日，回來之後週 K 重拿、和重新整理後的一樣（第二輪審查 R2-M1）', async () => {
  await page.locator(`${KL} button[data-mode="1w"]`).click();
  await waitChart('SIM:A001', '1w');
  await server.admin('sim.clock', { action: 'jump', ts: at('10:00:00', '2026-12-03') });
  await page.waitForTimeout(3000);
  await setHidden(true);
  await server.admin('sim.drop');
  await page.waitForSelector('.status:not([data-device="open"])', { timeout: 15_000 });
  await closeDay('2026-12-03');
  await server.admin('sim.clock', { action: 'jump', ts: at('09:04:10', '2026-12-04') });
  await page.waitForTimeout(3000);
  const handled = dayHandled();
  // 開著的週 K 圖有重拿（第三輪審查 R3-S2：12/03 與 12/04 在同一週，只比根數與頭尾分不出圖有沒有重拿，所以直接看請求）
  const reloaded = page.waitForRequest((r) => { const u = new URL(r.url()); return u.pathname === '/api/bars' && u.searchParams.get('interval') === '1d'; }, { timeout: 40_000 });
  await setHidden(false);
  await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
  await Promise.all([handled, reloaded]);
  await page.waitForTimeout(3000);
  await sameAsReload('SIM:A001', '1w');
});

/** 扣住下一則 1 分 K 的回應：伺服器已經回了（那一刻的資料），放行之前頁面拿不到。 */
async function holdNextMinuteResponse(): Promise<{ held: () => number; release: () => Promise<void> }> {
  let armed = true;
  let held = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  await page.route('**/api/bars*', async (route) => {
    if (armed && route.request().url().includes('interval=1m')) {
      armed = false;
      held++;
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  return {
    held: () => held,
    release: async () => { open(); await page.waitForTimeout(1500); await page.unroute('**/api/bars*'); },
  };
}

test('分 K 的回應在斷線又連上之後才到：不留下有缺的那一份（第二輪審查 R2-S2）', async () => {
  await page.locator(`${KL} button[data-mode="1m"]`).click();
  await waitChart('SIM:A001', '1m');
  await page.waitForTimeout(2000);
  const hold = await holdNextMinuteResponse();
  try {
    await page.locator(`${KL} button[data-mode="5m"]`).click(); // 5 分 K 要更多天：記憶體裡的不夠，重新拿 1 分 K（被扣住）
    await page.waitForTimeout(300);
    await page.locator(`${KL} button[data-mode="1d"]`).click();
    await waitChart('SIM:A001', '1d');
    assert.equal(hold.held(), 1, '扣住了一則 1 分 K 的回應');
    await server.admin('sim.drop');
    await server.admin('sim.clock', { action: 'jump', ts: at('09:15:10', '2026-12-04') });
    await page.waitForSelector('.status[data-device="open"]', { timeout: 15_000 });
    await page.waitForTimeout(2500);
  } finally {
    await hold.release();
  }
  await page.locator(`${KL} button[data-mode="1m"]`).click();
  await waitChart('SIM:A001', '1m');
  await page.waitForTimeout(1500);
  await sameAsReload('SIM:A001', '1m');
});

test('斷線中發出的分 K 請求，重新連上之後才回來：也不留（第三輪審查 R3-S4）', async () => {
  await page.waitForTimeout(2000);
  await setHidden(true); // 在背景不重連，斷線的狀態留得住
  await server.admin('sim.drop');
  await page.waitForSelector('.status:not([data-device="open"])', { timeout: 15_000 });
  const hold = await holdNextMinuteResponse();
  try {
    await page.locator(`${KL} button[data-mode="5m"]`).click(); // 斷線中切到要重拿分 K 的週期（記憶體斷線時已經丟掉），請求被扣住
    await page.waitForTimeout(500);
    assert.equal(hold.held(), 1, '斷線中發出一則 1 分 K 的請求');
    await page.locator(`${KL} button[data-mode="1d"]`).click(); // 切走：連上時不會重拿分 K
    await waitChart('SIM:A001', '1d');
    await server.admin('sim.clock', { action: 'jump', ts: at('09:25:10', '2026-12-04') });
    await page.waitForTimeout(2000);
    await setHidden(false);
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await page.waitForTimeout(2500);
  } finally {
    await hold.release();
  }
  await page.locator(`${KL} button[data-mode="1m"]`).click();
  await waitChart('SIM:A001', '1m');
  await page.waitForTimeout(1500);
  await sameAsReload('SIM:A001', '1m');
});

test('伺服器換日做到一半時開 App（商品清單已經帶新的一天）：換日完成的通知到了照樣重拿（第三輪審查 R3-S1）', async () => {
  // 伺服器換日時交易日先換，商品清單、快照之後才換，最後才送 tradingDay；這中間開 App 的裝置先從商品清單知道新的一天。
  // 模擬行情的換日是一瞬間，卡不進去，所以改商品清單的回應來做出這個狀態。
  let armed = true;
  await page.route('**/api/instruments', async (route) => {
    if (!armed) { await route.continue(); return; }
    armed = false;
    const response = await route.fetch();
    const body = await response.json() as { tradingDay: string };
    body.tradingDay = '2026-12-07';
    await route.fulfill({ response, json: body });
  });
  try {
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await page.waitForTimeout(2000);
    assert.equal(armed, false, '開 App 時拿到的商品清單帶新的一天');
  } finally {
    await page.unroute('**/api/instruments');
  }
  const handled = dayHandled();
  const snapshot = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/snapshot', { timeout: 40_000 });
  await server.admin('sim.clock', { action: 'jump', ts: at('08:10:00', '2026-12-07') });
  await Promise.all([handled, snapshot]);
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
