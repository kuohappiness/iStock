// 網頁 App 的端對端測試：電腦版第 3 段「自選股電腦版」（docs/tasks/desktop-layout.md 的 DL-3-1、DL-3-3、DL-3-4，與第 3 段的技術債）。
// DL-3-2（手機的自選股頁不變）由手機的截圖測試（phone-watchlist.e2e.ts）照樣通過來看。
// 1536×864（草稿 P07 的大小）、固定種子的模擬行情。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { addToWatchlist, afterLayout, deskDone, deskEdit, deskPref, launchBrowser, pairedPage, startServer, symbols, tabLocator } from './harness.ts';
import type { E2EServer } from './harness.ts';

const VIEW = { viewport: { width: 1536, height: 864 }, colorScheme: 'dark' as const };
const STORE = 'istock.layout.desktop'; // leak-ok: 版面的儲存名稱，不是金鑰
const PREFS = 'istock.watchlist.desktop'; // leak-ok: 自選股設定的儲存名稱，不是金鑰

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({ startAt: '10:20' });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, VIEW));
  await addToWatchlist(page, symbols(8));
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const wl = (p: Page = page) => p.locator('[data-panel="watchlist"]').first();
const box = async (p: Page, type: string) => (await p.locator(`[data-panel="${type}"]`).first().boundingBox())!;
const near = (a: number, b: number, d = 4) => Math.abs(a - b) <= d;
type Box = { x: number; y: number; width: number; height: number };
/** 看得到的格子（display 不是 none）寫的字。 */
const visibleTexts = (cells: Locator) => cells.evaluateAll((els) => els.filter((e) => getComputedStyle(e).display !== 'none').map((e) => (e.textContent ?? '').trim()));
/** 畫面上的順序（自選股每一列的代號）。 */
const shownOrder = (p: Page = page) => wl(p).locator('tbody tr').evaluateAll((trs) => trs.map((tr) => tr.getAttribute('data-instrument')!));
const selectedId = (p: Page = page) => wl(p).locator('tbody tr.selected').getAttribute('data-instrument');
/** 伺服器上那個群組存的順序。 */
const serverGroup = (p: Page, name: string) => p.evaluate(async (n) => {
  const res = await fetch('/api/watchlist', { cache: 'no-store' });
  const list = await res.json() as { groups: { name: string; items: string[] }[] };
  return list.groups.find((g) => g.name === n)?.items;
}, name);
/** 等到 read() 的結果合 ok。 */
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** 用滑鼠把 from 那一列拖到 to 那一列的上面。 */
async function mouseDrag(from: string, to: string): Promise<void> {
  const src = (await wl().locator(`tr[data-instrument="${from}"]`).boundingBox())!;
  const dst = (await wl().locator(`tr[data-instrument="${to}"]`).boundingBox())!;
  await page.mouse.move(src.x + 40, src.y + src.height / 2);
  await page.mouse.down();
  await page.mouse.move(src.x + 40, src.y + src.height / 2 - 10, { steps: 3 });
  await page.mouse.move(dst.x + 40, dst.y + 3, { steps: 8 });
  await page.mouse.up();
}
/** 那一點上面真的是這個元素（沒被蓋住、沒被切掉）。 */
const onTop = (l: Locator) => l.evaluate((e) => {
  const r = e.getBoundingClientRect();
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return !!hit && (hit === e || e.contains(hit));
});
const waitArrange = async (h: boolean) => {
  if (h) await page.locator('[data-panel="watchlist"].wl-h').waitFor({ timeout: 10_000 });
  else await page.waitForFunction(() => !document.querySelector('[data-panel="watchlist"].wl-h'));
  await page.waitForTimeout(300);
};
const reload = async (p: Page) => {
  await p.reload();
  await p.locator('[data-panel="kline"] .kl-chart').waitFor({ timeout: 15_000 });
  await wl(p).locator('tbody tr').first().waitFor();
  await p.waitForTimeout(300);
};

test('DL-3-1 1536×864 的自選股和 P07 一樣：K 棒、股名（不帶代號）、成交、幅度；一列 28 px；群組一行有檔數、＋、⋯；平常沒有加入的輸入框', async () => {
  await wl().locator('tbody tr').nth(7).waitFor();
  assert.deepEqual(await visibleTexts(wl().locator('thead th')), ['股名', '成交', '幅度'], '表頭只有三欄');
  const row = wl().locator('tbody tr').first();
  const id = await row.getAttribute('data-instrument');
  const cells = await visibleTexts(row.locator('td'));
  assert.equal(cells.length, 3, `一列三格（${cells.join('｜')}）`);
  assert.ok(!cells.join('').includes(id!.split(':')[1]!), `不寫代號（${cells.join('｜')}）`);
  assert.equal(await row.locator('td.wl-name svg.wl-candle').count(), 1, '股名那一格最左邊是今天的 K 棒');
  assert.ok(await row.locator('svg.wl-candle .wl-body').evaluate((r) => !r.hasAttribute('hidden') && Number(r.getAttribute('height')) > 0), 'K 棒有畫');
  const [name, last, pct] = await Promise.all(['td.wl-name', 'td.wl-c-last', 'td.wl-c-pct'].map(async (s) => (await row.locator(s).boundingBox())!)) as [Box, Box, Box];
  assert.ok(name.x < last.x && last.x < pct.x, '順序：股名、成交、幅度');
  assert.ok(near(last.x + last.width, pct.x, 1), '成交和幅度相鄰');
  assert.ok(near((await row.boundingBox())!.height, 28, 1), '一列 28 px');
  // 股名和成交之間不留大空白：整張表放進左欄（256），不用左右捲
  const panel = await box(page, 'watchlist');
  assert.ok(near(panel.width, 256, 2), `左欄 256（${panel.width}）`);
  assert.ok(await wl().locator('.wl-scroll').evaluate((s) => s.scrollWidth <= s.clientWidth + 1), '不用左右捲');
  // 群組一行：名稱後面不寫檔數（草稿 P10）；選中的只變色、不加底線；＋、⋯；平常沒有「編輯」、加入的輸入框
  const tab = wl().locator('.wl-tabs [aria-selected="true"]');
  assert.equal(await tab.evaluate((t) => getComputedStyle(t, '::after').content), 'none', '不寫檔數');
  assert.equal(await tab.evaluate((t) => getComputedStyle(t).boxShadow), 'none', '選中的不加底線');
  assert.equal(await tab.getAttribute('aria-label') ?? await tab.textContent(), '自選股', '分頁的名字只有群組名稱');
  assert.ok(await wl().locator('.wl-plus').isVisible() && await wl().locator('.wl-more').isVisible(), '新增個股、⋯');
  assert.equal(await wl().locator('.wl-add').isVisible(), false, '平常沒有新增個股那一排（按「新增個股」才跳出來）');
  assert.equal(await wl().locator('.wl-edit').isVisible(), false, '平常沒有「編輯」');
  assert.equal(await wl().locator('.wl-keys').isVisible(), false, '沒在排序時清單下面沒有那一行（不寫「↑ ↓ 換檔」，草稿 P10）');
});

