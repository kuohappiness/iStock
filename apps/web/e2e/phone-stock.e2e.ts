// 手機的個股頁（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁）：iPhone 尺寸的 Chromium、模擬行情。
// 標題列（‹、股名、代號、鈴鐺）、大字的成交價與漲跌、今日走勢圖、最下面的換檔列（照自選股頁畫面上的順序、頭尾接起來；草稿 P10 起預設不顯示）、
// 在價格那一塊左右滑換檔、拖下層分頁列改高度、提醒左滑刪除與多選、K 線點現價框與鈴鐺畫線（草稿 P10）。
// 跑法：pnpm build:web 之後 node --test apps/web/e2e/phone-stock.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { formatPrice } from '@istock/sdk';
import { addToWatchlist, launchBrowser, pairedPage, simTrades, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  // 時鐘走快 30 倍：模擬行情只有伺服器開起來之後的分 K，今日走勢要幾分鐘才畫得出線
  server = await startServer({ instruments: 20, startAt: '09:30', extraArgs: ['--clock', 'fast', '--speed', '30'] });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block', colorScheme: 'dark' }));
  await addToWatchlist(page, symbols(5));
  await page.waitForFunction(() => document.querySelectorAll('.phone-list tbody tr').length === 5 && document.querySelector('.phone-list tbody tr .wl-price')?.getAttribute('data-value'), undefined, { timeout: 15_000 });
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const quote = () => page.locator('.phone-stock [data-panel="quote"]');
const symbolShown = () => quote().locator('.qt-symbol').textContent();
const listOrder = () => page.locator('.phone-list tbody tr').evaluateAll((trs) => trs.map((tr) => (tr as HTMLElement).dataset.instrument!.split(':')[1]));
async function open(symbol: string): Promise<void> {
  if (await page.locator('section.phone-list').isHidden()) await page.locator('.tabbar [data-tab="list"]').tap();
  await page.locator(`.phone-list tr[data-instrument="SIM:${symbol}"] .wl-c-name`).tap();
  await page.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
  await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, symbol);
}
/** 等這個元素的位置連續幾次都一樣（圖表的標籤跟著價格軸動）。 */
async function still(target: Locator): Promise<void> {
  let last = '';
  for (let same = 0, i = 0; same < 3 && i < 40; i++) {
    const box = JSON.stringify(await target.boundingBox());
    same = box === last ? same + 1 : 0;
    last = box;
    await page.waitForTimeout(100);
  }
}
/** 點上層或下層的分頁（已經是目前的就不動）。 */
async function tab(label: string): Promise<void> {
  const b = page.locator(`.phone-stock .pp-tab[data-tab="${label}"]`);
  if (await b.getAttribute('aria-selected') !== 'true') await b.tap();
  await page.waitForFunction((l) => document.querySelector(`.phone-stock .pp-tab[data-tab="${l}"]`)?.getAttribute('aria-selected') === 'true', label);
}

test('標題列：‹ 疊在股名左邊、代號、右邊的鈴鐺打開設提醒；成交價大字（小數小一號）、漲跌用三角形不寫 +／−', async () => {
  await open('A002');
  const back = (await page.locator('.phone-back').boundingBox())!;
  const name = (await quote().locator('.qt-name').boundingBox())!;
  assert.ok(back.x + back.width <= name.x + 1, '‹ 在股名左邊、不蓋到');
  assert.ok(Math.abs((back.y + back.height / 2) - (name.y + name.height / 2)) < 4, '和股名同一列');
  // 同一刻讀整段與小數（時鐘走得快，價格一直在變）
  const { text, dec } = await quote().locator('[data-testid="quote-last"]').evaluate((e) => ({ text: e.textContent ?? '', dec: e.querySelector('.qt-dec')?.textContent }));
  assert.match(text, /^\d+\.\d\d$/);
  assert.equal(dec, text.slice(text.indexOf('.')));
  const diff = await quote().locator('.qt-diff').textContent() ?? '';
  assert.doesNotMatch(diff, /[+−-]/, '漲跌點數不寫正負號');
  assert.ok(['up', 'down', 'flat'].includes(await quote().locator('.qt-diff').getAttribute('data-dir') ?? ''));
  assert.equal(await quote().locator('.qt-grid').isVisible(), false, '開高低那一格手機不列');
  await quote().locator('.qt-bell').tap();
  const dialog = page.locator('dialog.alert-editor');
  await dialog.waitFor({ state: 'visible' });
  assert.match(await dialog.locator('.ae-title').textContent() ?? '', /A002/);
  await dialog.locator('button', { hasText: '取消' }).click();
  await dialog.waitFor({ state: 'hidden' });
});

