// 網頁 App 的端對端測試：電腦版第 3 段「自選股電腦版」（docs/tasks/desktop-layout.md 的 DL-3-1、DL-3-3、DL-3-4，與第 3 段的技術債）。
// DL-3-2（手機的自選股頁不變）由手機的截圖測試（phone-watchlist.e2e.ts）照樣通過來看。
// 1536×864（草稿 P07 的大小）、固定種子的模擬行情。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { addToWatchlist, deskEdit, deskPref, launchBrowser, pairedPage, startServer, symbols, tabLocator } from './harness.ts';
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
  // 群組一行：選著的那一組名稱後面寫檔數；＋、⋯；平常沒有「編輯」、加入的輸入框
  const tab = wl().locator('.wl-tabs [aria-selected="true"]');
  assert.equal(await tab.evaluate((t) => getComputedStyle(t, '::after').content), '"8" / ""', '檔數畫在名稱後面、不算進名字');
  assert.equal(await tab.getAttribute('aria-label') ?? await tab.textContent(), '自選股', '分頁的名字只有群組名稱');
  assert.ok(await wl().locator('.wl-plus').isVisible() && await wl().locator('.wl-more').isVisible(), '＋、⋯');
  assert.equal(await wl().locator('.wl-add').isVisible(), false, '平常沒有加入的輸入框（從頂端的搜尋加入）');
  assert.equal(await wl().locator('.wl-edit').isVisible(), false, '平常沒有「編輯」');
  assert.deepEqual(await visibleTexts(wl().locator('.wl-keys-hint')), ['↑↓換檔'], '下面一行「↑ ↓ 換檔」');
});

test('第 3 段第 1 點：「⋯」打開走勢簡圖、漲跌、量；設定存在這台裝置上，重新整理後還在；關掉回到三欄', async () => {
  await deskPref(page, wl(), { column: 'spark' });
  await deskPref(page, wl(), { column: 'volume' });
  assert.deepEqual(await visibleTexts(wl().locator('thead th')), ['股名', '走勢', '成交', '幅度', '量']);
  // 走勢簡圖有畫（今天的分時或之後的報價接上的點）；欄多了股名照樣看得到，放不下就左右捲
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="watchlist"] svg.wl-spark')].some((s) => !s.hasAttribute('data-empty') && !!s.querySelector('polyline')?.getAttribute('points')), undefined, { timeout: 15_000 });
  assert.ok((await wl().locator('tbody tr td.wl-name').first().boundingBox())!.width >= 108, '股名至少 110 px');
  assert.deepEqual(JSON.parse((await page.evaluate((k) => localStorage.getItem(k), PREFS))!), { v: 1, arrange: 'v', spark: true, diff: false, volume: true });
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
  k = await box(page, 'kline');
  const tab = (await tabLocator(page, '自選股').boundingBox())!;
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
    await wl().locator('.wl-edit').click();
  } finally {
    await page.setViewportSize({ width: 1536, height: 864 });
  }
});

test('「＋」新增群組：進入編輯、游標在新群組的名稱', async () => {
  await wl().locator('.wl-plus').click();
  assert.ok(await wl().evaluate((e) => e.classList.contains('editing')));
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.wl-new-group') !== null), true);
  await wl().locator('.wl-edit').click();
  assert.equal(await wl().evaluate((e) => e.classList.contains('editing')), false);
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