test('第 3 段第 1 點：「⋯」打開走勢簡圖、漲跌、量；設定存在這台裝置上，重新整理後還在；關掉回到三欄', async () => {
  await deskPref(page, wl(), { column: 'spark' });
  await deskPref(page, wl(), { column: 'volume' });
  assert.deepEqual(await visibleTexts(wl().locator('thead th')), ['股名', '走勢', '成交', '幅度', '量']);
  // 走勢簡圖有畫（今天的分時或之後的報價接上的點）；欄多了股名照樣看得到，放不下就左右捲
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="watchlist"] svg.wl-spark')].some((s) => !s.hasAttribute('data-empty') && !!s.querySelector('polyline')?.getAttribute('points')), undefined, { timeout: 15_000 });
  assert.ok((await wl().locator('tbody tr td.wl-name').first().boundingBox())!.width >= 100, '股名至少 102 px');
  assert.deepEqual(JSON.parse((await page.evaluate((k) => localStorage.getItem(k), PREFS))!), { v: 1, arrange: 'v', spark: true, diff: false, volume: true, note: true });
  await reload(page);
  assert.deepEqual(await visibleTexts(wl().locator('thead th')), ['股名', '走勢', '成交', '幅度', '量'], '重新整理後還在');
  await deskPref(page, wl(), { column: 'spark' });
  await deskPref(page, wl(), { column: 'volume' });
  assert.deepEqual(await visibleTexts(wl().locator('thead th')), ['股名', '成交', '幅度']);
});

test('DL-3-4 ↑↓ 鍵依畫面上的順序換檔：排序中就是排過的順序；頭尾接起來', async () => {
  await wl().locator('.wl-sort[data-sort="pct"]').click();
  const order = await shownOrder();
  await wl().locator(`tr[data-instrument="${order[0]}"] td.wl-name`).click();
  assert.equal(await selectedId(), order[0]);
  for (const i of [1, 2, 3]) {
    await wl().locator('.wl-scroll').press('ArrowDown');
    // 排序中每 3 秒照最新價格重排：比對的是按下去那一刻畫面上的順序
    const now = await shownOrder();
    const sel = await selectedId();
    assert.ok(sel === order[i] || sel === now[now.indexOf(order[i - 1]!) + 1], `第 ${i} 下：${sel}（排過的順序 ${order.join(',')}）`);
  }
  await wl().locator(`tr[data-instrument="${(await shownOrder())[0]}"] td.wl-name`).click();
  await wl().locator('.wl-scroll').press('ArrowUp');
  const end = await shownOrder();
  assert.equal(await selectedId(), end.at(-1), '第一檔按 ↑ 到最後一檔');
  // K 線跟著換
  await page.waitForFunction((id) => (document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('aria-label') ?? '').includes(id.split(':')[1]!), end.at(-1)!, { timeout: 10_000 });
  // 「存成這個順序」：群組的順序換成畫面上的，排序回到預設
  await wl().locator('.wl-keys .wl-save-sort').click();
  await page.waitForFunction(() => !document.querySelector('[data-panel="watchlist"] .wl-sort.on'));
  await page.waitForFunction(() => (document.querySelector('[data-panel="watchlist"] .wl-keys .wl-sortbar') as HTMLElement).hidden);
});

test('排序中（不在編輯）用滑鼠拖一列：不搬，伺服器存的順序不變（第 1 輪查核 M4）', async () => {
  const stored = (await serverGroup(page, '自選股'))!;
  // 照成交價排（DL-3-4 把幅度排過的順序存起來了，換一欄才和存的不一樣）
  await wl().locator('.wl-sort[data-sort="last"]').click();
  await page.waitForTimeout(200);
  const order = await shownOrder();
  assert.notDeepEqual(order, stored, '排過的順序和存的不一樣（不然測不出來）');
  await mouseDrag(order[0]!, order[3]!);
  await page.waitForTimeout(800);
  assert.deepEqual(await serverGroup(page, '自選股'), stored, '伺服器的順序沒變');
  // 排序中進編輯：列照群組存的順序，拖一列只有那一列移動
  await deskEdit(page, wl());
  await page.waitForTimeout(200);
  assert.deepEqual(await shownOrder(), stored, '編輯時照存的順序');
  await wl().locator('.wl-edit').click();
  await page.waitForTimeout(200);
  // 排序沒有拿掉：回到排過的；點兩下回到原本的順序，給後面的測試用
  const sorted = wl().locator('.wl-sort[data-sort="last"]');
  for (let i = 0; i < 2 && await wl().locator('.wl-sort.on').count(); i++) await sorted.click();
  await page.waitForTimeout(200);
  assert.deepEqual(await shownOrder(), stored);
});