test('今日走勢圖：價格軸固定在漲停到跌停，只標漲停、昨收、跌停；整點寫 09～13；現價兩層圓圈', async () => {
  await tab('走勢');
  const chart = page.locator('.phone-stock [data-panel="intraday"]');
  await page.waitForFunction(() => (document.querySelector('.phone-stock .ic-line.up')?.getAttribute('points') ?? '').split(' ').length >= 2, undefined, { timeout: 10_000 });
  assert.match(await chart.locator('.ic-total').textContent() ?? '', /^總量 [\d,]+ 張$/);
  assert.deepEqual(await chart.locator('.ic-axis').allTextContents(), ['09', '10', '11', '12', '13']);
  const axis = await page.evaluate(() => ['up', 'ref', 'down'].map((k) => {
    const t = document.querySelector(`.phone-stock .ic-axis-price-${k}`) as SVGTextElement | null;
    return { text: t?.textContent ?? '', y: Number(t?.getAttribute('y')), shown: t !== null && !t.classList.contains('off') };
  }));
  assert.ok(axis.every((a) => a.shown && /^\d+\.\d\d$/.test(a.text)), `三個價格都標出來：${JSON.stringify(axis)}`);
  const [up, ref, down] = axis.map((a) => Number(a.text));
  assert.ok(up! > ref! && ref! > down!, '漲停 > 昨收 > 跌停');
  assert.ok(Math.abs(up! / ref! - 1.1) < 0.01 && Math.abs(down! / ref! - 0.9) < 0.01, '漲跌停約是昨收的 ±10%');
  assert.ok(axis[0]!.y < axis[1]!.y && axis[1]!.y < axis[2]!.y, '由上到下：漲停、昨收、跌停');
  assert.ok(axis[0]!.y >= 26, '漲停標籤不貼著上緣（使用者 2026-12-14）');
  assert.equal(await chart.locator('.ic-halo:not(.off)').count(), 1, '現價外圈');
  assert.equal(await chart.locator('.ic-dot').count(), 1, '現價內圈');
  assert.equal(await chart.locator('.ic-avg-label:not(.off)').count(), 0, '手機不寫均價字');
  assert.equal(await chart.locator('.ic-empty').isVisible(), false);
  const width = (await chart.locator('svg').boundingBox())!.width;
  assert.equal(Math.round(width), 390, '畫滿整個寬度');
});

test('換檔列：預設不顯示（草稿 P10）；設定頁打開後加高、左右是上一檔與下一檔（頭尾接起來），不寫第幾檔；點了換過去', async () => {
  assert.equal(await page.locator('.phone-switch').count(), 0, '預設不顯示');
  await page.locator('.tabbar [data-tab="settings"]').tap();
  const pref = page.locator('[data-testid="phone-switch-bar"]');
  await pref.waitFor({ state: 'visible' });
  assert.equal(await pref.isChecked(), false);
  await pref.check();
  await page.goBack();
  await page.locator('.phone-switch').waitFor({ state: 'visible' });
  const order = await listOrder();
  const i = order.indexOf('A002');
  const bar = page.locator('.phone-switch');
  assert.equal(await bar.locator('.ps-pos').count(), 0, '不寫第幾檔（使用者 2026-12-14）');
  assert.equal(Math.round((await bar.boundingBox())!.height), 60, '加高');
  const arrow = await bar.locator('.ps-next .ps-arrow').evaluate((el) => getComputedStyle(el).borderTopStyle);
  assert.equal(arrow, 'solid', '箭頭是有細框的按鈕樣子');
  await bar.locator('.ps-next').tap();
  await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, order[i + 1]!);
  await bar.locator('.ps-prev').tap();
  await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, 'A002');
  // 最後一檔的下一檔是第一檔
  await open(order.at(-1)!);
  await bar.locator('.ps-next').tap();
  await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, order[0]!);
});

test('換檔列照自選股頁畫面上的順序（排序中就是排過的）', async () => {
  await page.locator('.tabbar [data-tab="list"]').tap();
  await page.locator('section.phone-list').waitFor({ state: 'visible' });
  await page.locator('.wl-sort[data-sort="symbol"]').click();
  assert.equal(await page.locator('.wl-sort[data-sort="symbol"]').getAttribute('data-dir'), 'desc');
  const sorted = await listOrder();
  assert.deepEqual(sorted, ['A005', 'A004', 'A003', 'A002', 'A001']);
  await open('A004');
  assert.equal(await symbolShown(), 'A004');
  await page.locator('.phone-switch .ps-next').tap();
  await page.waitForFunction(() => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === 'A003');
});

test('五檔（P03-F 的樣子）：委買、委賣總量與比例條；五列買量、買價、賣價、賣量，量是從中線往外的細線', async () => {
  await open('A001');
  await tab('五檔');
  const book = page.locator('.phone-stock [data-panel="book"]');
  await page.waitForFunction(() => /^\d[\d,]*$/.test(document.querySelector('.phone-stock .bk-row.best .bk-bsize')?.textContent ?? ''), undefined, { timeout: 10_000 });
  assert.equal(await book.locator('.bk-row').count(), 5);
  assert.deepEqual(await book.locator('.bk-total-label').allTextContents(), ['委買', '委賣']);
  // 下面分幾次讀：先讓行情停住（時鐘走得快，五檔一直在變）
  await server.pause();
  try {
    await page.waitForTimeout(300);
    await checkBook(book);
  } finally {
    await server.resume();
  }
});

