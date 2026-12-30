// 網頁 App 的端對端測試：電腦版第 6 段「今日走勢吸附到今天的 K 棒」（docs/tasks/desktop-layout.md 的 DL-6-1、DL-6-2）。
// 1536×864、固定種子的模擬行情、有幾個月日 K 的歷史，時鐘跳到 12:40（今天的分時有大半天），量高度時停住行情。
// 高度的比對：K 線那邊從圖表自己的畫布讀現價那條點線在第幾列（不經過交出來的座標），今日走勢那邊讀現價圓點在畫面上的位置。
// 測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && node --test apps/web/e2e/desktop-snap.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addDesktopPanel, addToWatchlist, afterLayout, at, chooseMode, closeTab, deskPref, launchBrowser, pairedPage, showTab, startServer, symbols, tabLocator } from './harness.ts';
import type { E2EServer } from './harness.ts';

const VIEW = { viewport: { width: 1536, height: 864 }, colorScheme: 'dark' as const, serviceWorkers: 'block' as const };
const STORE = 'istock.layout.desktop'; // leak-ok: 版面的儲存名稱，不是金鑰

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({ instruments: 20, startAt: '09:00', history: { ids: symbols(3).map((s) => `SIM:${s}`), from: '2026-07-01', to: '2026-11-30', minuteDays: 3 } });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, VIEW));
  page.setDefaultTimeout(10_000);
  await addToWatchlist(page, symbols(3));
  await pick('A001');
  await page.waitForTimeout(1500); // 訂到即時成交之後才跳，跳過的這段成交才會組成今天的 1 分 K
  await server.admin('sim.clock', { action: 'jump', ts: at('12:40') });
  await drawn();
  await page.waitForTimeout(3000);
  await server.pause();
  await page.waitForTimeout(500);
  await reload();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const lock = () => page.locator('.layout-lock');
const kline = (n = 0) => page.locator('[data-panel="kline"]').nth(n);
const slot = (n = 0) => kline(n).locator('.kl-today');
const grip = () => page.locator('.dock-snap-grip');
const mark = () => page.locator('.dock-snap-mark');
const boxOf = async (sel: string) => (await page.locator(sel).first().boundingBox())!;
const near = (a: number, b: number, d: number, what: string) => assert.ok(Math.abs(a - b) <= d, `${what}：${a} 與 ${b}`);
/** seen：重新整理後看得到今日走勢（疊在別頁後面時不畫）。 */
async function reload(seen = true): Promise<void> {
  await page.reload();
  await page.waitForFunction(() => Number(document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('data-bars')) > 50, undefined, { timeout: 30_000 });
  if (seen) { await drawn(); await nextTrade(); }
}
/**
 * 等到一筆即時成交再停住行情：剛打開時今日走勢只有收完的那幾分鐘，下一筆成交到了圓點才是現價（K 線一打開就是）。
 * 行情一直停著的話，上一分鐘的收盤剛好不是現價時，兩邊就一直差著。
 */
async function nextTrade(): Promise<void> {
  const total = () => page.locator('[data-panel="intraday"]').first().evaluate((e) => /總量 ([\d,]+)/.exec(e.textContent ?? '')?.[1]);
  const before = await total();
  assert.ok(before, '看得到總量');
  await server.resume();
  for (const until = Date.now() + 20_000; await total() === before; ) { assert.ok(Date.now() < until, '等不到下一筆成交'); await page.waitForTimeout(50); }
  await server.pause();
  await page.waitForTimeout(500);
}
async function pick(symbol: string): Promise<void> {
  await page.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${symbol}"]`).click();
  await page.waitForFunction((id) => {
    const c = document.querySelector('[data-panel="kline"] .kl-chart');
    return c?.getAttribute('data-instrument') === id && Number(c.getAttribute('data-bars')) > 50;
  }, `SIM:${symbol}`, { timeout: 30_000 });
}
/** 今日走勢畫好了（有好幾十分鐘的線）。 */
const drawn = () => page.waitForFunction(() => {
  const svg = document.querySelector('[data-panel="intraday"] .ic-svg');
  return !!svg && !svg.classList.contains('blank') && (svg.querySelector('.ic-line.up')?.getAttribute('points') ?? '').split(' ').length > 60;
}, undefined, { timeout: 15_000 });
/** 剛換到的那一檔：現價到了 K 線，今天那一塊也有成交。 */
const drawnToday = (symbol: string) => page.waitForFunction((id) => {
  const row = document.querySelector(`[data-panel="watchlist"] tr[data-instrument="${id}"] td:nth-child(3)`)?.textContent?.trim();
  const last = document.querySelector('.kl-docked .kl-tag-last')?.textContent;
  const svg = document.querySelector('.kl-today .ic-svg');
  return !!row && row === last && !svg?.classList.contains('blank');
}, `SIM:${symbol}`, { timeout: 20_000 });
const setEditing = async (on: boolean) => {
  if ((await lock().getAttribute('aria-pressed') === 'true') !== on) await lock().click();
  await afterLayout(page);
};
/** 版面存檔裡：接著今日走勢的 K 線有幾張、dockview 裡有幾塊今日走勢。 */
const stored = () => page.evaluate((k) => {
  const { dock } = JSON.parse(localStorage.getItem(k)!) as { dock: { panels: Record<string, { contentComponent: string; params?: { snap?: string } }> } };
  const all = Object.values(dock.panels);
  return { snapped: all.filter((p) => p.contentComponent === 'kline' && p.params?.snap === 'intraday').length, loose: all.filter((p) => p.contentComponent === 'intraday').length };
}, STORE);
/** 左下那組分頁的標籤。 */
const stack = () => page.evaluate(() => [...document.querySelectorAll('.dv-tabs-and-actions-container')]
  .map((h) => [...h.querySelectorAll('.dv-tab .dv-default-tab-content')].map((t) => t.textContent ?? '')).find((h) => h.includes('五檔')) ?? []);

/** 在「⋯」的「今日走勢接在哪些週期」勾選，回傳改完之後勾著的。 */
async function dockModes(want: Record<string, boolean>, n = 0): Promise<string[]> {
  await kline(n).locator('.kl-dots').click();
  await kline(n).locator('.kl-dock-toggle').click();
  for (const [mode, on] of Object.entries(want)) await kline(n).locator(`[data-dock-mode="${mode}"]`).setChecked(on);
  const on = await kline(n).locator('[data-dock-mode]:checked').evaluateAll((es) => es.map((e) => (e as HTMLElement).dataset.dockMode!));
  await page.keyboard.press('Escape');
  assert.equal(await kline(n).locator('.kl-dock-modes').isVisible(), false, 'Esc 收起來');
  await afterLayout(page);
  return on;
}
/** 換週期，等新的 K 線畫好。 */
async function mode(key: string): Promise<void> {
  await chooseMode(kline(), key);
  await page.waitForFunction((m) => document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('data-shown-mode') === m, key);
  await afterLayout(page);
}
const docked = () => slot().isVisible();

/** 從標籤（或把手）拖到某一點；放開前回傳亮著的落點（自己的那一種與裡面的字）。 */
async function drag(from: { x: number; y: number; width: number; height: number }, to: { x: number; y: number }): Promise<{ shown: boolean; text: string }> {
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 20, from.y + from.height / 2 + 20, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.waitForTimeout(150);
  const seen = { shown: await mark().isVisible(), text: (await mark().textContent()) ?? '' };
  await page.mouse.up();
  await page.waitForTimeout(200);
  return seen;
}
/** 把今日走勢的標籤拖到第 n 張 K 線今天那根 K 棒的右邊。 */
async function snapTo(n = 0, dx = 140): Promise<{ shown: boolean; text: string }> {
  await setEditing(true);
  const kl = (await kline(n).locator('.kl-chart').boundingBox())!;
  return drag((await tabLocator(page, '今日走勢').boundingBox())!, { x: kl.x + kl.width - dx, y: kl.y + kl.height / 2 });
}