test('第 3 段第 4 點：有等待中的到價提醒，那一列的股名旁邊有小鈴鐺', async () => {
  const id = (await shownOrder())[1]!;
  const row = wl().locator(`tr[data-instrument="${id}"]`);
  assert.equal(await row.locator('.wl-bell').isVisible(), false);
  await row.locator('td.wl-name').click({ button: 'right' });
  await page.locator('.wl-menu .wl-menu-alert').click();
  const editor = page.locator('dialog.alert-editor');
  await editor.waitFor({ state: 'visible' });
  const price = Number((await row.locator('.wl-price').getAttribute('data-value'))!);
  await editor.locator('.ae-value').fill((Math.round(price * 1.5) / 100).toFixed(2));
  await editor.locator('.ae-submit').click();
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog.alert-editor') as HTMLDialogElement;
    return !d.open || ['完成', '還是要設'].includes(d.querySelector('.ae-submit')?.textContent ?? '');
  });
  if (await editor.evaluate((d) => (d as HTMLDialogElement).open)) await editor.locator('.ae-submit').click();
  await row.locator('.wl-bell').waitFor({ state: 'visible', timeout: 10_000 });
});

test('DL-3-3 改成橫式：自選股移到 K 線下面、K 線變寬；改回直式回到左欄；在編輯版面把橫式拖到別處，換成直式再換回橫式，回到拖過的位置', async () => {
  const kBefore = await box(page, 'kline');
  await deskPref(page, wl(), { arrange: 'h' });
  await page.locator('[data-panel="watchlist"].wl-h').waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  let [k, w] = [await box(page, 'kline'), await box(page, 'watchlist')];
  assert.ok(k.width >= kBefore.width + 200, `K 線變寬（${kBefore.width} → ${k.width}）`);
  assert.ok(near(k.x, 0, 2), 'K 線從最左邊開始');
  assert.ok(w.y >= k.y + k.height - 2, `自選股在 K 線下面（自選股 y ${w.y}，K 線到 ${k.y + k.height}）`);
  // 每檔一欄：第二檔在第一檔的右邊
  const [r0, r1] = [await wl().locator('tbody tr').nth(0).boundingBox(), await wl().locator('tbody tr').nth(1).boundingBox()];
  assert.ok(r1!.x > r0!.x && near(r1!.y, r0!.y, 1), '每檔一欄、左右排');
  // 橫式也能用 ↑↓ 換檔、也能排序
  const order = await shownOrder();
  await wl().locator(`tr[data-instrument="${order[0]}"] td.wl-name`).click();
  await wl().locator('.wl-scroll').press('ArrowDown');
  assert.equal(await selectedId(), order[1]);
  await wl().locator('.wl-scroll').press('ArrowRight');
  assert.equal(await selectedId(), order[2], '橫式的 → 也換到下一檔');
  // 重新整理：還是橫式
  await reload(page);
  assert.ok(await wl().evaluate((e) => e.classList.contains('wl-h')));
  assert.ok((await box(page, 'kline')).width >= kBefore.width + 200, '重新整理後 K 線還是寬的');
  // 改回直式：回到左欄、K 線回到原本的寬度
  await deskPref(page, wl(), { arrange: 'v' });
  await page.waitForFunction(() => !document.querySelector('[data-panel="watchlist"].wl-h'));
  await page.waitForTimeout(300);
  [k, w] = [await box(page, 'kline'), await box(page, 'watchlist')];
  assert.ok(near(w.x, 0, 2) && near(w.width, 256, 2), `回到左欄（x ${w.x}、寬 ${w.width}）`);
  assert.ok(near(k.width, kBefore.width, 2), 'K 線回到原本的寬度');
  // 橫式時在編輯版面把自選股拖到 K 線上面
  await deskPref(page, wl(), { arrange: 'h' });
  await page.locator('[data-panel="watchlist"].wl-h').waitFor();
  await page.waitForTimeout(300);
  const lock = page.locator('.layout-lock');
  await lock.click();
  await afterLayout(page);
  k = await box(page, 'kline');
  const tab = (await tabLocator(page, '自選股').boundingBox())!;
  // 量到的是排好的位置：按下去的那一點真的是自選股的分頁標籤
  assert.ok(await tabLocator(page, '自選股').evaluate((t, [x, y]) => t.contains(document.elementFromPoint(x, y)), [tab.x + tab.width / 2, tab.y + tab.height / 2] as const), '按下去的那一點是自選股的分頁標籤');
  await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
  await page.mouse.down();
  await page.mouse.move(tab.x + 40, tab.y - 40, { steps: 5 });
  await page.mouse.move(k.x + k.width / 2, k.y + 12, { steps: 12 });
  await page.waitForTimeout(150);
  await page.mouse.up();
  await lock.click();
  await page.waitForTimeout(300);
  const dragged = await box(page, 'watchlist');
  k = await box(page, 'kline');
  assert.ok(dragged.y + dragged.height <= k.y + 2, `拖到 K 線上面（自選股到 ${dragged.y + dragged.height}，K 線從 ${k.y}）`);
  // 換成直式再換回橫式：回到拖過的位置
  await deskPref(page, wl(), { arrange: 'v' });
  await page.waitForFunction(() => !document.querySelector('[data-panel="watchlist"].wl-h'));
  await page.waitForTimeout(300);
  assert.ok(near((await box(page, 'watchlist')).x, 0, 2), '直式回到左欄（直式那一套沒被蓋掉）');
  await deskPref(page, wl(), { arrange: 'h' });
  await page.locator('[data-panel="watchlist"].wl-h').waitFor();
  await page.waitForTimeout(300);
  const back = await box(page, 'watchlist');
  assert.ok(near(back.y, dragged.y, 2) && near(back.height, dragged.height, 4), `回到拖過的位置（${dragged.y}/${dragged.height} → ${back.y}/${back.height}）`);
  const saved = JSON.parse((await page.evaluate((key) => localStorage.getItem(key), STORE))!) as { shape?: string; other?: Record<string, unknown> };
  assert.equal(saved.shape, 'wide');
  assert.ok(saved.other?.tall, '直式那一套存著');
  // 回到直式的預設，給後面的測試用
  await deskPref(page, wl(), { arrange: 'v' });
  await page.waitForFunction(() => !document.querySelector('[data-panel="watchlist"].wl-h'));
});

