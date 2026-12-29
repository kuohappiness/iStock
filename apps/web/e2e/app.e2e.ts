// 網頁 App 的端對端測試（docs/tasks/skeleton.md 第 5 段的必過）：電腦的版面，一台伺服器從頭用到尾（測試照順序跑，後面的用前面的狀態）。
// 跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { decodeSnapshots, summarizePerf } from '@istock/sdk';
import type { PerfGroup, PerfReport, Snapshot } from '@istock/sdk';
import { addDesktopPanel, addToWatchlist, at, chooseMode, DESKTOP, klineLabel, launchBrowser, pairedPage, showTab, simTrades, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

const HISTORY = symbols(5);
let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];
/** 這次測試裡看過、預先載入過的（5-16：trade 只能出現在這些）。 */
const touched = new Set<string>();
const frames: { type: string; data?: { type: string; instrument?: string } }[] = [];

before(async () => {
  server = await startServer({
    instruments: 100, startAt: '10:00',
    history: { ids: HISTORY.map((s) => `SIM:${s}`), from: '2024-01-01', to: '2026-11-30', minuteDays: 20 },
    // 5-9：每天 10:20:00 來源斷線 20 秒
    extraArgs: ['--sim-disconnect', '10:20:00/20'],
  });
  browser = await launchBrowser();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const selectedA = () => page.locator('[data-panel="watchlist"][data-link="A"] tr[aria-selected="true"]').getAttribute('data-instrument');
const panel = (type: string, link = 'A') => page.locator(`[data-panel="${type}"][data-link="${link}"]`);
const waitLabel = async (pattern: RegExp, link = 'A') => {
  await page.waitForFunction(([sel, src]) => new RegExp(src).test(document.querySelector(sel)?.getAttribute('aria-label') ?? ''),
    [`[data-panel="kline"][data-link="${link}"] .kl-chart`, pattern.source] as const, { timeout: 15_000 });
  return (await klineLabel(page, link))!;
};

/** 設定頁〈逐筆〉打勾或取消，回到看盤頁；打勾時點那個分頁（加進來時不搶走正在看的那一頁，沒選到的分頁不畫內容）。 */
async function setTrades(on: boolean): Promise<void> {
  await page.goto('/#/settings');
  await page.locator('[data-testid="show-trades"]').setChecked(on);
  await page.goto('/#/');
  if (on) {
    await page.locator('.dv-tab', { hasText: '逐筆' }).click();
    await panel('trades').waitFor({ state: 'attached' });
  }
  else await page.waitForFunction(() => !document.querySelector('[data-panel="trades"]'));
}

test('5-1 沒配對時出現配對頁；配對後出現預設的版面', async () => {
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  page.on('websocket', (ws) => ws.on('framereceived', (f) => {
    if (typeof f.payload === 'string') { try { frames.push(JSON.parse(f.payload)); } catch { /* 不是 JSON */ } }
  }));
  // 預設版面（docs/tasks/desktop-layout.md 第 1 段）：自選股、K 線、左下一組分頁（今日走勢在最前面）
  for (const [type, link] of [['watchlist', 'A'], ['kline', 'A'], ['intraday', 'A']] as const) {
    await panel(type, link).waitFor({ timeout: 10_000 });
  }
  await page.waitForSelector('.status[data-tone] .pt-text');
  // 後面的測試要用報價 A、報價 B：在編輯版面加進來（預設版面沒有）
  await addDesktopPanel(page, 'quote', 'A');
  await addDesktopPanel(page, 'quote', 'B');
  // 逐筆預設不顯示（草稿 P10）：設定頁打勾，左下那組分頁多一個「逐筆」
  await setTrades(true);
});

test('5-2 自選股 100 檔在跳動；行情時鐘停住後，每一列和伺服器的快照或那一刻的成交一樣', async () => {
  await addToWatchlist(page, symbols(100));
  assert.equal(await page.locator('[data-panel="watchlist"][data-link="A"] tbody tr').count(), 100);
  for (const id of ['SIM:A001', 'SIM:A002']) touched.add(id);
  // 有在跳：A 群組看的那一檔，報價面板的量與資料時間幾秒內會變。
  // 不等成交價：模擬行情裡同一個價可以撐 45 秒以上（A001 在 10:00:04～10:00:49 都是同一價），等價變會偶爾逾時；量與時間每一筆成交都會變。
  await page.waitForFunction(() => document.querySelector('[data-panel="quote"][data-link="A"] [data-testid=quote-last]')?.getAttribute('data-value') !== '', null, { timeout: 15_000 });
  const quoteGrid = () => page.evaluate(() => document.querySelector('[data-panel="quote"][data-link="A"] .qt-grid')?.textContent ?? '');
  const first = await quoteGrid();
  await page.waitForFunction((v) => (document.querySelector('[data-panel="quote"][data-link="A"] .qt-grid')?.textContent ?? '') !== v, first, { timeout: 30_000 });
  // 自選股的列也在跳：正在看的那一列的量會變（審查 R1-S5）
  const volumeOf = () => page.evaluate(() => document.querySelector('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"] td:nth-child(6)')?.getAttribute('data-value'));
  const volume = await volumeOf();
  assert.ok(volume, '自選股那一列有量');
  await page.waitForFunction((v) => document.querySelector('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"] td:nth-child(6)')?.getAttribute('data-value') !== v, volume, { timeout: 30_000 });
  // 每一列即時的都等它訂上之後來過一筆成交（量變了）才停時鐘：向來源訂閱只收得到訂上之後的成交（core.ts 的 onStarted），
  // 訂上之前、上一次刷新快照之後的那幾筆伺服器本來就不知道，那一列要等下一筆成交才追上。不等的話，慢的機器上
  // A004 在 10:00:02.118 那一筆比訂上早、下一筆 10:00:07.108 又比停住晚，列上是 10:00:00.210 那一筆的量（CI 從 12-14 起連敗）。
  // 這裡第一次看到是即時的時記下量，之後要變過一次；後來才變成即時的列也一樣要等。停住之後再看一次（停住前一刻才變成即時的也算）。
  const settle = () => {
    const w = window as unknown as { liveBaseline?: Map<string, string | null>; liveWaiting?: string[] };
    const seen = (w.liveBaseline ??= new Map());
    const rows = [...document.querySelectorAll('[data-panel="watchlist"][data-link="A"] tbody tr[data-from="live"]')];
    const waiting: string[] = [];
    for (const tr of rows) {
      const id = tr.getAttribute('data-instrument')!;
      const v = tr.querySelector('td:nth-child(6)')?.getAttribute('data-value') ?? null;
      if (!seen.has(id)) seen.set(id, v);
      if (seen.get(id) === v) waiting.push(id);
    }
    w.liveWaiting = rows.length < 2 ? ['（即時的列不到 2 列）'] : waiting;
    return w.liveWaiting.length === 0;
  };
  const waiting = () => page.evaluate(() => (window as unknown as { liveWaiting?: string[] }).liveWaiting ?? []);
  await page.waitForFunction(settle, null, { timeout: 30_000, polling: 100 }).catch(async (error: unknown) => {
    throw new Error(`即時的列等不到訂上之後的成交：${(await waiting()).join('、')}`, { cause: error });
  });

  const paused = await server.pause();
  try {
    await page.evaluate(settle);
    assert.deepEqual(await waiting(), [], '停住時每一列即時的都在訂上之後來過成交');
    await comparePaused(paused);
  } finally {
    await server.resume();
  }
});

async function comparePaused(paused: number): Promise<void> {
  await page.waitForTimeout(1500);
  // 用頁面自己的 fetch（帶這台裝置的 cookie）拿伺服器的快照
  const body = await page.evaluate(async () => {
    const res = await fetch('/api/snapshot');
    return { status: res.status, bytes: [...new Uint8Array(await res.arrayBuffer())] };
  });
  assert.equal(body.status, 200);
  const snaps = new Map<string, Snapshot>(decodeSnapshots(new Uint8Array(body.bytes)).map((s) => [s.instrument, s]));
  const rows = await page.locator('[data-panel="watchlist"][data-link="A"] tbody tr').evaluateAll((trs) => trs.map((tr) => {
    const cells = tr.querySelectorAll('td');
    return { id: tr.getAttribute('data-instrument')!, from: tr.getAttribute('data-from'), last: cells[2]!.getAttribute('data-value'), diff: cells[3]!.textContent, volume: cells[5]!.getAttribute('data-value') };
  }));
  let live = 0;
  for (const row of rows) {
    if (row.from === 'live') {
      live++;
      const trades = simTrades(server.instruments, row.id, at('09:00:00'), paused).filter((t) => !t.trial);
      const lastTrade = trades.at(-1)!;
      assert.equal(row.last, String(lastTrade.price), `${row.id} 的成交價`);
      assert.equal(row.volume, String(lastTrade.cumVolume), `${row.id} 的量`);
    } else {
      const s = snaps.get(row.id)!;
      assert.equal(row.last, s.last === undefined ? '' : String(s.last), `${row.id} 的成交價（快照）`);
      assert.equal(row.volume, String(s.volume), `${row.id} 的量（快照）`);
    }
    assert.ok(row.diff && row.diff !== '—', `${row.id} 有漲跌`);
  }
  assert.ok(live >= 2 && live <= 9, `即時訂閱的列數 ${live}`);
}

test('5-3 群組 A 按方向鍵：A 的報價、五檔、逐筆、K 線換成新的一檔；群組 B 不動', async () => {
  const scroller = panel('watchlist').locator('[data-keys]');
  await scroller.focus();
  const before = await selectedA();
  const bQuote = await panel('quote', 'B').locator('.qt-symbol').textContent();
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction((b) => document.querySelector('[data-panel="watchlist"][data-link="A"] tr[aria-selected="true"]')?.getAttribute('data-instrument') !== b, before);
  const now = (await selectedA())!;
  touched.add(now);
  const symbol = now.split(':')[1]!;
  await page.waitForFunction((s) => document.querySelector('[data-panel="quote"][data-link="A"] .qt-symbol')?.textContent === s, symbol);
  const label = await waitLabel(new RegExp(`${now} .*，\\d+ 根`));
  assert.match(label, /K 線圖：SIM:A00\d /);
  // 五檔、逐筆疊在左下那組分頁裡：點標籤才看得到
  await showTab(page, '五檔');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="book"][data-link="A"] .bk-row .bk-bprice')].filter((e) => e.textContent).length >= 5);
  await showTab(page, '逐筆');
  await page.waitForFunction(() => document.querySelector('[data-panel="trades"][data-link="A"] tbody tr') !== null, null, { timeout: 15_000 });
  assert.equal(await panel('quote', 'B').locator('.qt-symbol').textContent(), bQuote);
});

test('5-4、5-21 切換 20 次 K 線圖還是同一個 canvas；六個日週月與還原都能切，同一檔日與還原日之間不發新的請求；分 K 沒有還原', async () => {
  await page.evaluate(() => { (document.querySelector('[data-panel="kline"][data-link="A"] canvas') as HTMLCanvasElement & { __e2e?: number }).__e2e = 1; });
  const sameCanvas = () => page.evaluate(() => (document.querySelector('[data-panel="kline"][data-link="A"] canvas') as HTMLCanvasElement & { __e2e?: number }).__e2e === 1);
  const scroller = panel('watchlist').locator('[data-keys]');
  const labels = new Set<string>();
  // 20 次：在有歷史的 A001～A005 之間來回
  let down = true;
  for (let i = 0; i < 20; i++) {
    await scroller.focus();
    const before = await klineLabel(page);
    const index = Number((await selectedA())!.slice(-3));
    if (index >= 5) down = false;
    if (index <= 1) down = true;
    await page.keyboard.press(down ? 'ArrowDown' : 'ArrowUp');
    const label = await page.waitForFunction((b) => {
      const l = document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? '';
      return l !== b && /，\d+ 根$/.test(l) ? l : false;
    }, before, { timeout: 15_000 });
    labels.add(String(await label.jsonValue()));
    touched.add((await selectedA())!);
  }
  assert.ok(await sameCanvas(), '20 次切換後還是同一個 canvas');
  assert.ok(labels.size >= 5);

  // 全部的週期在「更多」裡（工具列只露出釘選的；第一批第 1 段）
  await panel('kline').locator('.kl-more-toggle').click();
  const buttons = await panel('kline').locator('[data-more-mode]').evaluateAll((bs) => bs.map((b) => b.getAttribute('data-more-mode')!));
  await panel('kline').locator('.kl-more-toggle').click();
  for (const mode of ['1d', '1d+adj', '1w', '1w+adj', '1mo', '1mo+adj']) assert.ok(buttons.includes(mode), `有 ${mode}`);
  for (const m of buttons) if (/^\d+m(\+|$)/.test(m)) assert.ok(!m.includes('+adj'), `分 K 沒有還原：${m}`);
  const modes = ['1d', '1d+adj', '1w', '1w+adj', '1mo', '1mo+adj'];
  const expected: Record<string, RegExp> = {
    '1d': /，日，\d+ 根$/, '1d+adj': /，還原日（還原權息），\d+ 根$/, '1w': /，週，\d+ 根$/, '1w+adj': /，還原週（還原權息），\d+ 根$/, '1mo': /，月，\d+ 根$/, '1mo+adj': /，還原月（還原權息），\d+ 根$/,
  };
  for (let i = 0; i < 20; i++) {
    const mode = modes[i % modes.length]!;
    if (await panel('kline').locator(`.kl-bar > button[data-mode="${mode}"][aria-pressed="true"]`).count()) continue;
    await chooseMode(panel('kline'), mode);
    const label = await waitLabel(expected[mode]!);
    assert.match(label, expected[mode]!);
  }
  assert.ok(await sameCanvas(), '在六個之間切 20 次後還是同一個 canvas');
  // 日 ↔ 還原日不發新的請求
  const requests: string[] = [];
  const onRequest = (r: { url(): string }) => { if (r.url().includes('/api/')) requests.push(r.url()); };
  page.on('request', onRequest);
  for (const mode of ['1d', '1d+adj', '1d', '1d+adj']) {
    await chooseMode(panel('kline'), mode);
    await waitLabel(expected[mode]!);
  }
  page.off('request', onRequest);
  assert.deepEqual(requests, []);
});

test('5-6 圖表的時間：台北 09:00 那一根交給圖表的是 09:00 的 UTC 表示', async () => {
  await chooseMode(panel('kline'), '1m');
  await waitLabel(/，1分，\d+ 根$/);
  const chart = panel('kline').locator('.kl-chart');
  const [firstStart, firstTime] = await Promise.all([chart.getAttribute('data-first-start'), chart.getAttribute('data-first-time')]);
  const start = Number(firstStart);
  const taipei = new Date(start / 1000 + 8 * 3600_000);
  assert.deepEqual([taipei.getUTCHours(), taipei.getUTCMinutes()], [9, 0], '1 分 K 的第一根是 09:00');
  assert.equal(Number(firstTime), Date.UTC(taipei.getUTCFullYear(), taipei.getUTCMonth(), taipei.getUTCDate(), 9, 0) / 1000);
  await chooseMode(panel('kline'), '1d');
  await waitLabel(/，日，\d+ 根$/);
});

test('5-14 圖上沒有 TradingView 的標誌連結；關於頁的連結有 rel="noreferrer"；關於頁有這一版的代號', async () => {
  assert.equal(await page.locator('[data-panel="kline"] a').count(), 0);
  await page.goto('/#/about');
  const links = page.locator('main.page a[href^="http"]');
  assert.ok(await links.count() >= 1);
  for (const rel of await links.evaluateAll((as) => as.map((a) => a.getAttribute('rel')))) assert.match(rel ?? '', /\bnoreferrer\b/);
  // 這一版的代號：實機對它確認手機上是新版
  assert.match(await page.getByTestId('build-id').innerText(), /^([0-9a-f]{7,40}\+?（)?\d{4}-\d{2}-\d{2} \d{2}:\d{2} 打包）?$/);
  await page.goto('/#/');
});

test('5-7 逐筆：伺服器切斷連線再重連，逐筆和用同一個種子重新產生的一樣，沒有缺、沒有重複', async () => {
  await panel('trades').locator('tbody tr[data-ts]').first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(2000);
  await server.admin('sim.drop');
  await page.waitForSelector('.status[data-device="open"]', { timeout: 15_000 });
  await page.waitForTimeout(3000);
  const id = (await panel('quote').locator('.qt-symbol').textContent())!;
  const rows = await panel('trades').locator('tbody tr[data-ts]').evaluateAll((trs) => trs.map((tr) => ({ ts: Number(tr.getAttribute('data-ts')), price: Number(tr.getAttribute('data-price')), size: Number(tr.getAttribute('data-size')) })));
  assert.ok(rows.length >= 2, `逐筆 ${rows.length} 筆`);
  const shown = rows.slice().reverse();
  const truth = simTrades(server.instruments, `SIM:${id}`, shown[0]!.ts, shown.at(-1)!.ts).map((t) => ({ ts: t.ts, price: t.price, size: t.size }));
  assert.deepEqual(shown, truth);
  assert.equal(await panel('trades').locator('tr[data-gap]').count(), 0, '同一個世代接得上，沒有缺口');
});

test('逐筆有新的成交時只插入新的列，舊的列還是同一個元素（不整段重做）', async () => {
  // 讀時間與做記號要在同一次做完：locator 每次都重新找「最上面那一列」，分兩次的話中間剛好來一筆新的成交，
  // 記號會做在新的那一列上（時間卻是舊的那列的），下面一等就成立、找到的記號在第 0 列（CI 偶發 2 次）。
  const ts = await panel('trades').locator('tbody tr[data-ts]').first().evaluate((tr) => {
    (tr as HTMLElement & { e2eKeep?: boolean }).e2eKeep = true;
    return Number(tr.getAttribute('data-ts'));
  });
  await page.waitForFunction((before) => Number(document.querySelector('[data-panel="trades"][data-link="A"] tbody tr[data-ts]')?.getAttribute('data-ts')) > before, ts, { timeout: 90_000, polling: 200 });
  const kept = await panel('trades').locator('tbody tr[data-ts]').evaluateAll((trs) => trs.findIndex((tr) => (tr as HTMLElement & { e2eKeep?: boolean }).e2eKeep));
  assert.ok(kept > 0, `原本最上面那一列 ${kept}`);
});

test('5-16 WebSocket 的資料流：trade 只出現在看過的、最近看過的與預先載入的', async () => {
  const tradeIds = new Set(frames.filter((f) => f.type === 'data' && f.data?.type === 'trade').map((f) => f.data!.instrument!));
  assert.ok(tradeIds.size >= 1);
  // 預先載入的是方向鍵停的那一列的下一列：在 A001～A006 之間
  for (const id of tradeIds) assert.ok(touched.has(id) || /^SIM:A00[1-6]$/.test(id), `${id} 不該有 trade`);
  assert.ok(tradeIds.size <= 9, `有 trade 的檔數 ${tradeIds.size}`);
  // 只在自選股裡的那幾檔只有快照（快照走 HTTP，不在 WebSocket 裡）：自選股的列標成「快照」的有 50 列以上
  const fromSnapshot = await panel('watchlist').locator('tr[data-from="snapshot"]').count();
  assert.ok(fromSnapshot >= 50, `只有快照的列 ${fromSnapshot}`);
});

test('5-9 資料是不是活的：來源斷線時上方顯示、價格變灰；只有快照、超過刷新間隔 2 倍的那檔變灰', async () => {
  // 跳到斷線前 3 秒
  await server.admin('sim.clock', { action: 'jump', ts: at('10:19:57') });
  await page.waitForSelector('.status[data-source="down"], .status[data-source="reconnecting"]', { timeout: 20_000 });
  await page.waitForFunction(() => document.querySelector('[data-panel="quote"][data-link="A"]')?.classList.contains('stale'), null, { timeout: 5000 });
  assert.match(await panel('quote').locator('.qt-flags').textContent() ?? '', /資料不是即時的/);
  // 電腦版 K 線的標題列也寫（第 4 段，第一輪查核 S1）
  assert.match(await panel('kline').locator('.kl-head .kl-flags').textContent() ?? '', /資料不是即時的/);
  await page.waitForSelector('.status[data-source="connected"]', { timeout: 40_000 });
  await page.waitForFunction(() => !document.querySelector('[data-panel="quote"][data-link="A"]')?.classList.contains('stale'), null, { timeout: 10_000 });
  await page.waitForFunction(() => document.querySelector('[data-panel="kline"][data-link="A"] .kl-head .kl-flags')?.textContent === '', null, { timeout: 10_000 });
  // 快照刷新失敗，時鐘跳過 2 倍的刷新間隔：只有快照的列變灰，有即時訂閱的不灰
  await server.admin('sim.snapshots', { result: 'rateLimited' });
  await server.admin('sim.clock', { action: 'jump', ts: at('11:21:00') });
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="watchlist"][data-link="A"] tr.stale[data-from="snapshot"]').length > 50, null, { timeout: 40_000 });
  // 先確認有即時訂閱的列（重連之後也是：審查 R1-M1），再確認它們不灰
  assert.ok(await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-from="live"]').count() > 0, '有即時訂閱的列');
  assert.equal(await page.locator('[data-panel="watchlist"][data-link="A"] tr.stale[data-from="live"]').count(), 0);
  await server.admin('sim.snapshots', { result: 'ok' });
});