/** 把標籤拖到第 n 張 K 線的同一個地方看有沒有亮出落點，再拖回標籤上放開（版面不變）。 */
async function lights(title: string, n = 0): Promise<boolean> {
  const tab = (await tabLocator(page, title).boundingBox())!;
  const kl = (await kline(n).locator('.kl-chart').boundingBox())!;
  const home = { x: tab.x + tab.width / 2, y: tab.y + tab.height / 2 };
  await page.mouse.move(home.x, home.y);
  await page.mouse.down();
  await page.mouse.move(home.x + 20, home.y + 20, { steps: 5 });
  await page.mouse.move(kl.x + kl.width - 100, kl.y + kl.height / 2, { steps: 12 });
  await page.waitForTimeout(150);
  const seen = await mark().isVisible();
  await page.mouse.move(home.x, home.y, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  return seen;
}

/**
 * 現價在兩邊的高度（CSS 像素，從 K 線那一格的最上面算起）：k 是圖表畫布上現價那條點線的那一列（整列同色的點最多的那一列），
 * t 是今日走勢現價圓點的圓心。同一格裡讀（畫完那一格之後）。
 */
interface Heights { k: number; t: number }
const HEIGHTS = `(() => {
  const root = document.querySelector('[data-panel="kline"] .kl-docked');
  const canvas = root.querySelector('.kl-chart tr td:nth-child(2) canvas');
  const box = canvas.getBoundingClientRect();
  const [r, g, b] = getComputedStyle(root.querySelector('.kl-tag-last')).color.match(/[0-9.]+/g).map(Number);
  const { width, height } = canvas;
  const { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
  let best = 0, row = -1;
  for (let y = 0; y < height; y++) {
    let n = 0;
    for (let x = 0; x < width; x++) { const i = (y * width + x) * 4; if (Math.abs(data[i] - r) < 40 && Math.abs(data[i + 1] - g) < 40 && Math.abs(data[i + 2] - b) < 40) n++; }
    if (n > best) { best = n; row = y; }
  }
  const dot = root.querySelector('.ic-dot').getBoundingClientRect();
  return { k: best > width * 0.35 ? (row + 0.5) * box.height / height : -1, t: dot.y + dot.height / 2 - box.y };
})()`;
const heights = async (): Promise<Heights> => {
  await afterLayout(page);
  await afterLayout(page);
  return page.evaluate(HEIGHTS) as Promise<Heights>;
};
/** 接下來 n 格，每一格畫完之後各讀一次。 */
const sample = (n: number) => page.evaluate(([code, count]) => new Promise<{ k: number; t: number }[]>((done) => {
  const out: { k: number; t: number }[] = [];
  const read = new Function(`return ${code as string}`) as () => { k: number; t: number };
  const step = () => requestAnimationFrame(() => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { out.push(read()); if (out.length < (count as number)) step(); else done(out); };
    ch.port2.postMessage(0);
  });
  step();
}), [HEIGHTS, n] as const);
async function sameHeight(what: string): Promise<Heights> {
  const h = await heights();
  assert.ok(h.k > 0, `${what}：讀得到 K 線的現價那條線`);
  near(h.k, h.t, 1, `${what}：現價在 K 線與今日走勢的高度一樣`);
  return h;
}

test('DL-6-1 編輯版面把今日走勢拖到今天的 K 棒右邊：亮出落點，放開接在 K 棒與價格軸之間，只有一條價格軸', async () => {
  await setEditing(true);
  assert.equal(await lights('五檔'), false, '別的面板拖到同一個地方沒有這個落點');
  const seen = await snapTo();
  assert.deepEqual(seen, { shown: true, text: '接在今天的 K 棒右邊' });
  assert.equal(await mark().isVisible(), false, '放開後落點收起來');
  await drawn();
  assert.deepEqual(await stack(), ['五檔', '分價', '到價提醒'], '左下那組少了今日走勢');
  assert.ok(await page.locator('[data-panel="book"]').isVisible(), '那一組換看旁邊的五檔');
  await setEditing(false);
  const [pane, today, axis] = await Promise.all([boxOf('.kl-docked .kl-chart tr td:nth-child(2)'), boxOf('.kl-today'), boxOf('.kl-docked .kl-chart tr td:nth-child(3)')]);
  near(today.x, pane.x + pane.width, 1, '緊接在 K 線那一格右邊');
  near(axis.x, today.x + today.width, 1, '價格軸在今日走勢的右邊');
  near(axis.x + axis.width, 1536, 1, '價格軸貼齊右緣');
  assert.equal(await slot().locator('.ic-axis-box:not(.off), .ic-axis-price:not(.off)').count(), 0, '今日走勢不畫自己的價格軸');
  // 今天那根 K 棒在最右邊、緊接著今日走勢
  const right = await kline().locator('.kl-chart').evaluate((e) => Number((e as HTMLElement).dataset.rightEdge) - Number((e as HTMLElement).dataset.slots));
  near(right, -0.5, 0.6, 'K 線停在最新一根');
  // 成交量、時間軸也在同一段高度
  const [vol, time] = await Promise.all([page.locator('.kl-docked .kl-chart table tr').nth(2).boundingBox(), page.locator('.kl-docked .kl-chart table tr').last().boundingBox()]);
  const bars = await page.evaluate(() => { const r = [...document.querySelectorAll('.kl-today .ic-vol')].map((e) => e.getBoundingClientRect()); return { top: Math.min(...r.map((x) => x.top)), bottom: Math.max(...r.map((x) => x.bottom)) }; });
  near(bars.bottom, vol!.y + vol!.height, 1, '量柱站在成交量那一格的底');
  assert.ok(bars.top >= vol!.y, '量柱不超出成交量那一格');
  const label = await page.locator('.kl-today .ic-axis').nth(1).boundingBox();
  assert.ok(label!.y >= time!.y && label!.y + label!.height <= time!.y + time!.height + 1, '時間寫在同一條時間軸上');
  const { t: dot } = await sameHeight('剛接上');
  // 現價的橫線、十字線的橫線都接著畫過今天那一塊
  const line = await page.locator('.kl-today-line:not([hidden])').first().boundingBox();
  near(line!.y - pane.y, dot, 1.5, '現價線畫過今天那一塊');
  assert.ok(line!.width >= today.width - 1, '一路到價格軸');
  await page.mouse.move(pane.x + pane.width / 2, pane.y + 200);
  await afterLayout(page);
  near((await boxOf('.kl-today-cross')).y, pane.y + 200, 1.5, '十字線的橫線接過去');
  await page.mouse.move(pane.x + pane.width / 2, 5);
  await afterLayout(page);
  assert.equal(await page.locator('.kl-today-cross').isVisible(), false);
  // 橫格線接成一條：圖表畫布上每一條橫格線的列，今日走勢那邊都有
  const grid = await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.kl-docked .kl-chart tr td:nth-child(2) canvas')!;
    const ratio = canvas.getBoundingClientRect().height / canvas.height;
    const ctx = canvas.getContext('2d')!;
    // 最左邊第 2 個像素那一行：沒有 K 棒，只有底色和橫格線（現價那條點線的顏色不同）
    const { data } = ctx.getImageData(1, 0, 1, canvas.height);
    const count = new Map<string, number[]>();
    for (let y = 0; y < canvas.height; y++) { const c = data.slice(y * 4, y * 4 + 3).join(); (count.get(c) ?? count.set(c, []).get(c)!).push((y + 0.5) * ratio); }
    const rows = [...count.values()].sort((a, b) => b.length - a.length)[1]!;
    const top = document.querySelector('.kl-today')!.getBoundingClientRect().y;
    return { rows, ticks: [...document.querySelectorAll('.kl-today .ic-tick:not(.off)')].map((e) => { const r = e.getBoundingClientRect(); return r.y + r.height / 2 - top; }) };
  });
  assert.ok(grid.rows.length >= 4, `讀得到橫格線（${grid.rows}）`);
  assert.equal(grid.ticks.length, grid.rows.length);
  for (const y of grid.rows) assert.ok(grid.ticks.some((t) => Math.abs(t - y) <= 1), `${y} 的橫格線接得上（${grid.ticks}）`);
});