test('橫式那一套：視窗變大變小、進出編輯版面，下面那一列保持高度、右下那組分頁保持寬度，伸縮給 K 線（第 1 輪查核 M3）', async () => {
  await deskPref(page, wl(), { arrange: 'h' });
  await waitArrange(true);
  // 回到橫式的預設（DL-3-3 拖過）：編輯版面按「預設版面」；在編輯版面換排法，鎖回去後照鎖定的樣子（第 1 輪查核 S1）
  const lock = page.locator('.layout-lock');
  await lock.click();
  await page.click('.add-panel button:has-text("預設版面")');
  await page.waitForTimeout(300);
  let saved = JSON.parse((await page.evaluate((key) => localStorage.getItem(key), STORE))!) as { shape?: string; other?: Record<string, unknown> };
  assert.equal(saved.other, undefined, '「預設版面」把另一套也清掉');
  await deskPref(page, wl(), { arrange: 'v' });
  await waitArrange(false);
  await deskPref(page, wl(), { arrange: 'h' });
  await waitArrange(true);
  await lock.click();
  await page.waitForTimeout(300);
  const panelTabs = await page.locator('.dv-tab:visible').allTextContents();
  assert.ok(!panelTabs.some((t) => t.includes('自選股') || t.includes('K 線')), `在編輯版面換排法、鎖回去：只有一塊的沒有分頁標籤（${panelTabs.join('、')}）`);
  const sizes = async () => ({ row: (await box(page, 'watchlist')).height, side: (await box(page, 'intraday')).width, k: await box(page, 'kline') });
  const first = await sizes();
  const check = async (what: string) => {
    const now = await sizes();
    assert.ok(near(now.row, first.row, 2), `${what}：自選股那一列 ${first.row} → ${now.row}`);
    assert.ok(near(now.side, first.side, 2), `${what}：右下那組分頁 ${first.side} → ${now.side}`);
    return now;
  };
  try {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(400);
    const big = await check('放大到 1920×1080');
    assert.ok(big.k.height > first.k.height + 150 && big.k.width > first.k.width + 300, 'K 線吸收多出來的');
    await reload(page);
    await check('1920×1080 重新整理');
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(400);
    await check('縮到 1280×720');
    await page.setViewportSize({ width: 1536, height: 864 });
    await page.waitForTimeout(400);
    const back = await check('放回 1536×864');
    assert.ok(near(back.k.height, first.k.height, 2), 'K 線回到原本的高');
    await lock.click();
    await page.waitForTimeout(300);
    await lock.click();
    await page.waitForTimeout(300);
    await check('進出編輯版面');
  } finally {
    await page.setViewportSize({ width: 1536, height: 864 });
  }
});

test('橫式的編輯：建一個群組、按「完成」離開（第 1 輪查核 M2）', async () => {
  await deskEdit(page, wl());
  const input = wl().locator('.wl-new-group input');
  await input.fill('橫式組');
  await input.press('Enter');
  await wl().locator('.wl-tabs [role=tab]', { hasText: '橫式組' }).waitFor();
  const done = wl().locator('.wl-edit');
  assert.ok(await onTop(done), '「完成」沒被蓋住');
  await done.click({ timeout: 3000 });
  assert.equal(await wl().evaluate((e) => e.classList.contains('editing')), false, '離開編輯');
  await wl().locator('.wl-tabs [role=tab]', { hasText: '自選股' }).click();
  await deskPref(page, wl(), { arrange: 'v' });
  await waitArrange(false);
});

test('第 3 段技術債：1400×850、兩個群組時按編輯，清單的高度至少是自選股那一塊的一半', async () => {
  await page.setViewportSize({ width: 1400, height: 850 });
  try {
    await deskEdit(page, wl());
    const form = wl().locator('.wl-new-group input');
    await form.fill('長線');
    await form.press('Enter');
    await wl().locator('.wl-tabs [role=tab]', { hasText: '長線' }).waitFor();
    await wl().locator('.wl-tabs [role=tab]', { hasText: '自選股' }).click();
    await page.waitForTimeout(200);
    const panel = await box(page, 'watchlist');
    const list = (await wl().locator('.wl-scroll').boundingBox())!;
    assert.ok(list.height >= panel.height / 2, `清單 ${list.height} px，自選股那一塊 ${panel.height} px`);
    assert.ok(await wl().locator('tbody tr').nth(5).isVisible(), '至少露出 6 列');
    // 編輯時只留股名、成交、把手、移除，左欄窄也不會擠成好幾行（使用者 2026-12-14 第 2 點）
    assert.deepEqual(await visibleTexts(wl().locator('thead th.wl-c-last')), ['成交']);
    assert.ok(near((await wl().locator('tbody tr').first().boundingBox())!.height, 28, 1), '編輯時一列還是一行');
    assert.ok((await wl().locator('thead tr').boundingBox())!.height <= 24, '表頭一行');
    await wl().locator('.wl-edit').click();
  } finally {
    await page.setViewportSize({ width: 1536, height: 864 });
  }
});

