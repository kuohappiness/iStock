// 手機的自選股頁（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁）：iPhone 尺寸的 Chromium、模擬行情。
// 每列的今天 K 棒與走勢簡圖、欄位往左滑（股名那一欄不動、表頭下的位置線跟著走）、點欄位名稱排序、
// 群組列換群組、編輯圖示進編輯。跑法：pnpm build:web 之後 node --test apps/web/e2e/phone-watchlist.e2e.ts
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

test('每一列：最左邊今天的 K 棒（昨收虛線在正中間）、成交、幅度、最右邊走勢簡圖（參考價點線、現價圓點）；往左滑看得到漲跌與量', async () => {
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 12 && document.querySelector('.phone-list tbody tr .wl-price')?.getAttribute('data-value'), undefined, { timeout: 15_000 });
  assert.deepEqual(await wl().locator('thead th').evaluateAll((ths) => ths.filter((th) => getComputedStyle(th).display !== 'none').map((th) => th.textContent?.trim())), ['股名', '成交', '幅度', '走勢', '漲跌', '量']);
  // 欄位名稱和股名一樣大（使用者 2026-12-14）
  const sizes = await wl().evaluate((el) => [getComputedStyle(el.querySelector('thead th.wl-c-last')!).fontSize, getComputedStyle(el.querySelector('tbody .wl-name')!).fontSize]);
  assert.equal(sizes[0], sizes[1]);
  assert.equal(await wl().locator('.wl-head').isVisible(), false, '不在編輯時看不到群組與編輯那一列');
  const row = wl().locator('tbody tr').first();
  assert.equal(Math.round((await row.boundingBox())!.height), 52);
  // K 棒的實體與參考價的小橫
  await page.waitForFunction(() => Number(document.querySelector('.phone-list tbody tr .wl-candle .wl-body')?.getAttribute('height')) >= 1, undefined, { timeout: 5_000 });
  // 昨收的虛線在那一格的正中間：每一列同一把 ±10% 的尺（使用者 2026-12-14）
  assert.equal(Number(await row.locator('.wl-candle .wl-ref-tick').getAttribute('y1')), 25.5, '昨收在正中間');
  // 走勢簡圖：一秒內畫出線與最右端的圓點
  await page.waitForFunction(() => {
    const svg = document.querySelector('.phone-list tbody tr .wl-spark');
    return svg && (svg.querySelector('.wl-sp-up')?.getAttribute('points') ?? '').trim().split(' ').length >= 1 && svg.querySelector('.wl-sp-dot')?.getAttribute('cx');
  }, undefined, { timeout: 5_000 });
  assert.equal(Math.round((await row.locator('.wl-spark').boundingBox())!.width), 72, '390 寬的畫面走勢簡圖是 72');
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

test('數字用一般字型、不加粗；漲停、跌停時成交價那一格整格填色、字反白，其他格不加底色', async () => {
  await server.pause();
  try {
    const row = wl().locator('tbody tr').first();
    const look = () => row.evaluate((tr) => {
      const cell = (sel: string) => getComputedStyle(tr.querySelector(sel)!);
      const last = cell('td.wl-c-last');
      return { font: last.fontFamily, ui: getComputedStyle(document.body).fontFamily, weight: last.fontWeight, size: last.fontSize, code: cell('.wl-code').fontFamily, bg: last.backgroundColor, color: last.color, pctBg: cell('td.wl-c-pct').backgroundColor, nameBg: cell('td.wl-c-name').backgroundColor };
    });
    const plain = await look();
    assert.equal(plain.font, plain.ui, '成交價用介面的字型（不是等寬字型）');
    assert.equal(plain.code, plain.ui, '代號也是');
    assert.equal(plain.weight, '400', '成交價不加粗（使用者 2026-12-14）');
    assert.equal(plain.size, '19px');
    assert.equal(plain.bg, 'rgba(0, 0, 0, 0)', '平常不加底色');
    // 價格停住時標成漲停、跌停（真的碰到漲跌停的判斷在 state.test.ts 的 limitOf）
    await row.evaluate((tr) => { (tr as HTMLElement).dataset.limit = 'up'; });
    const up = await look();
    assert.deepEqual([up.bg, up.color], ['rgb(142, 43, 40)', 'rgb(255, 255, 255)'], '漲停：暗紅底白字（預設的沉穩）');
    assert.equal(up.pctBg, 'rgba(0, 0, 0, 0)', '幅度那一格不加底色');
    assert.equal(up.nameBg, plain.nameBg, '整列不加淡淡的底色');
    await row.evaluate((tr) => { (tr as HTMLElement).dataset.limit = 'down'; });
    const down = await look();
    assert.deepEqual([down.bg, down.color], ['rgb(29, 97, 66)', 'rgb(255, 255, 255)'], '跌停：暗綠底白字');
    await row.evaluate((tr) => tr.classList.add('stale'));
    assert.equal((await look()).bg, 'rgba(0, 0, 0, 0)', '價格變灰時不填色');
    await row.evaluate((tr) => tr.classList.remove('stale'));
    await row.evaluate((tr) => { (tr as HTMLElement).dataset.limit = ''; });
  } finally {
    await server.resume();
  }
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

test('編輯圖示：上面出現搜尋框與「完成」，列上有把手與移除；點群組列的名稱跳出群組清單換群組', async () => {
  await page.locator('.wl-grow-edit').tap();
  await page.locator('.wl-grow-editing').waitFor({ state: 'visible' });
  assert.equal(await wl().locator('tbody tr').first().locator('.wl-handle').isVisible(), true);
  assert.equal(await wl().locator('tbody tr').first().locator('.wl-c-spark').isVisible(), false, '編輯時不畫走勢');
  const scroll = await wl().locator('.wl-scroll').evaluate((el) => [el.scrollWidth, el.clientWidth]);
  assert.ok(scroll[0]! <= scroll[1]!, `編輯時放得下、不用左右捲（${scroll}）`);
  const handle = (await wl().locator('tbody tr').first().locator('.wl-handle').boundingBox())!;
  assert.ok(handle.x + handle.width <= 390, `把手在畫面裡（${handle.x}+${handle.width}）`);
  // 新增一個群組「乙」（新的群組變成現在的群組）
  await wl().locator('.wl-new-group input').fill('乙');
  await wl().locator('.wl-new-group button').click();
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 0);
  await page.locator('.wl-grow-done').tap();
  await page.locator('.wl-grow-editing').waitFor({ state: 'hidden' });
  // 自選股 ▾：列出兩個群組，點第一個換回去
  await page.locator('.wl-grow-name').tap();
  const sheet = page.locator('dialog.wl-sheet');
  await sheet.waitFor({ state: 'visible' });
  // 自動群組（第 5 段的「最近看過」）排在一般群組後面，這裡只看一般群組
  assert.deepEqual(await sheet.locator('button:not(.wl-sheet-auto) .wl-sheet-name').allTextContents(), ['自選股', '乙']);
  assert.equal(await sheet.locator('[aria-selected="true"] .wl-sheet-name').textContent(), '乙');
  await sheet.locator('button[role="option"]').first().tap();
  await sheet.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 12);
});

test('群組列：名稱與小圓點標出第幾組；在這一列往左拖過 3 成換下一組、往右換回來，拖一點點彈回；第一組再往右不換', async () => {
  const row = page.locator('.wl-grow');
  const name = () => row.locator('.wl-grow-text').textContent();
  const dots = () => row.locator('.wl-grow-dots i').evaluateAll((els) => els.map((e) => e.classList.contains('on')));
  assert.equal(await name(), '自選股');
  const before = await dots();
  assert.ok(before.length >= 2 && before[0] === true, `第一組亮第一個圓點（${before}）`);
  const box = (await row.boundingBox())!;
  const y = box.y + box.height / 2;
  const drag = async (from: number, to: number) => {
    await page.mouse.move(from, y);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) { await page.mouse.move(from + ((to - from) * i) / 8, y); await page.waitForTimeout(30); }
    await page.waitForTimeout(150);
    await page.mouse.up();
    await page.waitForTimeout(450);
  };
  await drag(300, 280);
  assert.equal(await name(), '自選股', '拖一點點：彈回');
  assert.equal(await wl().locator('.wl-scroll').evaluate((el) => el.style.transform), '', '清單回到原位');
  await drag(330, 150);
  assert.equal(await name(), '乙', '往左拖過 3 成：下一組');
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 0);
  assert.equal((await dots())[1], true);
  await drag(60, 260);
  assert.equal(await name(), '自選股', '往右：回到上一組');
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 12);
  await drag(60, 300);
  assert.equal(await name(), '自選股', '第一組再往右：不繞到最後一組');
  // 放大鏡：打開代號搜尋（選了直接看個股頁，不加進群組）
  await row.locator('.wl-grow-search').tap();
  await page.locator('dialog.palette').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('dialog.palette').waitFor({ state: 'hidden' });
});