test('DL-6-1 K 線縮放、拖去看歷史、改大小：兩邊一起變，畫面上每一格都一樣高', async () => {
  const before = await sameHeight('縮放前');
  const kl = (await kline().locator('.kl-chart').boundingBox())!;
  await page.mouse.move(kl.x + kl.width / 2, kl.y + 200);
  // 滾輪放大：看得到的根數少了、價格範圍變了
  const frames = sample(45);
  for (let i = 0; i < 16; i++) { await page.mouse.wheel(0, -240); await page.waitForTimeout(30); }
  const seen = await frames;
  const after = await sameHeight('放大後');
  assert.ok(Math.abs(after.k - before.k) > 5, `價格軸真的變了（${before.k} → ${after.k}）`);
  assert.ok(new Set(seen.map((h) => Math.round(h.t))).size > 2, '途中有好幾種高度');
  // 圖在放大時那一列的點線可能被 K 棒擋住而讀錯：讀得到的每一格都要一樣高
  const good = seen.filter((h) => h.k > 0);
  assert.ok(good.length > 20, `讀得到的格數 ${good.length}`);
  for (const h of good) near(h.k, h.t, 1, '縮放途中同一格');

  // 拖去看七月：那一段的價格範圍本來放不下今天，今天的高低也算進去
  await page.mouse.move(kl.x + 100, kl.y + 200);
  await page.mouse.down();
  await page.mouse.move(kl.x + kl.width - 40, kl.y + 200, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const past = await kline().locator('.kl-chart').evaluate((e) => Number((e as HTMLElement).dataset.rightEdge) - Number((e as HTMLElement).dataset.slots));
  assert.ok(past < -10, `看的是歷史（離最新 ${past} 根）`);
  const pane = await boxOf('.kl-docked .kl-chart tr td:nth-child(2)');
  const [hi, lo] = await page.evaluate(() => { const r = document.querySelector('.kl-today .ic-dot')!.getBoundingClientRect(); return [r.top, r.bottom]; });
  assert.ok(hi! > pane.y && lo! < pane.y + pane.height, '今天的走勢還在畫面裡');
  await sameHeight('看歷史');

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.waitForTimeout(300);
  await sameHeight('視窗變小');
  const [slotBox, axis] = await Promise.all([boxOf('.kl-today'), boxOf('.kl-docked .kl-chart tr td:nth-child(3)')]);
  near(axis.x, slotBox.x + slotBox.width, 1, '縮小後價格軸還接著');
  near(slotBox.width, (await boxOf('.kl-body')).width * 0.26, 2, '寬度照縮小後的面板重算');
  await page.setViewportSize(VIEW.viewport);
  await page.waitForTimeout(300);
  await sameHeight('視窗變回來');
});

test('看歷史時今天的高低也放得下：那一段的價格比今天高很多，K 線的價格範圍照樣包進今天', async () => {
  await server.resume();
  await pick('A003');
  await drawnToday('A003');
  await server.pause();
  await page.waitForTimeout(500);
  const kl = (await kline().locator('.kl-chart').boundingBox())!;
  await page.mouse.move(kl.x + kl.width / 2, kl.y + 200);
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, -240); await page.waitForTimeout(20); }
  for (let i = 0; i < 6; i++) {
    await page.mouse.move(kl.x + 100, kl.y + 200);
    await page.mouse.down();
    await page.mouse.move(kl.x + kl.width - 40, kl.y + 200, { steps: 6 });
    await page.mouse.up();
  }
  await page.waitForTimeout(300);
  const pane = await boxOf('.kl-docked .kl-chart tr td:nth-child(2)');
  const dot = await boxOf('.kl-today .ic-dot');
  assert.ok(dot.y > pane.y && dot.y + dot.height < pane.y + pane.height, `現價圓點在 K 線那一格的高度裡（${dot.y}，那一格 ${pane.y}～${pane.y + pane.height}）`);
  await sameHeight('看歷史（A003）');
});

test('DL-6-1 換股票、換週期：今日走勢跟著 K 線那一檔，高度照樣一樣；現價框與點右軸設提醒照常', async () => {
  // 第二檔剛開始訂即時成交：讓時鐘走一下，今天那一塊才有成交
  await server.resume();
  await pick('A002');
  await drawnToday('A002');
  await server.pause();
  await page.waitForTimeout(500);
  await sameHeight('換到第二檔');
  await dockModes({ '5m': true, '1w+adj': true });
  for (const mode of ['5m', '1w+adj', '1d+adj']) {
    await chooseMode(kline(), mode);
    await page.waitForFunction((m) => document.querySelector('.kl-docked .kl-chart')?.getAttribute('data-shown-mode') === m, mode);
    await page.waitForTimeout(500);
    await sameHeight(`週期 ${mode}`);
  }
  await dockModes({ '5m': false, '1w+adj': false });
  // 點今日走勢不會設提醒；點右邊的價格軸用那個位置的價格設
  const [today, axis] = await Promise.all([boxOf('.kl-today'), boxOf('.kl-docked .kl-chart tr td:nth-child(3)')]);
  await page.mouse.click(today.x + today.width / 2, axis.y + 120);
  assert.equal(await page.locator('dialog.alert-editor[open]').count(), 0);
  await page.mouse.click(axis.x + axis.width / 2, axis.y + 120);
  await page.locator('dialog.alert-editor[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog.alert-editor[open]').waitFor({ state: 'detached' });
  await pick('A001');
  await drawn();
});

test('DL-6-2 重新整理後還接著；鎖定時拖不動、沒有 ×；拖離放回左下那組後是自己的價格軸，再重新整理照存的', async () => {
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 });
  await reload();
  assert.ok(await slot().isVisible(), '重新整理後還接著');
  await sameHeight('重新整理後');
  // 鎖定
  assert.equal(await page.locator('.dock-snap-close').isVisible(), false);
  const target = (await tabLocator(page, '五檔').boundingBox())!;
  assert.equal((await drag((await grip().boundingBox())!, { x: target.x + 10, y: target.y + 8 })).shown, false, '鎖定時拖不動');
  assert.ok(await slot().isVisible());
  // 拖一下又回到原位：不變
  await setEditing(true);
  const today = await boxOf('.kl-today');
  assert.equal((await drag((await grip().boundingBox())!, { x: today.x + 100, y: today.y + 200 })).shown, false);
  assert.ok(await slot().isVisible(), '放回原位還是接著');
  // Esc 取消
  const from = (await grip().boundingBox())!;
  await page.mouse.move(from.x + 20, from.y + 10);
  await page.mouse.down();
  await page.mouse.move(target.x + 10, target.y + 60, { steps: 8 });
  assert.ok(await mark().isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await mark().isVisible(), false);
  await page.mouse.up();
  assert.ok(await slot().isVisible(), 'Esc 取消拖離');
  // 拖到左下那組的標籤列：疊成分頁
  const tab = (await tabLocator(page, '五檔').boundingBox())!;
  assert.deepEqual(await drag((await grip().boundingBox())!, { x: tab.x + 10, y: tab.y + 8 }), { shown: true, text: '' });
  assert.equal(await slot().isVisible(), false);
  assert.deepEqual(await stack(), ['今日走勢', '五檔', '分價', '到價提醒'], '回到左下那組的第一頁');
  assert.deepEqual(await stored(), { snapped: 0, loose: 1 });
  await drawn();
  const own = () => page.locator('[data-panel="intraday"] .ic-axis-box-up:not(.off)').count();
  assert.equal(await own(), 1, '改回自己的價格軸');
  const axis = await boxOf('[data-panel="kline"] .kl-chart tr td:nth-child(3)');
  const pane = await boxOf('[data-panel="kline"] .kl-chart tr td:nth-child(2)');
  near(axis.x, pane.x + pane.width, 1, 'K 線的價格軸回到圖的右邊');
  near(axis.x + axis.width, 1536, 1, 'K 線補滿');
  await setEditing(false);
  await reload();
  assert.equal(await slot().isVisible(), false, '重新整理後還是分開的');
  assert.equal(await own(), 1);
});