test('5-12 沒打開的面板不下載它的程式；打開後才有', async () => {
  // 關掉逐筆面板（編輯版面才關得掉；等於在設定頁關掉，草稿 P10），重新載入：網路紀錄裡沒有 mod-trades
  await page.locator('.layout-lock').click();
  await page.locator('.dv-tab', { hasText: '逐筆' }).hover();
  await page.locator('.dv-tab', { hasText: '逐筆' }).locator('.dv-default-tab-action').click();
  await page.locator('.layout-lock').click();
  await page.waitForFunction(() => !document.querySelector('[data-panel="trades"]'));
  assert.equal(await page.evaluate(() => localStorage.getItem('istock.phone.trades')), null, '關掉逐筆面板＝設定頁的逐筆關掉');
  const urls: string[] = [];
  const onRequest = (r: { url(): string }) => urls.push(r.url());
  page.on('request', onRequest);
  await page.reload();
  await panel('kline').locator('.kl-chart').waitFor();
  await page.waitForTimeout(1000);
  assert.ok(!urls.some((u) => /mod-trades/.test(u)), '逐筆的模組沒有下載');
  assert.ok(urls.some((u) => /mod-kline-chart/.test(u)));
  await setTrades(true);
  page.off('request', onRequest);
  assert.ok(urls.some((u) => /mod-trades/.test(u)), '打開後才下載');
});

