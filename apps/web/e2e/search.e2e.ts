// 網頁 App 的端對端測試：第一批 3a 代號搜尋（docs/tasks/first-release-batch1.md）的 B1-3-2、B1-3-3，加上手機的點選與最近選過。
// 比對與排序本身（B1-3-1）在 apps/web/tests/search.test.ts；反應時間（B1-3-7）在 apps/web/e2e/search-measure.ts。
// 測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addDesktopPanel, addToWatchlist, DESKTOP, klineLabel, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  // 600 檔：B1-3-3 要把一個群組加滿 500 檔；A100、A200⋯是 ETF。
  server = await startServer({ instruments: 600, startAt: '10:00' });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  await addToWatchlist(page, symbols(3));
  // 報價 A、B 不在預設版面（docs/tasks/desktop-layout.md 第 1 段）：在編輯版面加進來
  await addDesktopPanel(page, 'quote', 'A');
  await addDesktopPanel(page, 'quote', 'B');
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const dialog = () => page.locator('dialog.palette');
const options = () => dialog().locator('[role=option]');
const quoteSymbol = (link: string) => page.locator(`[data-panel="quote"][data-link="${link}"] .qt-symbol`).textContent();
const isOpen = () => dialog().evaluate((d) => (d as HTMLDialogElement).open);
const rowsOf = () => page.locator('[data-panel="watchlist"][data-link="A"] tbody tr').evaluateAll((trs) => trs.map((tr) => tr.getAttribute('data-instrument')));

async function waitQuote(link: string, symbol: string): Promise<void> {
  await page.waitForFunction(([l, s]) => document.querySelector(`[data-panel="quote"][data-link="${l}"] .qt-symbol`)?.textContent === s, [link, symbol] as const, { timeout: 15_000 });
}

test('B1-3-2 Ctrl+K、⌘K 打開，Esc 關閉；再按一次 Ctrl+K 也關閉', async () => {
  assert.equal(await isOpen(), false);
  await page.keyboard.press('Control+k');
  await dialog().waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'pl-input', '焦點在搜尋框');
  await page.keyboard.press('Escape');
  await dialog().waitFor({ state: 'hidden' });
  await page.keyboard.press('Meta+k');
  await dialog().waitFor({ state: 'visible' });
  await page.keyboard.press('Control+k');
  await dialog().waitFor({ state: 'hidden' });
});