test('DL-6-2 拖離也能並排：放到五檔那一塊的下緣；按 × 關掉，從「面板」加得回來', async () => {
  await snapTo();
  await drawn();
  await showTab(page, '五檔');
  const book = (await page.locator('[data-panel="book"]').boundingBox())!;
  assert.ok((await drag((await grip().boundingBox())!, { x: book.x + book.width / 2, y: book.y + book.height - 8 })).shown);
  const [b, i] = [await boxOf('[data-panel="book"]'), await boxOf('[data-panel="intraday"]')];
  assert.ok(i.y > b.y + b.height - 2 && Math.abs(i.x - b.x) < 2, '並排在五檔下面');
  await snapTo();
  await drawn();
  await page.locator('.dock-snap-close').click();
  assert.equal(await slot().isVisible(), false);
  assert.deepEqual(await stored(), { snapped: 0, loose: 0 });
  await setEditing(false);
  await addDesktopPanel(page, 'intraday');
  await page.locator('[data-panel="intraday"]').waitFor();
  await setEditing(true);
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  await setEditing(false);
});

test('接著時搬 K 線、關掉落點那一塊、鎖定版面：今日走勢不會多一份、不會不見', async () => {
  await snapTo();
  await drawn();
  // K 線搬到自選股那一塊的上緣（換一組）
  const list = (await page.locator('[data-panel="watchlist"]').boundingBox())!;
  await drag((await tabLocator(page, 'K 線圖').boundingBox())!, { x: list.x + list.width / 2, y: list.y + 6 });
  await page.waitForTimeout(300);
  assert.ok((await kline().boundingBox())!.x < 5, 'K 線真的搬到左邊');
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 }, '跟著 K 線搬，沒有多一份');
  // 疊進自選股那一組，再從那一組拉出來（dockview 是先從舊的一組拿掉、再放進新的一組）
  const middle = async (sel: string, y = 0.5) => { const r = (await page.locator(sel).first().boundingBox())!; return { x: r.x + r.width / 2, y: r.y + r.height * y }; };
  await drag((await tabLocator(page, 'K 線圖').boundingBox())!, await middle('[data-panel="watchlist"]'));
  assert.equal(await page.locator('[data-panel="watchlist"]').isVisible(), false, 'K 線疊在自選股上面');
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 }, '疊進別的一組');
  await drag((await tabLocator(page, 'K 線圖').boundingBox())!, await middle('[data-panel="kline"]', 0.97));
  assert.ok(await page.locator('[data-panel="watchlist"]').isVisible(), '又分成兩塊');
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 }, '從別的一組拉出來');
  await reload();
  assert.deepEqual([await slot().isVisible(), await page.locator('[data-panel="intraday"]').count()], [true, 1]);
  await setEditing(true);
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  await setEditing(false);

  // 拖離到一半，用鍵盤關掉落點那一塊
  await addDesktopPanel(page, 'alerts');
  await snapTo();
  await drawn();
  const hold = async (sel: string) => {
    const [g, to] = [(await grip().boundingBox())!, await boxOf(sel)];
    await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
    assert.ok(await mark().isVisible(), '亮出落點');
  };
  await hold('[data-panel="alerts"]');
  await tabLocator(page, '全部提醒').focus();
  await page.keyboard.press('Delete');
  await page.locator('[data-panel="alerts"]').waitFor({ state: 'detached' });
  assert.equal(await mark().isVisible(), false, '那一塊沒了，落點收掉');
  await page.mouse.up();
  await afterLayout(page);
  assert.deepEqual([await slot().isVisible(), await stored()], [true, { snapped: 1, loose: 0 }], '還接著');

  // 拖離到一半鎖定再打開：那一次拖拉作廢
  await hold('[data-panel="book"]');
  for (const on of ['false', 'true']) {
    await lock().focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction((v) => document.querySelector('.layout-lock')?.getAttribute('aria-pressed') === v, on);
    assert.equal(await mark().isVisible(), false, '鎖定就收掉落點');
  }
  await page.mouse.up();
  await afterLayout(page);
  assert.deepEqual([await slot().isVisible(), await stored()], [true, { snapped: 1, loose: 0 }]);
  // 拖離到一半用鍵盤換到疊在 K 線上的另一頁：那一次拖拉作廢
  await setEditing(false);
  await addDesktopPanel(page, 'alerts');
  await setEditing(true);
  await drag((await tabLocator(page, '全部提醒').boundingBox())!, await middle('[data-panel="kline"]'));
  await tabLocator(page, 'K 線圖').click();
  await slot().waitFor();
  await hold('[data-panel="book"]');
  await tabLocator(page, '全部提醒').focus();
  await page.keyboard.press('Enter');
  await page.locator('[data-panel="alerts"]').waitFor();
  await page.locator('[data-panel="kline"]').waitFor({ state: 'hidden' });
  assert.equal(await mark().isVisible(), false, '換到別頁就收掉落點');
  await page.mouse.up();
  await tabLocator(page, 'K 線圖').click();
  await slot().waitFor();
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 });
  // 拖離到一半用鍵盤按 ×：落點一起收掉
  await hold('[data-panel="book"]');
  await page.locator('.dock-snap-close').focus();
  await page.keyboard.press('Enter');
  assert.deepEqual([await mark().isVisible(), await page.locator('.kl-docked').count()], [false, 0]);
  await page.mouse.up();
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  await setEditing(false);
});