test('使用者 2026-12-17：編輯時新增個股那一排和新增群組那一排一樣寬、切齊；打一檔列候選，手指點一下就加，這一排還在、框清空', async () => {
  await page.locator('.wl-grow-edit').tap();
  await page.locator('.wl-grow-editing').waitFor({ state: 'visible' });
  const row = wl().locator('.wl-add');
  const input = row.locator('input');
  assert.equal(await input.getAttribute('placeholder'), '代號(可貼一串)');
  assert.equal(await row.locator('button[type=submit]').textContent(), '新增個股');
  const a = (await wl().locator('.wl-new-group > button').boundingBox())!;
  const b = (await row.locator('button[type=submit]').boundingBox())!;
  assert.ok(Math.abs(a.x - b.x) <= 1 && Math.abs(a.width - b.width) <= 1, `新增群組 ${a.x}+${a.width}、新增個股 ${b.x}+${b.width}`);
  await input.fill('A01');
  const option = row.locator('.wl-suggest [role=option][data-id="SIM:A015"]');
  await option.tap();
  await wl().locator('tr[data-instrument="SIM:A015"]').waitFor({ timeout: 10_000 });
  assert.ok(await row.isVisible(), '這一排還在');
  assert.equal(await input.inputValue(), '');
  assert.match(await row.locator('.wl-note').textContent() ?? '', /^已新增 A015/);
  await page.locator('.wl-grow-done').tap();
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});

