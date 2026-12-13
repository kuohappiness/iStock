// 手機的自選股頁（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁）：iPhone 尺寸的 Chromium、模擬行情。
// 每列的今天 K 棒與走勢簡圖、欄位往左滑（股名那一欄不動、表頭下的位置線跟著走）、點欄位名稱排序、
// 「自選股 ▾」換群組、「搜尋／編輯」進編輯。跑法：pnpm build:web 之後 node --test apps/web/e2e/phone-watchlist.e2e.ts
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
  ({ context, page, errors } = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block', colorScheme: 'dark' }));
  await addToWatchlist(page, symbols(12));
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const wl = () => page.locator('.phone-list [data-panel="watchlist"]');
const rowIds = () => wl().locator('tbody tr').evaluateAll((trs) => trs.map((tr) => (tr as HTMLElement).dataset.instrument));
const pcts = () => wl().locator('tbody td.wl-c-pct').evaluateAll((tds) => tds.map((td) => Number.parseFloat((td.textContent ?? '').replace('%', ''))));

test('每一列：最左邊今天的 K 棒、走勢簡圖（參考價點線、現價圓點）、成交、幅度；往左滑看得到漲跌與量', async () => {
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 12 && document.querySelector('.phone-list tbody tr .wl-price')?.getAttribute('data-value'), undefined, { timeout: 15_000 });
  assert.deepEqual(await wl().locator('thead th').evaluateAll((ths) => ths.filter((th) => getComputedStyle(th).display !== 'none').map((th) => th.textContent?.trim())), ['股名', '走勢', '成交', '幅度', '漲跌', '量']);
  assert.equal(await wl().locator('.wl-head').isVisible(), false, '不在編輯時看不到群組與編輯那一列');
  const row = wl().locator('tbody tr').first();
  assert.equal(Math.round((await row.boundingBox())!.height), 52);
  // K 棒的實體與參考價的小橫
  await page.waitForFunction(() => Number(document.querySelector('.phone-list tbody tr .wl-candle .wl-body')?.getAttribute('height')) >= 1, undefined, { timeout: 5_000 });
  assert.ok(await row.locator('.wl-candle .wl-ref-tick').getAttribute('y1'), '參考價的小橫');
  // 走勢簡圖：一秒內畫出線與最右端的圓點
  await page.waitForFunction(() => {
    const svg = document.querySelector('.phone-list tbody tr .wl-spark');
    return svg && (svg.querySelector('.wl-sp-up')?.getAttribute('points') ?? '').trim().split(' ').length >= 1 && svg.querySelector('.wl-sp-dot')?.getAttribute('cx');
  }, undefined, { timeout: 5_000 });
  assert.equal(Math.round((await row.locator('.wl-spark').boundingBox())!.width), 88, '390 寬的畫面走勢簡圖是 88');
  // 往左滑：股名那一格不動，位置線往右走
  const scroller = wl().locator('.wl-scroll');
  const nameX = (await row.locator('.wl-c-name').boundingBox())!.x;
  const thumbX = async () => (await wl().locator('.wl-hbar-thumb').boundingBox())!.x;
  assert.equal(await wl().locator('.wl-hbar').isVisible(), true, '一打開就看得到位置線');
  const before = await thumbX();
  await scroller.evaluate((el) => el.scrollTo(400, 0));
  await page.waitForTimeout(100);
  assert.equal((await row.locator('.wl-c-name').boundingBox())!.x, nameX, '股名那一欄固定在左邊');
  assert.ok(await thumbX() > before, '位置線往右走');
  assert.equal(await row.locator('.wl-c-vol').isVisible(), true);
  await scroller.evaluate((el) => el.scrollTo(0, 0));
});

test('點欄位名稱排序：幅度連點是由大到小 → 由小到大 → 回到原本的順序；只改畫面、不改群組存的順序', async () => {
  const original = await rowIds();
  const pct = wl().locator('.wl-sort[data-sort="pct"]');
  await pct.click();
  assert.equal(await pct.getAttribute('data-dir'), 'desc');
  const desc = await pcts();
  assert.deepEqual(desc, [...desc].sort((a, b) => b - a));
  await pct.click();
  assert.equal(await pct.getAttribute('data-dir'), 'asc');
  const asc = await pcts();
  assert.deepEqual(asc, [...asc].sort((a, b) => a - b));
  await pct.click();
  assert.equal(await pct.getAttribute('data-dir'), '');
  assert.deepEqual(await rowIds(), original);
});

test('「搜尋／編輯」：上面出現搜尋框與「完成」，列上有把手與移除；「自選股 ▾」在自選股頁點了跳出群組清單換群組', async () => {
  await page.locator('.tabbar [data-tab="search"]').tap();
  await page.locator('.phone-edit').waitFor({ state: 'visible' });
  assert.equal(await wl().locator('tbody tr').first().locator('.wl-handle').isVisible(), true);
  assert.equal(await wl().locator('tbody tr').first().locator('.wl-c-spark').isVisible(), false, '編輯時不畫走勢');
  // 新增一個群組「乙」（新的群組變成現在的群組）
  await wl().locator('.wl-new-group input').fill('乙');
  await wl().locator('.wl-new-group button').click();
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 0);
  await page.locator('.phone-edit-done').tap();
  await page.locator('.phone-edit').waitFor({ state: 'hidden' });
  // 自選股 ▾：列出兩個群組，點第一個換回去
  await page.locator('.tabbar [data-tab="list"]').tap();
  const sheet = page.locator('dialog.wl-sheet');
  await sheet.waitFor({ state: 'visible' });
  // 自動群組（第 5 段的「最近看過」）排在一般群組後面，這裡只看一般群組
  assert.deepEqual(await sheet.locator('button:not(.wl-sheet-auto) .wl-sheet-name').allTextContents(), ['自選股', '乙']);
  assert.equal(await sheet.locator('[aria-selected="true"] .wl-sheet-name').textContent(), '乙');
  await sheet.locator('button[role="option"]').first().tap();
  await sheet.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 12);
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