test('拖 K 線與今日走勢中間那一條改寬度：不用解鎖、兩邊至少留多寬、照比例跟著視窗、重新整理與拖離再接都記得；點兩下回到自動', async () => {
  await snapTo();
  await drawn();
  await setEditing(false);
  const width = async () => (await boxOf('.kl-today')).width;
  const total = (await kline().locator('.kl-today').evaluate((e) => e.parentElement!.clientWidth));
  const auto = await width();
  /** 從中間那一條拖 dx；放開前也看得到新的寬度。 */
  const pull = async (dx: number) => {
    const e = await boxOf('.dock-snap-edge');
    const from = { x: e.x + 3, y: e.y + e.height / 2 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx, from.y, { steps: 8 });
    await afterLayout(page);
    const during = await width();
    await page.mouse.up();
    await afterLayout(page);
    near(await width(), during, 1, '放開後就是放開前看到的寬度');
  };
  const share = () => page.evaluate((k) => {
    const { dock } = JSON.parse(localStorage.getItem(k)!) as { dock: { panels: Record<string, { contentComponent: string; params?: { snapShare?: number } }> } };
    return Object.values(dock.panels).find((p) => p.contentComponent === 'kline')!.params!.snapShare;
  }, STORE);
  assert.equal(await share(), undefined, '沒調過不記');
  /** 時間軸上寫出來的整點；兩兩之間要有空。 */
  const hours = async () => {
    const seen = await page.locator('.kl-today .ic-axis:not(.off)').evaluateAll((es) => es.map((e) => { const r = e.getBoundingClientRect(); return { text: e.textContent!, left: r.left, right: r.right }; }).filter((e) => /^\d\d:00$/.test(e.text)));
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i]!.left - seen[i - 1]!.right >= 3, `${seen[i - 1]!.text}、${seen[i]!.text} 不疊在一起（${seen[i]!.left - seen[i - 1]!.right}）`);
    return seen.map((e) => e.text.slice(0, 2)).join();
  };
  assert.equal(await hours(), '09,10,11,12,13');
  await pull(-200);
  near(await width(), auto + 200, 1, '往左拖變寬');
  const [pane, today, axis] = await Promise.all([boxOf('.kl-docked .kl-chart tr td:nth-child(2)'), boxOf('.kl-today'), boxOf('.kl-docked .kl-chart tr td:nth-child(3)')]);
  near(today.x, pane.x + pane.width, 1, '還是緊接在 K 線那一格右邊');
  near(axis.x, today.x + today.width, 1, '價格軸還在最右邊');
  await sameHeight('調過寬度');
  const right = await kline().locator('.kl-chart').evaluate((e) => Number((e as HTMLElement).dataset.rightEdge) - Number((e as HTMLElement).dataset.slots));
  near(right, -0.5, 0.6, 'K 線還停在最新一根');
  await page.waitForTimeout(300);
  near((await share())!, (auto + 200) / total, 0.002, '記的是比例');
  await reload();
  near(await width(), auto + 200, 1, '重新整理還在');
  // 視窗變窄照比例；變回來也一樣
  await page.setViewportSize({ width: 1236, height: 864 });
  await afterLayout(page);
  near(await width(), (auto + 200) * (total - 300) / total, 2, '照比例變窄');
  await page.setViewportSize(VIEW.viewport);
  await afterLayout(page);
  near(await width(), auto + 200, 1, '變回來');
  // 兩邊的底線
  await pull(-900);
  near(await width(), total - 260, 1, 'K 線（含價格軸）至少留 260');
  await pull(1000);
  near(await width(), 160, 1, '今日走勢至少 160');
  await sameHeight('最窄');
  assert.equal(await hours(), '09,11,13', '寫不下就隔一個寫');
  // 拖過頭停在底線的，視窗變大時和重新整理後一樣寬
  await page.setViewportSize({ width: 1936, height: 864 });
  await afterLayout(page);
  near(await width(), 160 * (total + 400) / total, 2, '照停下來的比例變寬');
  await reload();
  near(await width(), 160 * (total + 400) / total, 2, '重新整理一樣');
  await page.setViewportSize(VIEW.viewport);
  await afterLayout(page);
  // 拖離再接回來還是調過的寬度
  await pull(-300);
  near(await width(), 460, 1, '再拉寬');
  await setEditing(true);
  const list = await boxOf('[data-panel="book"]');
  await drag((await grip().boundingBox())!, { x: list.x + list.width / 2, y: list.y + list.height / 2 });
  assert.equal(await page.locator('.dock-snap-edge').count(), 0, '沒接著就沒有那一條');
  await snapTo();
  await drawn();
  await setEditing(false);
  near(await width(), 460, 1, '接回來照舊');
  // 自選股換橫式是另一套排法：各記各的寬度，換回來、換過去都還在，重新整理也是
  const wl = page.locator('[data-panel="watchlist"]');
  const arrange = async (to: 'v' | 'h') => {
    await deskPref(page, wl, { arrange: to });
    await page.locator(`[data-panel="watchlist"]${to === 'h' ? '.wl-h' : ':not(.wl-h)'}`).waitFor();
    await page.waitForTimeout(300);
    await afterLayout(page);
  };
  await arrange('h');
  if (!(await slot().isVisible())) { await snapTo(); await setEditing(false); }
  await drawn();
  await pull(60);
  const wide = await width();
  assert.ok(Math.abs(wide - 460) > 30, `兩套寬度不同（${wide}）`);
  await page.waitForTimeout(300);
  await arrange('v');
  near(await width(), 460, 1, '換回直式照舊');
  await reload();
  await arrange('h');
  near(await width(), wide, 1, '橫式的也還在');
  await arrange('v');
  near(await width(), 460, 1, '再換回來');
  // 拖到一半用鍵盤打開設定（看盤區藏起來），放開時不弄丟
  const s = await boxOf('.dock-snap-edge');
  await page.locator('[aria-label="設定"]').first().focus();
  await page.mouse.move(s.x + 3, s.y + 200);
  await page.mouse.down();
  await page.mouse.move(s.x - 37, s.y + 200, { steps: 4 });
  await afterLayout(page);
  await page.keyboard.press('Enter');
  await page.locator('.dock-snap-edge').waitFor({ state: 'hidden' });
  await page.mouse.move(s.x - 137, s.y + 200, { steps: 4 });
  await page.waitForTimeout(300);
  near((await share())!, 500 / total, 0.002, '記的是藏起來之前的寬度');
  await page.evaluate(() => { location.hash = '#/'; });
  await slot().waitFor();
  await page.mouse.move(s.x - 157, s.y + 200, { steps: 4 });
  await page.mouse.up();
  await afterLayout(page);
  near(await width(), 500, 1, '回來時還按著：那一次已經結束');
  await reload();
  near(await width(), 500, 1, '重新整理還在');
  // 點一下、再沿著那一條往下滑：不是點兩下
  const line = await boxOf('.dock-snap-edge');
  await page.mouse.click(line.x + 3, line.y + 200);
  await page.mouse.down();
  await page.mouse.move(line.x + 3, line.y + 300, { steps: 4 });
  await page.mouse.up();
  await afterLayout(page);
  near(await width(), 500, 1, '往下滑不回到自動');
  await page.waitForTimeout(500);
  // 點兩下回到自動
  const e = await boxOf('.dock-snap-edge');
  await page.mouse.dblclick(e.x + 3, e.y + 200);
  await afterLayout(page);
  near(await width(), auto, 1, '回到自動');
  await page.waitForTimeout(300);
  assert.equal(await share(), undefined);
  // 存檔裡是奇怪的數字：當成沒調過
  await page.evaluate((k) => {
    const saved = JSON.parse(localStorage.getItem(k)!) as { dock: { panels: Record<string, { contentComponent: string; params: Record<string, unknown> }> } };
    for (const p of Object.values(saved.dock.panels)) if (p.contentComponent === 'kline') p.params.snapShare = 5;
    localStorage.setItem(k, JSON.stringify(saved));
  }, STORE);
  await reload();
  near(await width(), auto, 1, '讀不懂的比例不用');
  // 拖到一半用鍵盤換到同一組的別頁：記住換頁之前的寬度
  await addDesktopPanel(page, 'alerts');
  await setEditing(true);
  const k = await boxOf('[data-panel="kline"]');
  await drag((await tabLocator(page, '全部提醒').boundingBox())!, { x: k.x + k.width / 2, y: k.y + k.height / 2 });
  await tabLocator(page, 'K 線圖').click();
  await slot().waitFor();
  await setEditing(false);
  await afterLayout(page);
  const [start, tab] = [await width(), await boxOf('.dock-snap-edge')];
  await tabLocator(page, '全部提醒').focus();
  await page.mouse.move(tab.x + 3, tab.y + 200);
  await page.mouse.down();
  await page.mouse.move(tab.x - 47, tab.y + 200, { steps: 4 });
  await afterLayout(page);
  await page.keyboard.press('Enter');
  await page.locator('[data-panel="kline"]').waitFor({ state: 'hidden' });
  await page.mouse.up();
  await page.waitForTimeout(300);
  near((await share())! * (await page.locator('[data-panel="alerts"]').evaluate((e) => e.clientWidth)), start + 50, 3, '換頁前的寬度記住了');
  await tabLocator(page, 'K 線圖').click();
  await slot().waitFor();
  await reload();
  near(await width(), start + 50, 1, '重新整理還在');
  await setEditing(true);
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  await setEditing(false);
});