test('5-13 效能紀錄頁、下載的 JSON 與 istock-admin perf 一致；JSON 沒有股票代號；不用快取時每一筆都是網路、略過記憶體時每一筆都是 IndexedDB', async () => {
  await page.goto('/#/perf');
  await page.click('button:has-text("清除")');
  await page.getByTestId('auto-times').fill('6');
  await page.getByTestId('auto-run').click();
  await page.waitForFunction(() => location.hash === '#/perf' && document.querySelector('[data-testid=perf-total]')?.textContent === '6', null, { timeout: 120_000 });
  await page.getByTestId('no-cache').check();
  await page.getByTestId('auto-times').fill('4');
  await page.getByTestId('auto-run').click();
  await page.waitForFunction(() => location.hash === '#/perf' && document.querySelector('[data-testid=perf-total]')?.textContent === '10', null, { timeout: 120_000 });
  await page.getByTestId('no-cache').uncheck();
  // 略過記憶體：前面切過、存進 IndexedDB 的，每一筆都從 IndexedDB 讀（backlog：自動切換量不到 IndexedDB）
  await page.getByTestId('skip-memory').check();
  await page.getByTestId('auto-times').fill('4');
  await page.getByTestId('auto-run').click();
  await page.waitForFunction(() => location.hash === '#/perf' && document.querySelector('[data-testid=perf-total]')?.textContent === '14', null, { timeout: 120_000 });
  await page.getByTestId('skip-memory').uncheck();
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('button:has-text("下載 JSON")')]);
  const text = await (await download.createReadStream()).toArray().then((chunks) => Buffer.concat(chunks as Buffer[]).toString('utf8'));
  assert.doesNotMatch(text, /SIM:|A0\d\d/);
  const report = JSON.parse(text) as { switches: { condition: { source: string; auto: boolean } }[] };
  assert.equal(report.switches.length, 14);
  assert.deepEqual(report.switches.slice(6, 10).map((s) => s.condition.source), ['network', 'network', 'network', 'network']);
  assert.deepEqual(report.switches.slice(10).map((s) => s.condition.source), ['idb', 'idb', 'idb', 'idb']);
  assert.ok(report.switches.every((s) => s.condition.auto));
  const table = await page.locator('[data-testid=perf-table] tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.children].map((td) => td.textContent)));
  await page.getByTestId('upload').click();
  await page.waitForSelector('text=上傳了');
  const out = (await server.admin('perf')) as { switches: number; summary: PerfGroup[] }[];
  assert.equal(out.length, 1);
  assert.equal(out[0]!.switches, 14);
  // 三邊的數字一樣（不只次數；審查 R1-S5）：伺服器印的和下載的 JSON 算出來的一樣，頁面上每一格照固定的格式寫同一組數字
  assert.deepEqual(out[0]!.summary, summarizePerf(JSON.parse(text) as PerfReport));
  const ms = (v: number) => v.toFixed(1);
  const cell = (st: PerfGroup['price']) => (st ? `${ms(st.median)} / ${ms(st.p95)} / ${ms(st.max)}` : '—');
  const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
  assert.ok(out[0]!.summary.length > 0);
  assert.deepEqual(table, out[0]!.summary.map((g) => [g.key, String(g.total), pct(g.interruptedRatio), cell(g.price), pct(g.nextFrameRatio), cell(g.chart), cell(g.chartFirst)]));
  await page.goto('/#/');
});