test('使用者 2026-12-17：「新增個股」跳出一排（不進編輯）；只打一檔列候選、Enter 加進看著的群組、這一排不收；Esc、滾輪、點別處、再點一次都收起來、字清掉', async () => {
  const quick = wl().locator('.wl-plus');
  const row = wl().locator('.wl-add');
  const input = row.locator('input');
  const open = () => wl().evaluate((e) => e.classList.contains('wl-quick'));
  assert.equal(await quick.getAttribute('aria-label'), '新增個股');
  assert.equal(await row.isVisible(), false, '平常沒有那一排');
  await quick.click();
  assert.ok(await row.isVisible(), '跳出那一排');
  assert.equal(await wl().evaluate((e) => e.classList.contains('editing')), false, '不進編輯');
  assert.equal(await input.getAttribute('placeholder'), '代號(可貼一串)');
  assert.equal(await row.locator('button[type=submit]').textContent(), '新增個股');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.wl-add') !== null), true, '游標在框裡');
  // 只打一檔：列候選；代號完全相同的排第一，已在群組裡的標出來
  await input.pressSequentially('A02');
  const options = row.locator('.wl-suggest [role=option]');
  await options.first().waitFor();
  assert.ok((await options.count()) >= 2, '列出 A02 開頭的');
  await input.fill('A001');
  await until(() => options.first().textContent(), (t) => (t ?? '').startsWith('A001') && (t ?? '').includes('已在群組'), '已在群組的標出來');
  // 打兩檔就不列候選，改看預覽
  await input.fill('A020，A021');
  assert.equal(await row.locator('.wl-suggest').isVisible(), false, '兩檔不列候選');
  assert.equal(await row.locator('.wl-paste').textContent(), '認得 2 檔');
  assert.equal(await row.locator('button[type=submit]').textContent(), '新增 2 檔');
  // 一檔：Enter 加候選選著的那一檔，這一排不收、框清空、游標留著
  await input.fill('A030');
  await options.first().waitFor();
  await input.press('Enter');
  await until(() => serverGroup(page, '自選股'), (v) => !!v?.includes('SIM:A030'), '伺服器加了 A030');
  await until(() => row.locator('.wl-note').textContent(), (t) => (t ?? '').startsWith('已新增 A030'), '結果寫在下一行');
  assert.ok(await open(), '加完不收');
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.wl-add') !== null), true, '游標留著');
  // Esc 收起來、字清掉
  await input.fill('A04');
  await input.press('Escape');
  await input.press('Escape');
  assert.equal(await open(), false, 'Esc 收（第一下收候選、第二下收整排）');
  await quick.click();
  assert.equal(await input.inputValue(), '', '收起來時字清掉');
  // 滾輪收
  await wl().locator('.wl-scroll').hover();
  await page.mouse.wheel(0, 100);
  await until(open, (v) => v === false, '滾輪收');
  // 點別處收
  await quick.click();
  await wl().locator('tbody tr').first().click();
  assert.equal(await open(), false, '點別處收');
  // 再點一次按鈕收
  await quick.click();
  await quick.click();
  assert.equal(await open(), false, '再點一次收');
  // 拿掉 A030，回到原本的檔數（後面的測試照順序跑）
  await deskEdit(page, wl());
  await wl().locator('tr[data-instrument="SIM:A030"] .wl-remove').click();
  await deskDone(wl());
  await until(() => serverGroup(page, '自選股'), (v) => !v?.includes('SIM:A030'), '拿掉 A030', 15_000);
});

test('新增個股那一排：點候選就加、點清單不收；上下鍵選第二筆；用股名也找得到；編輯時兩顆按鈕一樣寬、切齊，按鈕只把游標移過去；空的提示不佔高度；橫式時輸入框有寬度', async () => {
  const quick = wl().locator('.wl-plus');
  const row = wl().locator('.wl-add');
  const input = row.locator('input');
  const options = row.locator('.wl-suggest [role=option]');
  const open = () => wl().evaluate((e) => e.classList.contains('wl-quick'));
  await quick.click();
  // 沒有提示時：那一排的高度就是輸入框的高度
  const rowH = (await row.boundingBox())!.height;
  const inputH = Math.max((await input.boundingBox())!.height, (await row.locator('button[type=submit]').boundingBox())!.height);
  assert.ok(near(rowH, inputH, 1), `空的提示不佔高度（那一排 ${rowH}、輸入框與按鈕 ${inputH}）`);
  // 點一下候選：加進去、這一排不收
  await input.fill('A031');
  await options.first().click();
  await until(() => serverGroup(page, '自選股'), (v) => !!v?.includes('SIM:A031'), '點候選加了 A031');
  assert.ok(await open(), '點清單不收');
  // 上下鍵：選第二筆
  await input.fill('A04');
  await options.first().waitFor();
  const second = await options.nth(1).getAttribute('data-id');
  await input.press('ArrowDown');
  assert.equal(await options.nth(1).getAttribute('aria-selected'), 'true');
  await input.press('Enter');
  await until(() => serverGroup(page, '自選股'), (v) => !!v?.includes(second!), `上下鍵選的 ${second}`);
  // 用股名也找得到
  await input.fill('模擬四十');
  await options.first().waitFor();
  assert.ok((await options.first().textContent())!.includes('模擬四十'), '股名比得到');
  await input.press('Escape');
  assert.ok(await open(), '第一下 Esc 只收候選');
  assert.equal(await row.locator('.wl-suggest').isVisible(), false);
  await input.press('Escape');
  assert.equal(await open(), false, '第二下 Esc 收整排');
  // 編輯時：兩顆按鈕一樣寬、左右切齊；按「新增個股」只把游標移過去
  await deskEdit(page, wl());
  const a = (await wl().locator('.wl-new-group > button').boundingBox())!;
  const b = (await row.locator('button[type=submit]').boundingBox())!;
  assert.ok(near(a.x, b.x, 1) && near(a.width, b.width, 1), `新增群組 ${a.x}+${a.width}、新增個股 ${b.x}+${b.width}`);
  await quick.click();
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.wl-add') !== null), true, '游標在新增個股那一排');
  assert.equal(await open(), false, '編輯時不另外跳一排');
  // 拿掉剛加的兩檔
  for (const id of ['SIM:A031', second!]) await wl().locator(`tr[data-instrument="${id}"] .wl-remove`).click();
  await deskDone(wl());
  await until(() => serverGroup(page, '自選股'), (v) => !v?.includes('SIM:A031') && !v?.includes(second!), '拿掉加的兩檔', 15_000);
  // 橫式：左欄窄，輸入框自己一行、有寬度
  await deskPref(page, wl(), { arrange: 'h' });
  await waitArrange(true);
  await quick.click();
  assert.ok((await input.boundingBox())!.width >= 100, `橫式的輸入框 ${(await input.boundingBox())!.width} px`);
  await input.press('Escape');
  await deskPref(page, wl(), { arrange: 'v' });
  await waitArrange(false);
});