async function checkBook(book: Locator): Promise<void> {
  const sizes = (await book.locator('.bk-bsize').allTextContents()).map((t) => Number(t.replace(/,/g, '')));
  const total = Number((await book.locator('.bk-total').first().textContent() ?? '').replace(/,/g, ''));
  assert.equal(total, sizes.reduce((a, b) => a + b, 0), '委買總量是五檔加總（張）');
  // 量線：最大的那一檔最長
  const widths = await book.locator('.bk-bline').evaluateAll((els) => els.map((e) => (e as HTMLElement).getBoundingClientRect().width));
  const biggest = sizes.indexOf(Math.max(...sizes));
  assert.equal(Math.max(...widths), widths[biggest]);
  // 買量的線在中線左邊、賣量的在右邊
  const mid = 390 / 2;
  const bl = (await book.locator('.bk-bline').first().boundingBox())!;
  const al = (await book.locator('.bk-aline').first().boundingBox())!;
  assert.ok(bl.x + bl.width <= mid && al.x >= mid);
}

test('K 線：週期列是文字（目前的用重點色加底線），「均線」收在「更多」裡；K 棒照一般的寬度畫（個股頁藏著時建好的圖不會擠成一條線）；現價標在右邊的價格軸上；點那個框畫出、收起水平線', async () => {
  await tab('技術');
  const kline = page.locator('.phone-stock [data-panel="kline"]');
  assert.equal(await kline.locator('.kl-bar > button[aria-pressed="true"]').count(), 1);
  // 圖約 340px 寬、一根 K 棒一般 6px：看得到的範圍約 55 根；擠成一條線時是好幾百根
  const span = await kline.locator('[data-right-edge]').evaluate((e) => Number((e as HTMLElement).dataset.rightEdge) - Number((e as HTMLElement).dataset.leftEdge));
  assert.ok(span > 20 && span < 120, `看得到 ${span} 根`);
  // 「均線」不在週期列，收在「更多」的最下面：點了打開均線面板、「更多」收起來
  assert.equal(await kline.locator('.kl-lines-toggle').count(), 0);
  await kline.locator('.kl-more-toggle').tap();
  await kline.locator('.kl-more-lines').tap();
  await kline.locator('.kl-lines').waitFor({ state: 'visible' });
  assert.equal(await kline.locator('.kl-more').isVisible(), false);
  assert.match(await kline.locator('.kl-lines-title').textContent() ?? '', /的均線$/);
  await page.keyboard.press('Escape');
  await kline.locator('.kl-lines').waitFor({ state: 'hidden' });
  const tag = kline.locator('.kl-tag-last');
  await tag.waitFor({ state: 'visible', timeout: 10_000 });
  const last = await page.locator('.phone-stock [data-testid="quote-last"]').textContent();
  await page.waitForFunction(() => document.querySelector('.phone-stock .kl-tag-last')?.textContent === document.querySelector('.phone-stock [data-testid="quote-last"]')?.textContent);
  assert.ok(last);
  // 點框的時候先停住行情：框跟著現價上下移，點到一半移走會點到圖上
  await server.pause();
  try {
    // 點現價的框（草稿 P10）：畫出一條水平虛線、再點收起；開或關這台裝置記住。設提醒改從標題列的鈴鐺＋
    assert.match(await tag.getAttribute('aria-label') ?? '', /畫出橫線$/);
    // 圖剛畫好時價格軸還在貼合、框跟著上下移：等它停住再點（點偏了會點到圖上）
    await still(tag);
    await tag.tap();
    await page.waitForFunction(() => /收起橫線$/.test(document.querySelector('.phone-stock .kl-tag-last')?.getAttribute('aria-label') ?? ''));
    assert.equal(await page.locator('dialog.alert-editor').isVisible(), false, '不再打開設提醒的視窗');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('istock.kl.shown-lines') ?? '{}').last), true);
    await still(tag);
    await tag.tap();
    await page.waitForFunction(() => /畫出橫線$/.test(document.querySelector('.phone-stock .kl-tag-last')?.getAttribute('aria-label') ?? ''));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('istock.kl.shown-lines') ?? '{}').last), false);
    // 點右軸的空白處不設提醒（手機設提醒從標題列的鈴鐺）
    const box = (await kline.locator('.kl-chart').boundingBox())!;
    await page.touchscreen.tap(box.x + box.width - 12, box.y + 30);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('dialog.alert-editor').isVisible(), false, '點右軸不打開設提醒的視窗');
  } finally {
    await server.resume();
  }
});