test('電腦的版面高度有半個像素時不會一直跳（Windows 的捲軸佔寬度；Playwright 預設不畫捲軸，另開一個畫捲軸的）', async () => {
  const scrolling = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
  try {
    const { context: own, page: p } = await pairedPage(scrolling, server, DESKTOP);
    // Windows 的字型讓上方列高 42.5 像素，下面的看盤版面跟著多出半個像素
    await p.evaluate(() => Object.assign((document.querySelector('.topbar') as HTMLElement).style, { height: '42.5px', boxSizing: 'border-box', flexWrap: 'nowrap' }));
    const seen = await p.evaluate(() => new Promise<{ sizes: string[]; scrollbar: boolean }>((resolve) => {
      const board = document.querySelector('.board') as HTMLElement;
      const sizes = new Set<string>();
      let scrollbar = false;
      const look = () => {
        sizes.add(`${board.clientWidth}x${board.clientHeight}`);
        const root = document.documentElement;
        if (root.scrollHeight > root.clientHeight || root.scrollWidth > root.clientWidth || innerWidth !== root.clientWidth) scrollbar = true;
      };
      const ro = new ResizeObserver(look);
      ro.observe(board);
      const timer = setInterval(look, 16);
      setTimeout(() => { ro.disconnect(); clearInterval(timer); look(); resolve({ sizes: [...sizes], scrollbar }); }, 1500);
    }));
    assert.equal(seen.sizes.length, 1, `版面大小在 ${seen.sizes.join('、')} 之間跳`);
    assert.equal(seen.scrollbar, false, '整頁出現捲軸');
    await own.close();
  } finally {
    await scrolling.close();
  }
});