test('兩張 K 線只接第一張；關掉接著的 K 線，今日走勢回到左下那組；自選股換橫式各記各的', async () => {
  await addDesktopPanel(page, 'kline');
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="kline"] .kl-chart').length === 2);
  await page.waitForTimeout(800);
  await snapTo(0, 100);
  assert.deepEqual([await slot(0).isVisible(), await slot(1).isVisible()], [true, false], '接在第一張');
  await drawn();
  await setEditing(false);
  await sameHeight('兩張 K 線');
  // 已經接著時，再加一個今日走勢拖過去也不收（照 dockview 的落點）
  await addDesktopPanel(page, 'intraday');
  await setEditing(true);
  await tabLocator(page, '今日走勢').waitFor();
  assert.equal(await lights('今日走勢', 1), false, '第二張不收');
  assert.equal((await snapTo(0, 100)).shown, false);
  assert.deepEqual(await stored(), { snapped: 1, loose: 1 });
  await setEditing(false);
  await closeTab(page, '今日走勢');
  // 游標在第二張：第一張同步的十字線也接著畫過今天那一塊
  const other = (await kline(1).locator('.kl-chart').boundingBox())!;
  const line = page.locator('.kl-docked .kl-today-cross');
  const outside = () => page.mouse.move(other.x + other.width / 3, 5);
  // 先進出一次：剛才拖標籤時圖上留著的十字線收掉，後面看到的才是這次畫的
  await page.mouse.move(other.x + other.width * 0.2, other.y + 150);
  await outside();
  await line.waitFor({ state: 'hidden' });
  const pane = await boxOf('.kl-docked .kl-chart tr td:nth-child(2)');
  const lineY: number[] = [];
  for (const part of [0.2, 0.3, 0.4, 0.5]) {
    await page.mouse.move(other.x + other.width * part, other.y + 150);
    await line.waitFor();
    await afterLayout(page);
    lineY.push((await line.boundingBox())!.y);
  }
  assert.ok(lineY.every((y) => y > pane.y && y < pane.y + pane.height), `在 K 線那一格的高度裡（${lineY}）`);
  assert.ok(new Set(lineY).size > 1, `橫線在那一根的收盤，換一根就跟著動（${lineY}）`);
  await outside();
  await line.waitFor({ state: 'hidden' });
  // 接著的那張固定看別檔：今日走勢看 K 線那一檔，不跟自選股換
  await kline().locator('.kl-name').click();
  const input = kline().locator('.kl-pick:not([hidden]) .kl-pick-input');
  await input.fill('A002');
  await input.press('Enter');
  const shows = (id: string) => page.waitForFunction((x) => document.querySelector('.kl-docked .kl-chart')?.getAttribute('data-instrument') === x, id);
  await shows('SIM:A002');
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A003"]').click();
  await page.waitForTimeout(500);
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').click();
  await shows('SIM:A002');
  await page.waitForTimeout(500);
  await drawn();
  await sameHeight('固定看 A002');
  // 第二張變成第一張跟著自選股的：已經接著一張了，也不收第二個
  await addDesktopPanel(page, 'intraday');
  await setEditing(true);
  assert.equal(await lights('今日走勢', 1), false, '一個版面只接一張');
  await setEditing(false);
  await closeTab(page, '今日走勢');
  // 存檔裡兩張都記著接著（不該有的樣子）：只接第一張，另一張的記號拿掉
  await page.evaluate((k) => {
    const saved = JSON.parse(localStorage.getItem(k)!) as { dock: { panels: Record<string, { contentComponent: string; params: Record<string, unknown> }> } };
    for (const p of Object.values(saved.dock.panels)) if (p.contentComponent === 'kline') p.params.snap = 'intraday';
    localStorage.setItem(k, JSON.stringify(saved));
  }, STORE);
  assert.equal((await stored()).snapped, 2);
  await reload();
  await afterLayout(page);
  assert.equal(await page.locator('.kl-docked').count(), 1);
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 });
  // 關掉第一張 K 線
  await setEditing(true);
  await page.locator('.dv-tab', { hasText: 'K 線圖' }).first().locator('.dv-default-tab-action').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="kline"] .kl-chart').length === 1);
  await afterLayout(page);
  assert.deepEqual(await stack(), ['今日走勢', '五檔', '分價', '到價提醒'], '不跟著不見');
  assert.deepEqual(await stored(), { snapped: 0, loose: 1 });
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  // 橫式那一套沒接過；換回直式還接著
  await snapTo();
  await setEditing(false);
  const wl = page.locator('[data-panel="watchlist"]').first();
  await deskPref(page, wl, { arrange: 'h' });
  await page.waitForFunction(() => document.querySelectorAll('.kl-docked').length === 0 && document.querySelector('[data-panel="intraday"]'));
  await deskPref(page, wl, { arrange: 'v' });
  await page.waitForFunction(() => document.querySelectorAll('.kl-docked').length === 1);
  await drawn();
  await sameHeight('換回直式');
});

test('只在勾的週期接著：預設日與還原日，換到別的週期回到左下原本的位置，換回來再接上；重新整理一樣', async () => {
  await setEditing(true);
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  await setEditing(false);
  await mode('1d+adj');
  await snapTo();
  await setEditing(false);
  await drawn();
  assert.deepEqual(await dockModes({}), ['1d', '1d+adj'], '預設');
  const wide = (await boxOf('.kl-today')).width;
  for (let i = 0; i < 2; i++) {
    await mode('5m');
    assert.equal(await docked(), false);
    assert.deepEqual(await stack(), ['今日走勢', '五檔', '分價', '到價提醒'], '回到原本那一頁的位置');
    assert.ok(await page.locator('[data-panel="intraday"]').isVisible(), '原本就看著它，換回來看它');
    await drawn();
    assert.equal(await page.locator('[data-panel="intraday"] .ic-axis-box-up:not(.off)').count(), 1, '自己的價格軸');
    near((await boxOf('[data-panel="kline"] .kl-chart tr td:nth-child(3)')).x + (await boxOf('[data-panel="kline"] .kl-chart tr td:nth-child(3)')).width, 1536, 1, 'K 線補滿');
    const right = await kline().locator('.kl-chart').evaluate((e) => Number((e as HTMLElement).dataset.rightEdge) - Number((e as HTMLElement).dataset.slots));
    near(right, -0.5, 0.6, 'K 線停在最新一根');
    await mode('1d');
    assert.equal(await docked(), true);
    assert.deepEqual(await stack(), ['五檔', '分價', '到價提醒']);
    near((await boxOf('.kl-today')).width, wide, 1, '一樣寬');
    await drawn();
    await sameHeight('換回日');
  }
  // 快捷鍵連著換：焦點留在 K 線
  await kline().locator('.kl-chart').focus();
  for (const [key, m, on] of [['5', '5m', false], ['d', '1d', true], ['w', '1w', false], ['d', '1d', true], ['a', '1d+adj', true]] as const) {
    await page.keyboard.press(key);
    await page.waitForFunction((x) => document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('data-shown-mode') === x, m);
    await afterLayout(page);
    assert.equal(await docked(), on, m);
  }
  // 接著時自己點了別頁：換週期時不搶著看
  await showTab(page, '分價');
  await mode('5m');
  assert.deepEqual(await stack(), ['今日走勢', '五檔', '分價', '到價提醒']);
  assert.ok(await page.locator('[data-panel="price-volume"]').isVisible(), '還在看分價');
  assert.deepEqual(await stored(), { snapped: 1, loose: 1 });
  await reload(false);
  assert.equal(await docked(), false);
  assert.deepEqual(await stored(), { snapped: 1, loose: 1 }, '重新整理沒有多一塊');
  await mode('1d+adj');
  assert.equal(await docked(), true);
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 });
  await reload();
  assert.deepEqual([await docked(), await stored()], [true, { snapped: 1, loose: 0 }]);
});

test('勾選馬上生效；在沒勾的週期拖上來會自動勾；更新之前就接著、停在沒勾的週期：放回左下那組', async () => {
  await mode('5m');
  assert.deepEqual(await dockModes({ '5m': true }), ['5m', '1d', '1d+adj']);
  assert.equal(await docked(), true, '勾了就接上');
  assert.deepEqual(await dockModes({ '5m': false, '1d': false, '1d+adj': false }), []);
  assert.equal(await docked(), false, '拿掉就回去');
  await reload(false);
  assert.deepEqual(await dockModes({ '1d': true, '1d+adj': true }), ['1d', '1d+adj'], '全部不勾也記得');
  assert.equal(await docked(), false);
  assert.equal((await snapTo()).shown, true);
  await setEditing(false);
  assert.equal(await docked(), true, '拖上來就接著');
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 });
  assert.deepEqual(await dockModes({}), ['5m', '1d', '1d+adj'], '這個週期勾起來了');
  await dockModes({ '5m': false });
  await mode('1d+adj');
  // 之前的版本存的：只有 snap、沒有原本的位置，週期停在 5 分
  await page.waitForTimeout(300);
  await page.evaluate((k) => {
    const saved = JSON.parse(localStorage.getItem(k)!) as { dock: { panels: Record<string, { contentComponent: string; params: Record<string, unknown> }> } };
    for (const p of Object.values(saved.dock.panels)) if (p.contentComponent === 'kline') delete p.params.snapHome;
    localStorage.setItem(k, JSON.stringify(saved));
    const kl = JSON.parse(localStorage.getItem('istock.kline.panels')!) as Record<string, { chosen: string }>;
    for (const p of Object.values(kl)) p.chosen = '5m';
    localStorage.setItem('istock.kline.panels', JSON.stringify(kl));
  }, STORE);
  await reload();
  await afterLayout(page);
  assert.equal(await docked(), false);
  assert.deepEqual(await stack(), ['今日走勢', '五檔', '分價', '到價提醒']);
  assert.ok(await page.locator('[data-panel="intraday"]').isVisible());
  assert.deepEqual(await stored(), { snapped: 1, loose: 1 });
  await mode('1d+adj');
  assert.deepEqual([await docked(), await stored()], [true, { snapped: 1, loose: 0 }]);
});