test('頂端：正常連線時什麼都不顯示、不佔一行；斷線時右上角浮出紅字「斷線 · 重新連線中」，不把頁面往下推', async () => {
  const status = page.locator('.phone-top .pt-status');
  assert.equal(await status.getAttribute('data-tone'), 'ok');
  assert.equal(await status.isVisible(), false);
  const headY = (await wl().locator('thead').boundingBox())!.y;
  await server.stop();
  await page.waitForFunction(() => document.querySelector('.phone-top .pt-status')?.getAttribute('data-tone') === 'bad', undefined, { timeout: 15_000 });
  assert.equal(await status.isVisible(), true);
  assert.equal((await status.textContent())?.trim(), '斷線 · 重新連線中');
  assert.equal(await page.locator('.phone-top .sr-only[aria-label="連線狀態"]').textContent(), '斷線 · 重新連線中', '讀螢幕念得到');
  assert.equal(await status.evaluate((el) => getComputedStyle(el).pointerEvents), 'none', '不擋住底下的按鈕');
  assert.equal((await wl().locator('thead').boundingBox())!.y, headY, `頁面沒有被往下推（${headY} → ${(await wl().locator('thead').boundingBox())!.y}）`);
  // 快照小字壓在漲停的底色上要反白（價格停住時標上去；斷線時整列變灰，先拿掉灰）
  const snapColor = await wl().locator('tbody tr').first().evaluate((tr) => {
    tr.classList.remove('stale'); (tr as HTMLElement).dataset.limit = 'up';
    const td = tr.querySelector<HTMLElement>('td.wl-c-last')!; td.dataset.snap = '快照 10:30';
    return getComputedStyle(td, '::after').color;
  });
  assert.equal(snapColor, 'rgb(255, 255, 255)', '漲停時快照小字是白的');
  // 編輯時（上面多一條搜尋框與「完成」）：標籤不蓋到「完成」
  await page.locator('.wl-grow-edit').tap();
  await page.locator('.wl-grow-editing').waitFor({ state: 'visible' });
  const done = (await page.locator('.wl-grow-done').boundingBox())!;
  const pill = (await status.boundingBox())!;
  assert.ok(pill.y >= done.y + done.height || pill.y + pill.height <= done.y, `標籤（${pill.y}～${pill.y + pill.height}）不蓋到「完成」（${done.y}～${done.y + done.height}）`);
});