test('這一檔的到價提醒：「＋ 新增」設一條，清單寫條件、還差多少 %、等待中；K 線上一條提醒線、軸上標價格；點一列打開那一條', async () => {
  await tab('提醒');
  const panel = page.locator('.phone-stock [data-panel="stock-alerts"]');
  assert.equal(await panel.locator('.sa-title').textContent(), '到價提醒');
  await panel.locator('.sa-add').tap();
  const dialog = page.locator('dialog.alert-editor');
  await dialog.waitFor({ state: 'visible' });
  assert.match(await dialog.locator('.ae-title').textContent() ?? '', /設提醒：A001/);
  // 價位設得很高（等著的）
  const last = Number(await page.locator('.phone-stock [data-testid="quote-last"]').getAttribute('data-value'));
  const far = (Math.round(last * 1.05 / 100) * 100) / 100;
  await dialog.locator('.ae-value').fill(far.toFixed(2));
  await dialog.locator('.ae-submit').click();
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog.alert-editor') as HTMLDialogElement;
    return !d.open || d.querySelector('.ae-submit')?.textContent === '完成';
  });
  if (await dialog.evaluate((d) => (d as HTMLDialogElement).open)) await dialog.locator('.ae-submit').click();
  await dialog.waitFor({ state: 'hidden' });
  const item = panel.locator('.sa-item').first();
  await item.waitFor({ state: 'visible' });
  assert.equal(await item.locator('.sa-cond').textContent(), `≥ ${far.toFixed(2)}`);
  assert.equal(await item.locator('.sa-state').textContent(), '等待中');
  assert.match(await item.locator('.sa-note').textContent() ?? '', /^還差 \+\d+\.\d\d%$/);
  // K 線上的提醒標籤（價格在圖的範圍外時藏起來，所以只看文字）
  await page.waitForFunction((t) => [...document.querySelectorAll('.phone-stock .kl-tag-alert')].some((e) => e.textContent === t), far.toFixed(2));
  await item.tap();
  await dialog.waitFor({ state: 'visible' });
  assert.match(await dialog.locator('.ae-title').textContent() ?? '', /改提醒：A001/);
  await dialog.locator('button', { hasText: '取消' }).click();
  await dialog.waitFor({ state: 'hidden' });
});

test('P10 K 線上等著的提醒是一個小鈴鐺：點了畫線、鈴鐺變實心、軸上出現價位框（點它改提醒），再點收起；開著的這台裝置記住', async () => {
  await tab('技術');
  const bell = page.locator('.phone-stock .kl-alert-bell').first();
  await bell.waitFor({ state: 'attached' });
  assert.equal(await bell.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('.phone-stock .kl-alert-edit').count(), 0, '不再有「改」');
  // 價位設在現價 +5%，可能在圖的範圍外（鈴鐺藏著）：直接送 click
  await bell.dispatchEvent('click');
  await page.waitForFunction(() => document.querySelector('.phone-stock .kl-alert-bell')?.getAttribute('aria-pressed') === 'true');
  const shown = await page.evaluate(() => JSON.parse(localStorage.getItem('istock.kl.shown-lines') ?? '{}').alerts as string[]);
  assert.equal(shown.length, 1);
  assert.equal(await page.locator('.phone-stock .kl-alert-bell svg').evaluate((e) => getComputedStyle(e).fill !== 'none'), true, '實心');
  await page.locator('.phone-stock .kl-alert-bell').first().dispatchEvent('click');
  await page.waitForFunction(() => document.querySelector('.phone-stock .kl-alert-bell')?.getAttribute('aria-pressed') === 'false');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('istock.kl.shown-lines') ?? '{}').alerts), []);
});