test('B1-3-2 選了之後同一個連動群組的面板都切到那一檔，另一個群組不動', async () => {
  await waitQuote('A', 'A001');
  const b = await quoteSymbol('B');
  await page.keyboard.press('Control+k');
  await page.keyboard.type('a005');
  await page.waitForFunction(() => document.querySelector('dialog.palette [role=option]')?.getAttribute('data-instrument') === 'SIM:A005');
  await page.keyboard.press('Enter');
  await dialog().waitFor({ state: 'hidden' });
  await waitQuote('A', 'A005');
  await page.waitForFunction(() => /SIM:A005 .*，\d+ 根$/.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
  assert.equal(await quoteSymbol('B'), b, '群組 B 不動');

  // 點過群組 B 的面板之後，選的是群組 B
  await page.locator('[data-panel="quote"][data-link="B"]').click();
  await page.keyboard.press('Control+k');
  await page.keyboard.type('A007');
  await page.waitForFunction(() => document.querySelector('dialog.palette [role=option]')?.getAttribute('data-instrument') === 'SIM:A007');
  assert.match(await dialog().locator('.pl-keys').textContent() ?? '', /連動群組 B/);
  await page.keyboard.press('Enter');
  await waitQuote('B', 'A007');
  assert.equal(await quoteSymbol('A'), 'A005', '群組 A 不動');
  assert.match(await klineLabel(page, 'A') ?? '', /SIM:A005 /);
});

test('上下鍵移動、還沒打字時列出最近選過的（新的在前）', async () => {
  await page.locator('[data-panel="quote"][data-link="A"]').click();
  await page.keyboard.press('Control+k');
  await dialog().waitFor({ state: 'visible' });
  assert.equal(await dialog().locator('.pl-caption').textContent(), '最近選過');
  assert.deepEqual(await options().evaluateAll((li) => li.map((x) => x.getAttribute('data-instrument'))), ['SIM:A007', 'SIM:A005']);
  // 「A01」：A010～A019，同一級照代號
  await page.keyboard.type('A01');
  await page.waitForFunction(() => document.querySelectorAll('dialog.palette [role=option]').length === 10);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assert.equal(await dialog().locator('[aria-selected=true]').getAttribute('data-instrument'), 'SIM:A012');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await waitQuote('A', 'A011');
});

test('打中文名稱也搜得到；找不到時寫出來；最多 20 筆', async () => {
  await page.keyboard.press('Control+k');
  await page.keyboard.insertText('二十');
  // 名稱包含「二十」的：模擬二十號～模擬二十九號、模擬一百二十號～⋯，超過 20 檔
  await page.waitForFunction(() => document.querySelectorAll('dialog.palette [role=option]').length === 20);
  assert.equal(await options().first().getAttribute('data-instrument'), 'SIM:A020');
  // 伺服器沒有跑清單留在它那裡的市場（美股）：打完當下就說找不到，不寫「搜尋中」，一次都不問伺服器
  const asked: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/search')) asked.push(r.url()); });
  assert.equal(await dialog().evaluate((d) => {
    const input = d.querySelector<HTMLInputElement>('.pl-input')!;
    input.value = '不存在的名稱';
    input.dispatchEvent(new Event('input'));
    return d.querySelector('.pl-caption')!.textContent;
  }), '找不到「不存在的名稱」');
  await dialog().locator('.pl-input').fill('不存在的名稱');
  await page.waitForFunction(() => document.querySelector('dialog.palette .pl-caption')?.textContent === '找不到「不存在的名稱」');
  assert.equal(await options().count(), 0);
  await page.waitForTimeout(300);
  assert.deepEqual(asked, []);
  await page.keyboard.press('Escape');
  await dialog().waitFor({ state: 'hidden' }); // 框裡有字時 Esc 也是關掉（不是只清掉字）
});

test('B1-3-3 Shift+Enter 加進自選股：加進選的群組；已經在裡面的不重複加、寫出來', async () => {
  await page.keyboard.press('Control+k');
  await page.keyboard.type('A050');
  await page.waitForFunction(() => document.querySelector('dialog.palette [role=option]')?.getAttribute('data-instrument') === 'SIM:A050');
  await page.keyboard.press('Shift+Enter');
  await page.waitForFunction(() => /已把 A050 .*加進「自選股」/.test(document.querySelector('dialog.palette .pl-note')?.textContent ?? ''));
  assert.equal(await isOpen(), true, '加進自選股之後指令列還開著');
  assert.deepEqual(await rowsOf(), ['SIM:A001', 'SIM:A002', 'SIM:A003', 'SIM:A050']);
  await page.keyboard.press('Shift+Enter');
  await page.waitForFunction(() => /A050 已經在「自選股」裡/.test(document.querySelector('dialog.palette .pl-note')?.textContent ?? ''));
  assert.deepEqual(await rowsOf(), ['SIM:A001', 'SIM:A002', 'SIM:A003', 'SIM:A050'], '沒有重複加');
  // 點 ＋ 一樣
  await dialog().locator('.pl-input').fill('A060');
  await page.waitForFunction(() => document.querySelector('dialog.palette [role=option]')?.getAttribute('data-instrument') === 'SIM:A060');
  await options().first().locator('.pl-add').click();
  await page.waitForFunction(() => document.querySelector('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A060"]') !== null);
  assert.equal(await isOpen(), true);
  await page.keyboard.press('Escape');
});

test('B1-3-3 群組滿了（500 檔）寫出原因', async () => {
  const have = (await rowsOf()).length;
  await addToWatchlist(page, symbols(500 - have, 101));
  assert.equal((await rowsOf()).length, 500);
  await page.keyboard.press('Control+k');
  await page.keyboard.type('A070');
  await page.waitForFunction(() => document.querySelector('dialog.palette [role=option]')?.getAttribute('data-instrument') === 'SIM:A070');
  await page.keyboard.press('Shift+Enter');
  await page.waitForFunction(() => /A070 「自選股」滿了/.test(document.querySelector('dialog.palette .pl-note')?.textContent ?? ''), null, { timeout: 15_000 });
  assert.equal((await rowsOf()).length, 500);
  await page.keyboard.press('Escape');
});

test('手機：群組列的編輯圖示進編輯、點上面的搜尋框打開，點那一列切過去、換到個股頁', async () => {
  const phone = await pairedPage(browser, server, { ...devices['iPhone 13'] });
  try {
    const p = phone.page;
    assert.equal(await p.locator('.search-open').count(), 0, '手機上方沒有搜尋鈕');
    // 編輯圖示先進編輯，上面那條搜尋框點了打開搜尋
    await p.locator('.wl-grow-edit').tap();
    await p.locator('.wl-grow-add').tap();
    await p.locator('dialog.palette').waitFor({ state: 'visible' });
    await p.locator('dialog.palette .pl-input').fill('A008');
    await p.waitForFunction(() => document.querySelector('dialog.palette [role=option]')?.getAttribute('data-instrument') === 'SIM:A008');
    assert.equal(await p.locator('dialog.palette .pl-keys').isVisible(), false, '手機不寫快捷鍵');
    await p.locator('dialog.palette [role=option] .pl-name').first().tap();
    await p.locator('dialog.palette').waitFor({ state: 'hidden' });
    await p.waitForFunction(() => document.querySelector('.phone-quote .qt-symbol')?.textContent === 'A008', null, { timeout: 15_000 });
    // 換到個股頁
    await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
    assert.equal(await p.locator('.wl-grow-editing').isHidden(), true, '換到個股頁就結束編輯');
    assert.deepEqual(phone.errors, []);
  } finally {
    await phone.context.close();
  }
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