test('開盤前：08:30 之前成交那一格寫參考價（淡色、幅度「—」）；08:30 之後的試撮，晚連上、只收快照的裝置也看得到，和一直開著的那台一樣', async () => {
  const pre = await startServer({ instruments: 20, startAt: '08:20' });
  const desk = await pairedPage(browser, pre);
  let phone: Awaited<ReturnType<typeof pairedPage>> | undefined;
  /** 每一列：代號、成交那一格的字、是不是寫參考價、有沒有試撮標籤。 */
  const rows = (p: Page, list: string) => p.locator(`${list} [data-panel="watchlist"] tbody tr`).evaluateAll((trs) => trs.map((tr) => ({
    id: (tr as HTMLElement).dataset.instrument!, last: (tr.querySelector('td.wl-c-last')?.textContent ?? '').trim(),
    ref: tr.querySelector('td.wl-c-last')!.classList.contains('ref'), trial: !tr.querySelector<HTMLElement>('.wl-trial')!.hidden,
    pct: (tr.querySelector('td.wl-c-pct')?.textContent ?? '').trim(),
  })));
  try {
    const ids = symbols(6);
    await addToWatchlist(desk.page, ids);
    await desk.page.waitForFunction((n) => document.querySelectorAll('[data-panel="watchlist"] tbody td.wl-c-last.ref').length === n, ids.length, { timeout: 20_000 });
    const before = await rows(desk.page, '');
    for (const r of before) {
      assert.match(r.last, /^\d+\.\d\d$/, `${r.id} 寫參考價`);
      assert.equal(r.pct, '—', `${r.id} 幅度不算`);
      assert.equal(r.trial, false);
    }
    assert.notEqual(await desk.page.locator('td.wl-c-last.ref').first().evaluate((td) => getComputedStyle(td).color), await desk.page.locator('td.wl-c-pct').first().evaluate((td) => getComputedStyle(td).color), '參考價是淡色');
    // 08:40：開盤前試撮。電腦版一直開著，等它看到試撮
    await desk.context.close();
    await pre.restart('08:40');
    const desk2 = await pairedPage(browser, pre);
    await desk2.page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('[data-panel="watchlist"] .wl-trial')].filter((t) => !t.hidden).length >= 3, undefined, { timeout: 30_000 });
    // 行情停住，再連上一台手機（只收快照）：試撮的那幾檔與價格和電腦版一樣
    await pre.pause();
    await desk2.page.waitForTimeout(800);
    const deskRows = (await rows(desk2.page, '')).filter((r) => r.trial);
    phone = await pairedPage(browser, pre, { ...devices['iPhone 13'], serviceWorkers: 'block', colorScheme: 'dark' });
    await phone.page.waitForFunction((n) => [...document.querySelectorAll<HTMLElement>('.phone-list .wl-trial')].filter((t) => !t.hidden).length >= n, deskRows.length, { timeout: 20_000 });
    const phoneRows = (await rows(phone.page, '.phone-list')).filter((r) => r.trial);
    assert.deepEqual(phoneRows.map((r) => [r.id, r.last]), deskRows.map((r) => [r.id, r.last]), '晚連上的手機和電腦版看到同樣的試撮');
    assert.ok(deskRows.every((r) => !r.ref), '試撮價不寫成參考價');
    assert.deepEqual([...desk2.errors, ...phone.errors], []);
    await desk2.context.close();
  } finally {
    await phone?.context.close();
    await desk.context.close().catch(() => undefined);
    await pre.dispose();
  }
});

test('收盤前的試撮：最後一筆是試撮的那一列，代號旁邊出現「試撮」小標籤', async () => {
  const late = await startServer({ instruments: 20, startAt: '13:26' });
  const own = await pairedPage(browser, late, { ...devices['iPhone 13'], serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await addToWatchlist(own.page, symbols(6));
    await own.page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.phone-list .wl-trial')].some((t) => !t.hidden), undefined, { timeout: 20_000 });
    const tag = own.page.locator('.phone-list .wl-trial:visible').first();
    assert.equal(await tag.textContent(), '試撮');
    assert.ok(await tag.evaluate((t) => t.closest('.wl-code') !== null), '在代號那一行');
    assert.deepEqual(own.errors, []);
  } finally {
    await own.context.close();
    await late.dispose();
  }
});