test('P10 提醒往左滑：露出「刪除」，點了先藏起來、底部「已刪除 1 條　復原」，復原就回來；「編輯」多選、底部「刪除（N）」', async () => {
  await tab('提醒');
  const panel = page.locator('.phone-stock [data-panel="stock-alerts"]');
  const row = panel.locator('.sa-list > li[data-alert]').first();
  await row.waitFor({ state: 'visible' });
  const id = await row.getAttribute('data-alert');
  const box = (await row.boundingBox())!;
  const y = box.y + box.height / 2;
  // 滑到一半放上第二根手指：那一列回原位（不卡在半開）
  const cdp = await context.newCDPSession(page);
  try {
    const x = box.x + box.width - 40;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    for (const dx of [15, 30, 45]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - dx, y, id: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x - 45, y, id: 1 }, { x: box.x + 60, y, id: 2 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  await page.waitForTimeout(300);
  assert.deepEqual(await row.evaluate((li) => [li.classList.contains('al-del-shown'), li.classList.contains('al-swiping'), (li as HTMLElement).style.getPropertyValue('--al-dx')]), [false, false, '0px'], '兩根手指：回原位');
  await swipe({ x: box.x + box.width - 40, y }, { x: box.x + box.width - 120, y }, 300);
  const del = row.locator('.al-swipe-del');
  await del.waitFor({ state: 'visible' });
  assert.equal(await del.textContent(), '刪除');
  assert.ok((await del.boundingBox())!.height < box.height, '小按鈕，不是整條色塊');
  await del.tap();
  const undo = panel.locator('.al-undo');
  await undo.waitFor({ state: 'visible' });
  assert.match(await undo.textContent() ?? '', /已刪除 1 條/);
  await page.waitForFunction((i) => !document.querySelector(`.phone-stock .sa-list > li[data-alert="${i}"]`), id);
  await undo.locator('.al-undo-btn').tap();
  await panel.locator(`.sa-list > li[data-alert="${id}"]`).waitFor({ state: 'visible' });
  assert.equal(await undo.isVisible(), false);
  // 多選
  await panel.locator('.al-edit-toggle').tap();
  assert.equal(await panel.locator('.al-edit-toggle').textContent(), '完成');
  const bar = panel.locator('.al-select-bar');
  await bar.waitFor({ state: 'visible' });
  assert.equal(await bar.locator('.al-select-delete').isDisabled(), true);
  await panel.locator(`.sa-list > li[data-alert="${id}"]`).tap();
  assert.equal(await page.locator('dialog.alert-editor').isVisible(), false, '編輯中點一列是勾選，不打開視窗');
  assert.equal(await bar.locator('.al-select-delete').textContent(), '刪除（1）');
  await bar.locator('.al-select-delete').tap();
  await undo.waitFor({ state: 'visible' });
  await undo.locator('.al-undo-btn').tap();
  await panel.locator(`.sa-list > li[data-alert="${id}"]`).waitFor({ state: 'visible' });
});

test('K 線：觸發過的提醒在那一根 K 棒上方標一個小鈴鐺；清單那一則變成已觸發', async () => {
  // 照 alerts.e2e 的做法：停住行情，設「漲到之後第一筆比現在高的成交」，再把時鐘跳過那一筆
  const id = 'SIM:A001';
  const panel = page.locator('.phone-stock [data-panel="stock-alerts"]');
  const dialog = page.locator('dialog.alert-editor');
  const isOpen = () => dialog.evaluate((d) => (d as HTMLDialogElement).open);
  assert.equal(await page.locator('.phone-stock .kl-bell:not([hidden])').count(), 0, '還沒觸發過，沒有鈴鐺');
  const paused = await server.pause();
  let next: { ts: number; price: number } | undefined;
  try {
    const counts = (t: { trial?: boolean; session?: string }) => !t.trial && (t.session ?? 'regular') === 'regular';
    // 時鐘走快 30 倍、這一檔不是每 15 秒都有成交：看停住前 10 分鐘的最高（CI 上 15 秒內沒成交過）
    const recent = simTrades(server.instruments, id, paused - 10 * 60_000_000, paused).filter(counts);
    assert.ok(recent.length > 0, '停住前 10 分鐘有成交');
    let ceiling = Math.max(...recent.map((t) => t.price));
    const later = simTrades(server.instruments, id, paused + 1, paused + 60 * 60_000_000).filter(counts);
    await panel.locator('.sa-add').tap();
    await dialog.waitFor({ state: 'visible' });
    for (let attempt = 0; ; attempt++) {
      next = later.find((t) => t.price > ceiling);
      assert.ok(next, `之後 60 分鐘裡有比 ${ceiling} 高的成交`);
      if (attempt === 0) assert.deepEqual(await dialog.locator('.ae-condition option').allTextContents(), ['成交價 ≤', '成交價 ≥', '跌幅 ≤ −%', '漲幅 ≥ %', '破當日低', '過當日高'], '手機照舊下拉選單，順序與寫法和電腦版一樣（草稿 P10）');
      await dialog.locator('.ae-condition').selectOption('price.gte');
      await dialog.locator('.ae-value').fill(formatPrice(next.price, 2));
      await dialog.locator('.ae-submit').click();
      await page.waitForFunction(() => {
        const d = document.querySelector('dialog.alert-editor') as HTMLDialogElement;
        const b = d.querySelector('.ae-submit')?.textContent;
        return !d.open || b === '完成' || b === '還是要設';
      });
      if (await isOpen() && await dialog.locator('.ae-submit').textContent() === '完成') await dialog.locator('.ae-submit').click();
      if (!await isOpen()) break;
      const shown = /現在已經是這個價位（([\d.]+)）/.exec(await dialog.locator('.ae-message').textContent() ?? '')?.[1];
      if (!shown || attempt >= 2) assert.fail('設提醒的視窗沒關');
      ceiling = Math.max(ceiling, Math.round(Number(shown) * 100));
    }
    await server.admin('sim.clock', { action: 'jump', ts: next.ts + 1_000_000 });
  } finally {
    await server.resume();
  }
  const text = formatPrice(next.price, 2);
  await page.waitForFunction((t) => [...document.querySelectorAll('.phone-stock .sa-item.triggered .sa-cond')].some((e) => e.textContent === `≥ ${t}`), text, { timeout: 20_000 });
  const bell = page.locator('.phone-stock .kl-bell:not([hidden])');
  await bell.first().waitFor({ state: 'visible', timeout: 10_000 });
  // 鈴鐺在圖裡、K 棒的上方（圖的上半）
  const chart = (await page.locator('.phone-stock [data-panel="kline"] .kl-chart').boundingBox())!;
  const box = (await bell.first().boundingBox())!;
  assert.ok(box.x >= chart.x && box.x + box.width <= chart.x + chart.width && box.y >= chart.y && box.y < chart.y + chart.height, '鈴鐺在圖裡');
});

/** 用一根手指在畫面上滑（CDP 的觸控事件，iPhone 13 的模擬開了觸控）。 */
async function swipe(from: { x: number; y: number }, to: { x: number; y: number }, ms = 200): Promise<void> {
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
    for (let i = 1; i <= 8; i++) {
      await page.waitForTimeout(ms / 8);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 }] });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}