test('使用者 2026-12-14：編輯時群組管理每組一行、左欄暫時加寬，完成後還原（不存加寬的寬）；每列 ↑↓ 換位置；復原提示一行', async () => {
  const before = (await box(page, 'watchlist')).width;
  assert.ok(near(before, 256, 2));
  const stored = () => page.evaluate((key) => localStorage.getItem(key), STORE);
  // 進編輯之前讀：進編輯那一下就存了加寬的寬，這裡會抓到（第 2 輪查核 S3）
  const kept = await stored();
  await deskEdit(page, wl());
  await page.waitForTimeout(400);
  const rowsH = await wl().locator('.wl-group').evaluateAll((lis) => lis.map((li) => li.getBoundingClientRect().height));
  assert.ok(rowsH.length >= 2 && rowsH.every((h) => h <= 34), `每一組一行（${rowsH.map(Math.round).join('、')}）`);
  const wide = (await box(page, 'watchlist')).width;
  assert.ok(wide > before + 20, `左欄暫時加寬（${before} → ${wide}）`);
  // ↓：第一檔和第二檔對調，伺服器存的跟著換
  const order = await shownOrder();
  await wl().locator(`tr[data-instrument="${order[0]}"] .wl-move-down`).click();
  await page.waitForFunction(([a, b]) => {
    const ids = [...document.querySelectorAll('[data-panel="watchlist"] tbody tr')].map((tr) => tr.getAttribute('data-instrument'));
    return ids[0] === b && ids[1] === a;
  }, [order[0], order[1]] as const);
  for (let i = 0; i < 50 && (await serverGroup(page, '自選股'))?.[0] !== order[1]; i++) await page.waitForTimeout(100);
  assert.deepEqual((await serverGroup(page, '自選股'))!.slice(0, 2), [order[1], order[0]], '伺服器的順序換了');
  await wl().locator(`tr[data-instrument="${order[0]}"] .wl-move-up`).click();
  for (let i = 0; i < 50 && (await serverGroup(page, '自選股'))?.[0] !== order[0]; i++) await page.waitForTimeout(100);
  assert.deepEqual(await serverGroup(page, '自選股'), order, '↑ 換回來');
  // × 之後的復原提示：一行，不擠掉清單
  await wl().locator(`tr[data-instrument="${order[2]}"] .wl-remove`).click();
  const toast = wl().locator('.wl-toast:not([hidden])');
  await toast.waitFor();
  assert.ok((await toast.boundingBox())!.height <= 30, `復原提示一行（${(await toast.boundingBox())!.height}）`);
  await toast.locator('.wl-toast-undo').click();
  await wl().locator(`tr[data-instrument="${order[2]}"]`).waitFor();
  assert.equal(await stored(), kept, '加寬時不存檔');
  await wl().locator('.wl-edit').click();
  await page.waitForTimeout(400);
  assert.ok(near((await box(page, 'watchlist')).width, before, 2), '完成後回到原本的寬');
  await reload(page);
  assert.ok(near((await box(page, 'watchlist')).width, before, 2), '重新整理後還是原本的寬（存的不是加寬的）');
});