test('原本自己一塊：來回換週期，每一塊的大小都不變；放回去的那一塊關掉就不再接，關掉 K 線也不會多一塊', async () => {
  await setEditing(true);
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  await mode('1d+adj');
  await snapTo();
  // 拖離到五檔那一塊的下緣：自己一塊
  await showTab(page, '五檔');
  const book = await boxOf('[data-panel="book"]');
  assert.ok((await drag((await grip().boundingBox())!, { x: book.x + book.width / 2, y: book.y + book.height - 8 })).shown);
  await setEditing(false);
  await mode('5m');
  const sizes = async () => page.evaluate(() => [...document.querySelectorAll('.dv-groupview')].map((g) => { const r = g.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(); }).sort());
  const ownHeight = async () => (await boxOf('[data-panel="intraday"]')).height;
  const height = await ownHeight();
  assert.equal((await sizes()).length, 4);
  await mode('1d+adj');
  assert.equal(await docked(), false, '還沒接過');
  await snapTo();
  await setEditing(false);
  assert.equal((await sizes()).length, 3);
  const gone = await sizes();
  await mode('5m');
  // 接上時在編輯版面：上面多一行，最後一塊矮一點
  near(await ownHeight(), height, 40, '和接上之前差不多高');
  const before = await sizes();
  assert.equal(before.length, 4);
  for (let i = 0; i < 3; i++) {
    await mode('1d+adj');
    assert.equal(await docked(), true);
    assert.deepEqual(await sizes(), gone, `第 ${i + 1} 次接上`);
    await mode('5m');
    assert.deepEqual(await sizes(), before, `第 ${i + 1} 次放回去`);
  }
  await mode('1d+adj');
  await mode('5m');
  // 關掉放回去的那一塊：換回日也不接
  await closeTab(page, '今日走勢');
  assert.deepEqual(await stored(), { snapped: 0, loose: 0 });
  await mode('1d+adj');
  assert.equal(await docked(), false);
  // 放回去的時候關掉 K 線：今日走勢還是一塊
  await setEditing(true);
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  await snapTo();
  await mode('5m');
  await page.locator('.dv-tab', { hasText: 'K 線圖' }).first().locator('.dv-default-tab-action').click();
  await page.locator('[data-panel="kline"]').waitFor({ state: 'detached' });
  await afterLayout(page);
  assert.deepEqual(await stored(), { snapped: 0, loose: 1 });
});

interface Leaf { type: 'leaf'; size: number; data: { id: string; views: string[]; activeView: string } }
interface Branch { type: 'branch'; size: number; data: (Leaf | Branch)[] }
interface Dock { grid: { root: Branch }; panels: Record<string, { contentComponent: string; params: Record<string, unknown> }> }
/** 改存檔裡的版面再重新整理。 */
async function rearrange(change: (dock: Dock, id: (type: string) => string) => void, seen = true): Promise<void> {
  await page.waitForTimeout(300);
  const saved = JSON.parse((await page.evaluate((k) => localStorage.getItem(k), STORE))!) as { dock: Dock };
  change(saved.dock, (type) => Object.entries(saved.dock.panels).find(([, x]) => x.contentComponent === type)![0]);
  await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [STORE, JSON.stringify(saved)]);
  await reload(seen);
  await afterLayout(page);
}
/** 回到預設版面，停在還原日。 */
async function fresh(): Promise<void> {
  await setEditing(true);
  await page.getByRole('button', { name: '預設版面' }).click();
  await afterLayout(page);
  await setEditing(false);
  await mode('1d+adj');
}
const groupsAt = () => page.evaluate(() => [...document.querySelectorAll('.dv-groupview')].map((g) => { const r = g.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(); }).sort());
/** 左右排的那一層：關過面板再回到預設時，外面會多包一層。 */
const columns = (dock: Dock): Branch['data'] => {
  let { root } = dock.grid;
  for (let only = root.data[0]; root.data.length === 1 && only?.type === 'branch'; only = root.data[0]) root = only;
  return root.data;
};
/** 左欄（自選股上、分頁下）的兩塊。 */
const leftColumn = (dock: Dock) => columns(dock)[0] as { data: Leaf[] };
const tabsLeaf = (dock: Dock, id: string) => leftColumn(dock).data.find((l) => l.data.views.includes(id))!;

test('原本是第三頁、原本自己佔最左邊一整欄（隔壁又分成兩塊）：都回到原本的位置，別塊大小不變', async () => {
  await fresh();
  await rearrange((dock, id) => { tabsLeaf(dock, id('intraday')).data.views = [id('book'), id('price-volume'), id('intraday'), id('stock-alerts')]; });
  assert.deepEqual(await stack(), ['五檔', '分價', '今日走勢', '到價提醒']);
  await snapTo();
  await setEditing(false);
  assert.equal(await docked(), true);
  await mode('5m');
  assert.deepEqual(await stack(), ['五檔', '分價', '今日走勢', '到價提醒']);

  await fresh();
  await rearrange((dock, id) => {
    const own = id('intraday');
    const tabs = tabsLeaf(dock, own).data;
    tabs.views = tabs.views.filter((v) => v !== own);
    tabs.activeView = tabs.views[0]!;
    columns(dock).at(-1)!.size -= 280;
    columns(dock).unshift({ type: 'leaf', size: 280, data: { id: '99', views: [own], activeView: own } });
  });
  const own = await boxOf('[data-panel="intraday"]');
  near(own.x, 0, 1, '最左邊');
  near(own.width, 280, 2, '一整欄');
  await snapTo();
  await setEditing(false);
  const gone = await groupsAt();
  assert.equal(gone.length, 3);
  await mode('5m');
  const back = await groupsAt();
  assert.equal(back.length, 4);
  const again = await boxOf('[data-panel="intraday"]');
  assert.deepEqual([again.x, Math.round(again.width)], [own.x, Math.round(own.width)], '回到最左邊、一樣寬');
  for (let i = 0; i < 2; i++) {
    await mode('1d+adj');
    assert.deepEqual(await groupsAt(), gone);
    await mode('5m');
    assert.deepEqual(await groupsAt(), back);
  }
});