const onList = () => page.locator('section.phone-list').isVisible();

test('個股頁從左邊緣往右滑回自選股：拖的時候畫面跟著手指走、底下露出自選股；拖一點點放開彈回去；上下捲不算', async () => {
  await open('A002');
  const box = (await quote().boundingBox())!;
  const y = box.y + box.height / 2;
  await swipe({ x: 20, y }, { x: 10, y: y + 150 });
  await swipe({ x: 20, y }, { x: 100, y }, 1500);
  await page.waitForTimeout(300);
  assert.equal(await onList(), false, '上下捲、慢慢拖一點點都還在個股頁');
  assert.equal(await symbolShown(), 'A002', '從邊緣起手的不換檔');
  // 拖到一半（還沒放開）：個股頁往右移、自選股頁露出來
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 20, y }] });
    for (const x of [40, 80, 120]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    await page.waitForFunction(() => /translate3d\(100px/.test(document.querySelector<HTMLElement>('section.phone-stock')!.style.transform));
    assert.equal(await onList(), true, '底下露出自選股頁');
    await page.waitForTimeout(1000);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  // 拖 100px、慢慢放開：彈回去
  await page.waitForFunction(() => document.querySelector<HTMLElement>('section.phone-stock')!.style.transform === '' && !document.querySelector('.board.phone')!.classList.contains('swiping'));
  assert.equal(await onList(), false, '彈回個股頁');
  // 快速一撥：滑出去、回自選股
  await swipe({ x: 20, y }, { x: 220, y: y + 10 });
  await page.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-list')!.hidden && document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
  assert.equal(await page.locator('section.phone-stock').evaluate((e) => (e as HTMLElement).style.transform), '', '回去之後位置歸零');
  // 慢慢拖過一半也算
  await open('A002');
  await swipe({ x: 20, y }, { x: 240, y }, 1500);
  await page.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-list')!.hidden);
});

test('P10 在價格那一塊左右滑換檔：往左是下一檔、往右是上一檔（自選股頁的順序、頭尾接起來）；拖的時候露出下一檔的股名；拖一點點彈回；第一次的提示換過一次就不再出現', async () => {
  await open('A002');
  const order = await listOrder();
  const i = order.indexOf('A002');
  const next = order[(i + 1) % order.length]!;
  const box = (await quote().boundingBox())!;
  const y = box.y + box.height / 2;
  // 拖到一半：露出下一檔，股名和自選股頁一樣
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y }] });
    for (const x of [280, 250, 220]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    const peek = page.locator('.phone-stock .ps-peek');
    await peek.waitFor({ state: 'visible' });
    assert.equal(await peek.getAttribute('data-side'), 'next');
    const name = await page.locator(`.phone-list tr[data-instrument="SIM:${next}"] .wl-c-name`).evaluate((td) => td.textContent ?? '');
    assert.ok(name.includes(await peek.locator('.ps-peek-name').textContent() ?? '?'), '露出的是下一檔');
    await page.waitForTimeout(1000);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  await page.waitForTimeout(400);
  assert.equal(await symbolShown(), 'A002', '拖 80px 慢慢放開：彈回去');
  assert.equal(await page.locator('.phone-stock .ps-hint').isVisible(), true, '還沒換過：提示還在');
  await swipe({ x: 300, y }, { x: 140, y });
  await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, next);
  assert.equal(await page.locator('.phone-stock .ps-hint').isVisible(), false, '換過一次：提示收起來');
  assert.equal(await page.evaluate(() => localStorage.getItem('istock.phone.swipe-hint')), '1');
  await page.waitForTimeout(400);
  await swipe({ x: 100, y }, { x: 260, y });
  await page.waitForTimeout(400);
  await page.waitForFunction(() => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === 'A002');
  assert.equal(await onList(), false, '中間往右滑是換上一檔，不是回自選股');
});