test('群組多到一行放不下：每一組都捲得到、點得到；新建的那一組捲進來（第 1 輪查核 M1）', async () => {
  await deskEdit(page, wl());
  for (const name of ['短線一號', '短線二號', '短線三號', '短線四號']) {
    const input = wl().locator('.wl-new-group input');
    await input.fill(name);
    await input.press('Enter');
    await wl().locator('.wl-tabs [role=tab]', { hasText: name }).waitFor();
  }
  const tabs = wl().locator('.wl-tabs [role=tab]');
  const names = await tabs.allTextContents();
  assert.ok(names.length >= 7, `群組數 ${names.length}`);
  const last = tabs.last();
  assert.ok(await onTop(wl().locator('.wl-tabs [aria-selected="true"]')), '新建的那一組（選著的）捲進來看得到');
  await wl().locator('.wl-edit').click();
  await tabs.first().click();
  assert.equal(await onTop(last), false, '放不下（不然測不出來）');
  // 直式：在群組那一行上滾滾輪，最後一組捲進來、點得到
  const bar = (await wl().locator('.wl-tabs').boundingBox())!;
  await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
  for (let i = 0; i < 10 && !(await onTop(last)); i++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(50); }
  assert.ok(await onTop(last), '直式：滾輪捲得到最後一組');
  const r = (await last.boundingBox())!;
  await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
  await page.waitForTimeout(200);
  assert.equal(await last.getAttribute('aria-selected'), 'true', '點得到');
  // 橫式：左邊那一欄上下捲
  await tabs.first().click();
  await deskPref(page, wl(), { arrange: 'h' });
  await waitArrange(true);
  const hl = wl().locator('.wl-tabs [role=tab]').last();
  const head = (await wl().locator('.wl-head').boundingBox())!;
  await page.mouse.move(head.x + head.width / 2, head.y + head.height / 2);
  for (let i = 0; i < 10 && !(await onTop(hl)); i++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(50); }
  assert.ok(await onTop(hl), '橫式：捲得到最後一組');
  await deskPref(page, wl(), { arrange: 'v' });
  await waitArrange(false);
});

test('橫式編輯、群組很多：群組管理每一組的名稱、刪除都沒被蓋住，點得到（第 2 輪查核 N1）', async () => {
  await deskPref(page, wl(), { arrange: 'h' });
  await waitArrange(true);
  try {
    await deskEdit(page, wl());
    await page.waitForTimeout(300);
    const groups = wl().locator('.wl-groups .wl-group');
    const n = await groups.count();
    assert.ok(n >= 7, `群組數 ${n}`);
    for (let i = 0; i < n; i++) {
      const name = groups.nth(i).locator('.wl-group-name');
      const del = groups.nth(i).locator('.wl-group-delete');
      await name.scrollIntoViewIfNeeded();
      assert.ok(await onTop(name), `第 ${i + 1} 組的名稱沒被蓋住`);
      if (await del.count()) assert.ok(await onTop(del), `第 ${i + 1} 組的刪除沒被蓋住`);
    }
    // 真的點得到：點最後一組的名稱，游標在那一格
    const lastName = groups.last().locator('.wl-group-name');
    await lastName.click({ timeout: 3000 });
    assert.equal(await lastName.evaluate((e) => e === document.activeElement || e.contains(document.activeElement)), true, '點最後一組的名稱，游標在那裡');
    await lastName.press('Escape');
    const done = wl().locator('.wl-edit');
    await done.scrollIntoViewIfNeeded();
    await done.click({ timeout: 3000 });
  } finally {
    await deskPref(page, wl(), { arrange: 'v' });
    await waitArrange(false);
  }
});

test('↑↓ 連按兩下：送出的還沒回來時第二下不動；焦點留在按鈕上、可以接著用鍵盤按；頭尾的按鈕是灰的（第 2 輪查核 S5、S8）', async () => {
  await wl().locator('.wl-tabs [role=tab]', { hasText: '自選股' }).click();
  await deskEdit(page, wl());
  try {
    const order = await shownOrder();
    assert.equal(await wl().locator(`tr[data-instrument="${order[0]}"] .wl-move-up`).getAttribute('aria-disabled'), 'true', '第一檔的往前是灰的');
    assert.equal(await wl().locator(`tr[data-instrument="${order.at(-1)}"] .wl-move-down`).getAttribute('aria-disabled'), 'true', '最後一檔的往後是灰的');
    assert.equal(await wl().locator(`tr[data-instrument="${order[1]}"] .wl-move-up`).getAttribute('aria-disabled'), 'false');
    const down = wl().locator(`tr[data-instrument="${order[0]}"] .wl-move-down`);
    await down.focus();
    // 同一個工作裡連按兩下（第二下時第一下一定還沒回來）
    await down.evaluate((b) => { (b as HTMLElement).click(); (b as HTMLElement).click(); });
    const want = [order[1], order[0], ...order.slice(2)];
    for (let i = 0; i < 50 && (await serverGroup(page, '自選股'))?.[0] !== order[1]; i++) await page.waitForTimeout(100);
    await page.waitForTimeout(300);
    assert.deepEqual(await serverGroup(page, '自選股'), want, '只換了一次，伺服器存的跟著換');
    assert.deepEqual(await shownOrder(), want, '畫面和伺服器一樣');
    assert.equal(await wl().locator('.wl-note').textContent().catch(() => ''), '', '沒有被擋的說明');
    // 伺服器的新順序回來、整列重畫之後，焦點還在同一檔的往後
    assert.equal(await page.evaluate(() => {
      const a = document.activeElement as HTMLElement | null;
      return a?.classList.contains('wl-move-down') ? a.closest('tr')?.getAttribute('data-instrument') : `焦點在 ${a?.className}`;
    }), order[0]);
    await page.keyboard.press('Enter');
    for (let i = 0; i < 50 && (await serverGroup(page, '自選股'))?.[2] !== order[0]; i++) await page.waitForTimeout(100);
    assert.deepEqual((await serverGroup(page, '自選股'))!.slice(0, 3), [order[1], order[2], order[0]], '鍵盤接著按：再往後一格');
    // 放回原本的順序（後面的測試不受影響）
    await wl().locator(`tr[data-instrument="${order[0]}"] .wl-move-up`).click();
    for (let i = 0; i < 50 && (await serverGroup(page, '自選股'))?.[1] !== order[0]; i++) await page.waitForTimeout(100);
    await wl().locator(`tr[data-instrument="${order[0]}"] .wl-move-up`).click();
    for (let i = 0; i < 50 && (await serverGroup(page, '自選股'))?.[0] !== order[0]; i++) await page.waitForTimeout(100);
    assert.deepEqual(await serverGroup(page, '自選股'), order);
  } finally {
    await wl().locator('.wl-edit').click();
  }
});

