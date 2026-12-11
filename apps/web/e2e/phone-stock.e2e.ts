// 手機的個股頁（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁）：iPhone 尺寸的 Chromium、模擬行情。
// 標題列（‹、股名、代號、鈴鐺）、大字的成交價與漲跌、今日走勢圖、最下面的換檔列（照自選股頁畫面上的順序、頭尾接起來）。
// 跑法：pnpm build:web 之後 node --test apps/web/e2e/phone-stock.e2e.ts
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

test('標題列：‹ 疊在股名左邊、代號、右邊的鈴鐺打開設提醒；成交價大字（小數小一號）、漲跌用三角形不寫 +／−', async () => {
  await open('A002');
  const back = (await page.locator('.phone-back').boundingBox())!;
  const name = (await quote().locator('.qt-name').boundingBox())!;
  assert.ok(back.x + back.width <= name.x + 1, '‹ 在股名左邊、不蓋到');
  assert.ok(Math.abs((back.y + back.height / 2) - (name.y + name.height / 2)) < 4, '和股名同一列');
  const last = quote().locator('[data-testid="quote-last"]');
  const text = await last.textContent() ?? '';
  assert.match(text, /^\d+\.\d\d$/);
  assert.equal(await last.locator('.qt-dec').textContent(), text.slice(text.indexOf('.')));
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

test('今日走勢圖：走勢線、右上角的總量、昨收的數字、9～13 點的時間軸', async () => {
  const chart = page.locator('.phone-stock [data-panel="intraday"]');
  await page.waitForFunction(() => (document.querySelector('.phone-stock .ic-line.up')?.getAttribute('points') ?? '').split(' ').length >= 2, undefined, { timeout: 10_000 });
  assert.match(await chart.locator('.ic-total').textContent() ?? '', /^總量 [\d,]+ 張$/);
  assert.deepEqual(await chart.locator('.ic-axis').allTextContents(), ['9', '10', '11', '12', '13']);
  const ref = await page.evaluate(() => {
    const labels = [...document.querySelectorAll('.phone-stock .ic-muted')].map((t) => t.textContent);
    return labels;
  });
  assert.ok(ref.some((t) => /^\d+\.\d\d$/.test(t ?? '')), '昨收的數字');
  assert.equal(await chart.locator('.ic-empty').isVisible(), false);
  const width = (await chart.locator('svg').boundingBox())!.width;
  assert.equal(Math.round(width), 390, '畫滿整個寬度');
});

test('換檔列：中間寫第幾檔、左右是上一檔與下一檔（頭尾接起來）；點了換過去', async () => {
  const order = await listOrder();
  const i = order.indexOf('A002');
  const bar = page.locator('.phone-switch');
  assert.equal(await bar.locator('.ps-pos').textContent(), `${i + 1}/${order.length}`);
  await bar.locator('.ps-next').tap();
  await page.waitForFunction((s) => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === s, order[i + 1]!);
  await page.waitForFunction((t) => document.querySelector('.phone-switch .ps-pos')?.textContent === t, `${i + 2}/${order.length}`);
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
  assert.equal(await page.locator('.phone-switch .ps-pos').textContent(), '3/5');
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