test('P10 按在價格上滑到一半價格跳了（按下的那段字被換掉）：照樣換檔，價格那一塊不會卡在半路', async () => {
  await open('A002');
  const order = await listOrder();
  const next = order[(order.indexOf('A002') + 1) % order.length]!;
  const last = page.locator('.phone-stock [data-testid="quote-last"]');
  const box = (await last.locator('.qt-dec').boundingBox())!;
  const y = box.y + box.height / 2, x0 = box.x + box.width / 2;
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 - 30, y }] });
    // 按下的節點被拿掉（舊版的報價每跳一次價就換一個；別的面板也可能這樣做）
    await last.evaluate((e) => e.replaceChildren(...[...e.childNodes].map((n) => n.cloneNode(true))));
    for (const dx of [80, 140, 200]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 - dx, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, next);
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.phone-stock').evaluate((e) => e.classList.contains('ps-switching')), false, '收好了');
  assert.equal(await page.locator('.phone-stock .ps-peek').isVisible(), false);
  // 雲端 Chromium 的模擬觸控：按下的節點被拿掉之後，下一個點擊會被吃掉（再點一次就正常；實機待驗，記在 backlog 的補測）。
  // 點一下頂端的空白處收掉，免得影響下一個測試
  await page.touchscreen.tap(195, 4);
  await page.waitForTimeout(200);
});

test('K 線：左右拖看歷史（不會回自選股）；手指在價格軸上上下滑不會把價格軸拉走，整頁也不捲（一個螢幕高）', async () => {
  await open('A001');
  await tab('技術');
  const kline = page.locator('.phone-stock [data-panel="kline"]');
  const chart = kline.locator('.kl-chart');
  // 2 分 K（K 棒夠多才拖得動）
  await kline.locator('.kl-bar > button', { hasText: /^2分$/ }).tap();
  await page.waitForFunction(() => Number(document.querySelector<HTMLElement>('.phone-stock [data-panel="kline"] .kl-chart')!.dataset.bars) > 15, undefined, { timeout: 15_000 });
  await chart.scrollIntoViewIfNeeded();
  const edge = () => chart.evaluate((e) => Number((e as HTMLElement).dataset.rightEdge));
  const before = await edge();
  const box = (await chart.boundingBox())!;
  const mid = { x: box.x + 60, y: box.y + box.height / 2 };
  await swipe(mid, { x: mid.x + 200, y: mid.y });
  await page.waitForTimeout(400);
  assert.equal(await onList(), false, '在 K 線上往右拖不回自選股');
  assert.ok(await edge() < before - 5, '拖到比較舊的 K 棒');
  // 價格軸上往上滑：K 線不動、整頁不捲、還在個股頁
  const stock = page.locator('section.phone-stock');
  const edgeBefore = await edge();
  const axis = { x: box.x + box.width - 15, y: box.y + box.height * 0.7 };
  await swipe(axis, { x: axis.x, y: axis.y - 150 });
  await page.waitForTimeout(400);
  assert.equal(await stock.evaluate((e) => e.scrollTop), 0, '整頁不捲');
  assert.equal(await edge(), edgeBefore, 'K 線沒有被拖動');
  assert.equal(await onList(), false);
});

test('K 線長按：出現十字線，左上角一塊寫那一根的時、開、高、低、收、量，下面「關閉」；輕點一下不出現', async () => {
  await open('A004'); // 換一檔：圖捲回最新（前一個測試把 A001 拖到舊的 K 棒）
  await tab('技術');
  const kline = page.locator('.phone-stock [data-panel="kline"]');
  const chart = kline.locator('.kl-chart');
  // 2 分 K（K 棒夠多）
  await kline.locator('.kl-bar > button', { hasText: /^2分$/ }).tap();
  await page.waitForFunction(() => Number(document.querySelector<HTMLElement>('.phone-stock [data-panel="kline"] .kl-chart')!.dataset.bars) > 15, undefined, { timeout: 15_000 });
  const box = (await chart.boundingBox())!;
  // 按在最新幾根 K 棒上（K 棒從右邊排過來，價格軸約 60px 寬）
  const at = { x: box.x + box.width - 80, y: box.y + box.height * 0.5 };
  const pressBox = kline.locator('[data-testid="kline-press"]');
  // 輕點一下
  await page.touchscreen.tap(at.x, at.y);
  await page.waitForTimeout(300);
  assert.equal(await pressBox.isVisible(), false, '輕點不出現');
  // 長按
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await page.waitForTimeout(800);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  await pressBox.waitFor({ state: 'visible' });
  assert.deepEqual(await pressBox.locator('dt').allTextContents(), ['時', '開', '高', '低', '收', '量']);
  const values = await pressBox.locator('dd').allTextContents();
  assert.match(values[0]!, /^\d\d:\d\d$/, '分 K 的「時」只寫時刻');
  for (const v of values.slice(1, 5)) assert.match(v, /^\d+\.\d\d$/);
  assert.match(values[5]!, /^[\d,]+$/);
  const inChart = (await pressBox.boundingBox())!;
  assert.ok(inChart.x < box.x + box.width / 2 && inChart.y < box.y + box.height / 2, '在左上角');
  await pressBox.locator('.kl-press-close').tap();
  await pressBox.waitFor({ state: 'hidden' });
  assert.equal(await onList(), false, '還在個股頁');
});