test('編輯時加寬、這時換成橫式再換回直式：左欄是原本的寬，存的也是（第 2 輪查核 S3）', async () => {
  const before = (await box(page, 'watchlist')).width;
  assert.ok(near(before, 256, 2));
  await deskEdit(page, wl());
  await page.waitForTimeout(400);
  assert.ok((await box(page, 'watchlist')).width > before + 20, '有加寬（不然測不出來）');
  await deskPref(page, wl(), { arrange: 'h' });
  await waitArrange(true);
  const saved = JSON.parse((await page.evaluate((key) => localStorage.getItem(key), STORE))!) as { shape?: string; other?: { tall?: unknown } };
  assert.equal(saved.shape, 'wide', '換成橫式之後照常存檔');
  assert.ok(saved.other?.tall, '記著直式那一套');
  await deskDone(wl());
  await deskPref(page, wl(), { arrange: 'v' });
  await waitArrange(false);
  assert.ok(near((await box(page, 'watchlist')).width, before, 2), `回到直式：原本的寬（${(await box(page, 'watchlist')).width}）`);
  await reload(page);
  assert.ok(near((await box(page, 'watchlist')).width, before, 2), '重新整理後也是');
});

test('編輯（加寬）時在編輯版面把自選股關掉：之後照常存檔（第 2 輪查核 S3）', async () => {
  const lock = page.locator('.layout-lock');
  await deskEdit(page, wl());
  await page.waitForTimeout(400);
  await lock.click();
  await page.waitForTimeout(300);
  try {
    const tab = page.locator('.dv-tab', { hasText: '自選股' }).first();
    await tab.hover();
    await tab.locator('.dv-default-tab-action').click();
    await page.waitForFunction(() => !document.querySelector('[data-panel="watchlist"]'));
    await page.waitForTimeout(300);
    const saved = JSON.parse((await page.evaluate((key) => localStorage.getItem(key), STORE))!) as { dock: unknown };
    assert.ok(!JSON.stringify(saved.dock).includes('"watchlist"'), '關掉自選股之後存了沒有自選股的版面（另一套橫式裡的不算）');
  } finally {
    await page.click('.add-panel button:has-text("預設版面")');
    await page.waitForTimeout(300);
    await lock.click();
    await wl().locator('tbody tr').first().waitFor();
    await page.waitForTimeout(300);
  }
});

test('橫式右下那組分成上下兩塊：視窗變大、重新整理，兩塊的高與寬不變（第 2 輪查核 N2）', async () => {
  await deskPref(page, wl(), { arrange: 'h' });
  await waitArrange(true);
  try {
    // 把右下那組（今日走勢、五檔、分價、到價提醒）拆成上下兩塊，直接寫進存的版面
    await page.evaluate((key) => {
      type Node = { type: string; data: unknown; size: number };
      const saved = JSON.parse(localStorage.getItem(key)!);
      const find = (n: Node): Node[] | undefined => {
        if (n.type !== 'branch') return undefined;
        const kids = n.data as Node[];
        if (kids.some((c) => c.type === 'leaf' && (c.data as { views: string[] }).views.some((v) => v.startsWith('intraday')))) return kids;
        for (const c of kids) { const f = find(c); if (f) return f; }
        return undefined;
      };
      const row = find(saved.dock.grid.root)!;
      const i = row.findIndex((c) => c.type === 'leaf' && (c.data as { views: string[] }).views.some((v) => v.startsWith('intraday')));
      const leaf = row[i]!;
      const views = (leaf.data as { views: string[] }).views;
      const half = (vs: string[], id: string): Node => ({ type: 'leaf', data: { views: vs, activeView: vs[0], id }, size: 95 });
      row[i] = { type: 'branch', data: [half(views.slice(0, 2), 'split-a'), half(views.slice(2), 'split-b')], size: leaf.size };
      localStorage.setItem(key, JSON.stringify(saved));
    }, STORE);
    await reload(page);
    await waitArrange(true);
    const sizes = async () => ({ top: await box(page, 'intraday'), bottom: await box(page, 'price-volume'), k: await box(page, 'kline') });
    const first = await sizes();
    assert.ok(first.bottom.y > first.top.y + 40 && near(first.top.x, first.bottom.x, 2), `拆成上下兩塊（${Math.round(first.top.y)}、${Math.round(first.bottom.y)}）`);
    const check = async (what: string) => {
      const now = await sizes();
      assert.ok(near(now.top.height, first.top.height, 2) && near(now.bottom.height, first.bottom.height, 2), `${what}：上下兩塊 ${Math.round(first.top.height)}/${Math.round(first.bottom.height)} → ${Math.round(now.top.height)}/${Math.round(now.bottom.height)}`);
      assert.ok(near(now.top.width, first.top.width, 2), `${what}：右下的寬 ${first.top.width} → ${now.top.width}`);
      return now;
    };
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(400);
    const big = await check('放大到 1920×1080');
    assert.ok(big.k.height > first.k.height + 150, 'K 線吸收多出來的高');
    await reload(page);
    await check('1920×1080 重新整理');
  } finally {
    await page.setViewportSize({ width: 1536, height: 864 });
    const lock = page.locator('.layout-lock');
    await lock.click();
    await page.click('.add-panel button:has-text("預設版面")');
    await page.waitForTimeout(300);
    await lock.click();
    await deskPref(page, wl(), { arrange: 'v' });
    await waitArrange(false);
  }
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