test('預設版面：左欄 1600 寬時 256、窄的（iPad 直放 820）200、K 線佔滿剩下的；在設定頁重新整理才建立的預設版面也一樣', async () => {
  const width = (p: Page, panel: string) => p.locator(`[data-panel="${panel}"][data-link="A"]`).first().evaluate((el) => el.getBoundingClientRect().width);
  for (const [viewport, side] of [[{ width: 1600, height: 900 }, 256], [{ width: 820, height: 1180 }, 200]] as const) {
    const check = async (p: Page) => {
      assert.ok(Math.abs((await width(p, 'watchlist')) - side) <= 4, `自選股約 ${side}（${await width(p, 'watchlist')}）`);
      assert.ok(Math.abs((await width(p, 'kline')) - (viewport.width - side)) <= 6, `K 線佔滿剩下的（${await width(p, 'kline')}）`);
    };
    const { context: own, page: p, errors: errs } = await pairedPage(browser, server, { ...DESKTOP, viewport });
    try {
      await p.waitForSelector('[data-panel="kline"][data-link="A"]');
      await check(p);
      // 沒有存版面、在設定頁重新整理：看盤區藏著時建立的預設版面
      await p.evaluate(() => localStorage.removeItem('istock.layout.desktop')); // leak-ok: 版面的儲存名稱，不是金鑰
      await p.goto('/#/settings');
      await p.reload();
      await p.getByTestId('appearance').waitFor();
      // 等版面在看盤區藏著時建好，再回看盤頁（不然可能變成顯示之後才建立，測不到藏著的那條路）
      await p.waitForSelector('[data-panel="kline"][data-link="A"]', { state: 'attached' });
      await p.goto('/#/');
      await p.waitForSelector('[data-panel="kline"][data-link="A"]');
      await check(p);
      assert.deepEqual(errs, []);
    } finally {
      await own.close();
    }
  }
});

test('設定頁：主機的作業系統快停止安全更新時，最上面寫出日期；平常沒有這一段', async () => {
  const note = (p: Page) => p.getByTestId('host-support-ends');
  await page.goto('/#/settings');
  await page.getByTestId('appearance').waitFor();
  assert.equal(await note(page).count(), 0);
  const { context: own, page: p, errors: errs } = await pairedPage(browser, server, DESKTOP);
  try {
    await p.routeWebSocket('**/ws', (ws) => {
      const upstream = ws.connectToServer();
      upstream.onMessage((data) => { ws.send(typeof data === 'string' && data.startsWith('{"type":"hello"') ? JSON.stringify({ ...JSON.parse(data), hostSupportEnds: '2031-05-01' }) : data); });
    });
    await p.goto('/#/settings');
    await p.reload();
    await note(p).waitFor();
    assert.match(await note(p).innerText(), /2031-05-01 起不再有安全更新/);
    assert.deepEqual(errs, []);
  } finally {
    await own.close();
  }
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