test('個股頁一個螢幕高：上層「走勢｜技術」、下層「提醒｜五檔｜分價」；選中的分頁只換顏色不加底線；放大圖示把一層變全版面、再點收回', async () => {
  await open('A003');
  const stock = page.locator('section.phone-stock');
  assert.ok(await stock.evaluate((e) => e.scrollHeight <= e.clientHeight + 1), '整頁不用捲');
  assert.deepEqual(await page.locator('.phone-stock .pp-upper .pp-tab').allTextContents(), ['走勢', '技術']);
  assert.deepEqual(await page.locator('.phone-stock .pp-lower .pp-tab').allTextContents(), ['提醒', '五檔', '分價']);
  await tab('走勢');
  await tab('分價');
  const on = page.locator('.phone-stock .pp-upper .pp-tab[aria-selected="true"]');
  const style = await on.evaluate((e) => { const c = getComputedStyle(e); return { line: c.textDecorationLine, border: c.borderBottomWidth, shadow: c.boxShadow }; });
  assert.deepEqual(style, { line: 'none', border: '0px', shadow: 'none' }, '選中的分頁不加底線');
  // 分價：一列一個價位，現價那一列標出來
  const pv = page.locator('.phone-stock [data-panel="price-volume"]');
  await pv.locator('.pvp-row').first().waitFor({ state: 'visible', timeout: 10_000 });
  assert.ok(await pv.locator('.pvp-row.cur').count() <= 1);
  const upperH = (await page.locator('.phone-stock .pp-upper').boundingBox())!.height;
  // 下層放大：上層只剩分頁列
  await page.locator('.phone-stock .pp-lower .pp-expand').tap();
  assert.equal(await page.locator('.phone-stock .pp-lower').getAttribute('class'), 'pp pp-lower pp-big');
  assert.ok((await page.locator('.phone-stock .pp-upper').boundingBox())!.height < upperH / 3, '上層收起來');
  assert.equal(await page.locator('.phone-stock [data-panel="intraday"]').isVisible(), false);
  assert.ok(await stock.evaluate((e) => e.scrollHeight <= e.clientHeight + 1), '放大後也不用捲');
  // 再點收回
  await page.locator('.phone-stock .pp-lower .pp-expand').tap();
  assert.equal(await page.locator('.phone-stock .pp-lower').getAttribute('class'), 'pp pp-lower');
  assert.equal(await page.locator('.phone-stock [data-panel="intraday"]').isVisible(), true);
  await tab('五檔');
});

test('逐筆：預設不顯示（個股頁完全沒有）；設定頁打開才出現在下層的「逐筆」分頁、重新打開還記得，關掉又拿掉', async () => {
  assert.equal(await page.locator('.phone-stock [data-panel="trades"]').count(), 0);
  await page.locator('.tabbar [data-tab="settings"]').tap();
  const box = page.locator('[data-testid="show-trades"]');
  await box.waitFor({ state: 'visible' });
  assert.equal(await box.isChecked(), false);
  await box.check();
  await page.goBack();
  await page.waitForFunction(() => document.querySelectorAll('.phone-stock [data-panel="trades"]').length === 1);
  // 在下層的「逐筆」分頁；選了之後重新打開 App 還是它（逐筆分頁是建好之後才加進來的）
  await tab('逐筆');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.phone-stock .pp-tab[data-tab="逐筆"]')?.getAttribute('aria-selected') === 'true', undefined, { timeout: 15_000 });
  await open('A001');
  await tab('五檔');
  await page.locator('.tabbar [data-tab="settings"]').tap();
  await box.uncheck();
  await page.goBack();
  await page.waitForFunction(() => document.querySelectorAll('.phone-stock [data-panel="trades"]').length === 0);
});

test('P10 拖下層的分頁列改上下兩層的高度：跟著手指、放開記住；在分頁列點兩下回預設', async () => {
  await open('A001');
  const upper = page.locator('.phone-stock .pp-upper');
  const bar = page.locator('.phone-stock .pp-lower .pp-tabs');
  const h0 = (await upper.boundingBox())!.height;
  const b = (await bar.boundingBox())!;
  const x = b.x + b.width - 30, y = b.y + b.height / 2;
  await swipe({ x, y }, { x, y: y + 50 }, 400);
  await page.waitForTimeout(200);
  const h1 = (await upper.boundingBox())!.height;
  assert.ok(Math.abs(h1 - (h0 + 50)) < 6, `上層從 ${h0} 變 ${h1}`);
  const split = await page.evaluate(() => JSON.parse(localStorage.getItem('istock.phone.panes') ?? '{}').split as number);
  assert.ok(split > 0 && split < 1);
  await bar.tap({ position: { x: b.width - 30, y: b.height / 2 } });
  await bar.tap({ position: { x: b.width - 30, y: b.height / 2 } });
  await page.waitForTimeout(200);
  assert.ok(Math.abs((await upper.boundingBox())!.height - h0) < 6, '點兩下回預設');
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