test('原本自己佔最右邊一整欄，隔壁是四張 K 線、寬度調過：來回換週期，每一塊都一樣大', async () => {
  await fresh();
  await rearrange((dock, id) => {
    const [own, first] = [id('intraday'), id('kline')];
    const tabs = tabsLeaf(dock, own).data;
    tabs.views = tabs.views.filter((v) => v !== own);
    tabs.activeView = tabs.views[0]!;
    const cols = columns(dock);
    const main = cols.pop() as Leaf;
    const height = (cols[0]!.data as Leaf[]).reduce((sum, l) => sum + l.size, 0);
    const chart = (n: number, size: number): Leaf => {
      const key = n ? `kline-x${n}` : first;
      if (n) dock.panels[key] = { ...dock.panels[first]!, id: key } as Dock['panels'][string];
      return { type: 'leaf', size, data: { id: `9${n}`, views: [key], activeView: key } };
    };
    const row = (n: number): Branch => ({ type: 'branch', size: height / 2, data: [chart(n, 600), chart(n + 1, main.size - 880)] });
    cols.push({ type: 'branch', size: main.size - 280, data: [row(0), row(2)] }, { type: 'leaf', size: 280, data: { id: '99', views: [own], activeView: own } });
  });
  assert.equal(await page.locator('[data-panel="kline"]').count(), 4);
  near((await boxOf('[data-panel="intraday"]')).width, 280, 2, '最右邊一欄');
  await snapTo(0, 100);
  await setEditing(false);
  assert.equal(await docked(), true);
  const gone = await groupsAt();
  await mode('5m');
  near((await boxOf('[data-panel="intraday"]')).width, 280, 2, '一樣寬');
  near((await kline(0).boundingBox())!.width, 600, 3, '第一張 K 線一樣寬');
  const back = await groupsAt();
  for (let i = 0; i < 3; i++) {
    await mode('1d+adj');
    assert.deepEqual(await groupsAt(), gone, `第 ${i + 1} 次接上`);
    await mode('5m');
    assert.deepEqual(await groupsAt(), back, `第 ${i + 1} 次放回去`);
  }
});

test('不知道原本的位置：K 線也疊在那一組時不蓋住 K 線，沒有那一組時放最右邊、別塊大小不變；記的代號不是今日走勢就不理', async () => {
  // 只有自選股和 K 線，更新之前就接著，停在 5 分
  const bare = (dock: Dock, id: (type: string) => string) => {
    const kl = dock.panels[id('kline')]!;
    kl.params = { link: kl.params.link, snap: 'intraday' };
    return id('watchlist');
  };
  await fresh();
  await mode('5m');
  await rearrange((dock, id) => {
    const keep = [bare(dock, id), id('kline')];
    const side = leftColumn(dock);
    side.data = side.data.filter((l) => l.data.views.includes(keep[0]!));
    for (const key of Object.keys(dock.panels)) if (!keep.includes(key)) delete dock.panels[key];
  });
  assert.deepEqual(await stored(), { snapped: 1, loose: 1 });
  const [list, own] = [await boxOf('[data-panel="watchlist"]'), await boxOf('[data-panel="intraday"]')];
  near(list.width, 256, 2, '左欄一樣寬');
  near(own.x + own.width, 1536, 2, '最右邊');
  assert.ok(own.width < 400, `不佔掉一半（${own.width}）`);

  // K 線和五檔那幾頁疊在一起
  await fresh();
  await mode('5m');
  await rearrange((dock, id) => {
    bare(dock, id);
    const [own2, kl] = [id('intraday'), id('kline')];
    const tabs = tabsLeaf(dock, own2).data;
    const main = (columns(dock).at(-1) as Leaf).data;
    main.views = [kl, ...tabs.views.filter((v) => v !== own2)];
    main.activeView = kl;
    leftColumn(dock).data = leftColumn(dock).data.filter((l) => l.data !== tabs);
    delete dock.panels[own2];
  }, false);
  assert.deepEqual(await stored(), { snapped: 1, loose: 1 });
  assert.equal(await kline().locator('.kl-chart').isVisible(), true, 'K 線還看得到');

  // 放回去的那一塊的代號寫成自選股：不能把自選股拿掉
  await fresh();
  await rearrange((dock, id) => { dock.panels[id('kline')]!.params.snap = 'intraday'; dock.panels[id('kline')]!.params.snapAway = id('watchlist'); });
  assert.equal(await page.locator('[data-panel="watchlist"]').count(), 1);
  assert.equal(await docked(), true);
});

test('原本的那一組關掉了：放進現有的那一組分頁，不會認成重新整理後拿到同一個編號的別組', async () => {
  await fresh();
  await snapTo();
  await setEditing(false);
  for (const title of ['五檔', '分價', '到價提醒']) await closeTab(page, title);
  await page.waitForTimeout(300);
  const home = () => page.evaluate((k) => {
    const { dock } = JSON.parse(localStorage.getItem(k)!) as { dock: { panels: Record<string, { contentComponent: string; params: { snapHome?: object } }> } };
    return Object.keys(Object.values(dock.panels).find((p) => p.contentComponent === 'kline')!.params.snapHome ?? {});
  }, STORE);
  assert.deepEqual(await home(), ['id'], '只留代號');
  await reload();
  await addDesktopPanel(page, 'kline');
  await addDesktopPanel(page, 'book');
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="kline"] .kl-chart').length === 2);
  await mode('5m');
  assert.deepEqual((await stack()).sort(), ['五檔', '今日走勢'].sort(), '和五檔同一組');
  assert.ok(await page.locator('[data-panel="intraday"]').isVisible());
  assert.deepEqual(await stored(), { snapped: 1, loose: 1 });
});

test('拖著今日走勢的標籤時換週期：放開後才接上；畫面在新的 K 線畫好的同一格換', async () => {
  await fresh();
  await snapTo();
  await mode('5m');
  await setEditing(true);
  const tab = (await tabLocator(page, '今日走勢').boundingBox())!;
  for (const escape of [false, true]) {
    await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
    await page.mouse.down();
    await page.mouse.move(tab.x + tab.width / 2 + 20, tab.y + tab.height / 2 + 20, { steps: 5 });
    if (escape) await page.keyboard.press('Escape');
    // 另一根手指點了一下：不算放開
    await page.evaluate(() => { document.body.dispatchEvent(new PointerEvent('pointerup', { pointerId: 77, pointerType: 'touch', bubbles: true })); });
    await kline().locator('.kl-chart').focus();
    await page.keyboard.press('d');
    await page.waitForFunction(() => document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('data-shown-mode') === '1d');
    await afterLayout(page);
    assert.equal(await docked(), false, '還拖著');
    // 放在自己的標籤上：版面不變
    await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2, { steps: 5 });
    await page.mouse.up();
    await afterLayout(page);
    await page.waitForTimeout(100);
    assert.equal(await docked(), true, '放開就接上');
    assert.equal(await mark().isVisible(), false);
    assert.deepEqual(await stored(), { snapped: 1, loose: 0 });
    await mode('5m');
  }
  await setEditing(false);
  // 每一格都看：圖上是日就接著、是 5 分就沒接著
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { seen: string[] }).seen = seen;
    const step = () => {
      const shown = document.querySelector('[data-panel="kline"] .kl-chart')!.getAttribute('data-shown-mode');
      seen.push(`${shown} ${document.querySelector('.kl-docked') ? '接著' : '沒接'}`);
      requestAnimationFrame(step);
    };
    step();
  });
  for (const m of ['1d', '5m', '1d', '5m']) await mode(m);
  assert.deepEqual(await page.evaluate(() => [...new Set((window as unknown as { seen: string[] }).seen)].sort()), ['1d 接著', '5m 沒接']);
});

test('接著的那張改成固定看一檔、停在沒勾的週期：把今日走勢拖到另一張，換成只接那一張', async () => {
  await fresh();
  await snapTo();
  await setEditing(false);
  await addDesktopPanel(page, 'kline');
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="kline"] .kl-chart').length === 2);
  await mode('5m');
  await kline().locator('.kl-name').click();
  const input = kline().locator('.kl-pick:not([hidden]) .kl-pick-input');
  await input.fill('A002');
  await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('data-instrument') === 'SIM:A002');
  await page.waitForTimeout(500);
  assert.equal((await snapTo(1, 100)).shown, true);
  await setEditing(false);
  assert.deepEqual([await slot(0).isVisible(), await slot(1).isVisible()], [false, true]);
  assert.deepEqual(await stored(), { snapped: 1, loose: 0 });
  await mode('1d+adj');
  assert.deepEqual([await slot(0).isVisible(), await slot(1).isVisible()], [false, true], '第一張不再接');
});

test('畫面上沒有錯誤', () => { assert.deepEqual(errors, []); });
