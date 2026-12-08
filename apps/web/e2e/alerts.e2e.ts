// 網頁 App 的端對端測試：第一批 4d 到價提醒的畫面（docs/tasks/first-release-batch1.md 第 4 段）。
// 設提醒的視窗（報價面板、自選股右鍵、手機長按）、提醒面板（清單、啟用、刪除、今天觸發的）、上方的提醒標記、
// 點通知打開個股頁（網址的 ?instrument= 與 service worker 送來的 open）。觸發用模擬行情：停住時鐘、用同一個種子算出之後的成交，
// 價位設在之後第一筆比現在高的成交上，再把時鐘跳過去。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addTicks, formatPrice, tickRule } from '@istock/sdk';
import { addToWatchlist, at, DESKTOP, launchBrowser, pairedPage, simTrades, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({ startAt: '10:00' });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  await addToWatchlist(page, symbols(3));
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const editor = () => page.locator('dialog.alert-editor');
const isOpen = () => editor().evaluate((d) => (d as HTMLDialogElement).open);
const alertsPanel = () => page.locator('[data-panel="alerts"]');
const items = () => alertsPanel().locator('.al-list .al-item');
const quoteSymbol = (link: string) => page.locator(`[data-panel="quote"][data-link="${link}"] .qt-symbol`).textContent();

async function waitQuote(link: string, symbol: string): Promise<void> {
  await page.waitForFunction(([l, s]) => document.querySelector(`[data-panel="quote"][data-link="${l}"] .qt-symbol`)?.textContent === s, [link, symbol] as const, { timeout: 15_000 });
}

/** 打開預設版面裡和群組 B 報價疊在一起的提醒面板。 */
async function showAlertsTab(): Promise<void> {
  await page.locator('.dv-tab', { hasText: '到價提醒' }).click();
  await alertsPanel().locator('.al-head').waitFor({ state: 'visible' });
}

/** 送出；伺服器回了提示（這台沒開通知）時按「完成」。 */
async function submit(): Promise<void> {
  await editor().locator('.ae-submit').click();
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog.alert-editor') as HTMLDialogElement;
    return !d.open || d.querySelector('.ae-submit')?.textContent === '完成' || d.querySelector('.ae-submit')?.textContent === '還是要設' || d.querySelector('.ae-message[data-tone="warn"]');
  });
  if (await isOpen() && await editor().locator('.ae-submit').textContent() === '完成') await editor().locator('.ae-submit').click();
}

test('報價面板的「設提醒」：預設填目前的成交價，＋ − 一次一檔；現在已經到了的先問「還要設嗎」；設好的出現在提醒面板', async () => {
  await waitQuote('A', 'A001');
  const last = Number(await page.locator('[data-panel="quote"][data-link="A"] [data-testid="quote-last"]').getAttribute('data-value'));
  assert.ok(last > 0);
  await page.locator('[data-panel="quote"][data-link="A"] .qt-alert').click();
  await editor().waitFor({ state: 'visible' });
  assert.match(await editor().locator('.ae-title').textContent() ?? '', /設提醒：A001/);
  const value = editor().locator('.ae-value');
  const shown = await value.inputValue();
  // 成交價變得很快：預設值是打開那一刻的成交價，和剛剛讀到的差不了幾檔
  assert.ok(Math.abs(Number(shown) * 100 - last) <= last * 0.02, `${shown} 和 ${last}`);
  await value.fill(formatPrice(last, 2));
  const rule = tickRule('tw-stock');
  const below = addTicks(rule, last, -1);
  await editor().locator('.ae-step[aria-label="多一檔"]').click();
  assert.equal(await value.inputValue(), formatPrice(addTicks(rule, last, 1), 2), '照升降單位加一檔');
  await editor().locator('.ae-step[aria-label="少一檔"]').click();
  await editor().locator('.ae-step[aria-label="少一檔"]').click();
  assert.equal(await value.inputValue(), formatPrice(below, 2));
  // ≥ 比現在低的價位：已經到了，先問
  await editor().locator('.ae-submit').click();
  await editor().locator('.ae-submit', { hasText: '還是要設' }).waitFor();
  assert.match(await editor().locator('.ae-message').textContent() ?? '', /現在已經是這個價位/);
  await editor().locator('.ae-submit').click();
  // 這台沒開通知：伺服器的提示寫在視窗裡，按「完成」才關
  await editor().locator('.ae-submit', { hasText: '完成' }).waitFor();
  assert.match(await editor().locator('.ae-message').textContent() ?? '', /還沒有一台裝置開啟通知/);
  await editor().locator('.ae-submit').click();
  await editor().waitFor({ state: 'hidden' });
  await showAlertsTab();
  await items().first().waitFor();
  assert.equal(await items().count(), 1);
  assert.match(await items().first().textContent() ?? '', new RegExp(`A001.*漲到 ${formatPrice(below, 2).replace('.', '\\.')}.*已經在線上`));
  assert.equal(await page.locator('.alert-badge').count(), 0, '還沒有觸發');
});

test('自選股的列按右鍵：選單的「設提醒」打開那一檔的視窗；漲跌幅換算今天的價位', async () => {
  await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A002"]').click({ button: 'right' });
  await page.locator('.wl-menu').waitFor({ state: 'visible' });
  await page.locator('.wl-menu [role=menuitem]').click();
  await editor().waitFor({ state: 'visible' });
  assert.match(await editor().locator('.ae-title').textContent() ?? '', /設提醒：A002/);
  await editor().locator('.ae-condition').selectOption('change.lte');
  assert.equal(await editor().locator('.ae-value').inputValue(), '3');
  assert.match(await editor().locator('.ae-derived').textContent() ?? '', /今天的價位約 \d+\.\d\d/);
  await editor().locator('.ae-daily').check();
  await submit();
  await editor().waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === 2);
  const text = await items().nth(1).textContent() ?? '';
  assert.match(text, /A002.*跌幅到 −3%（\d+\.\d\d）.*每天/);
});

test('提醒面板：取消啟用寫「停用」、修改打開同一個視窗、刪除要按兩次', async () => {
  const second = items().nth(1);
  await second.locator('.al-toggle input').uncheck();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-item.off').length === 1);
  assert.match(await items().nth(1).locator('.al-status').textContent() ?? '', /停用/);
  await items().nth(1).locator('.al-edit').click();
  await editor().waitFor({ state: 'visible' });
  assert.match(await editor().locator('.ae-title').textContent() ?? '', /改提醒：A002/);
  assert.match(await editor().locator('.ae-message').textContent() ?? '', /停用中/);
  await editor().locator('button', { hasText: '取消' }).click();
  await editor().waitFor({ state: 'hidden' });
  const remove = items().nth(1).locator('.al-delete');
  await remove.click();
  assert.equal(await remove.textContent(), '確定刪除');
  assert.equal(await items().count(), 2, '按一次還沒刪');
  await remove.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === 1);
});

test('觸發：今天觸發的出現在面板，上方出現「提醒 1」，點了打開提醒面板、標記消失；別的頁面也看得到標記', async () => {
  const id = 'SIM:A003';
  const paused = await server.pause();
  try {
    const counts = (t: { trial?: boolean; session?: string }) => !t.trial && (t.session ?? 'regular') === 'regular';
    const before = simTrades(server.instruments, id, at('09:00:00'), paused).filter(counts);
    const last = before.at(-1)!.price;
    const next = simTrades(server.instruments, id, paused + 1, paused + 30 * 60_000_000).filter(counts).find((t) => t.price > last);
    assert.ok(next, '之後 30 分鐘裡有比現在高的成交');
    await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A003"]').click({ button: 'right' });
    await page.locator('.wl-menu [role=menuitem]').click();
    await editor().waitFor({ state: 'visible' });
    await editor().locator('.ae-value').fill(formatPrice(next.price, 2));
    await submit();
    await editor().waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === 2);
    // 換到別的頁面等：標記在上方，哪一頁都看得到
    await page.locator('.nav a[href="#/settings"]').click();
    await server.admin('sim.clock', { action: 'jump', ts: next.ts + 1_000_000 });
  } finally {
    await server.resume();
  }
  await page.locator('.alert-badge').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await page.locator('.alert-badge').textContent(), '提醒 1');
  await page.locator('.alert-badge').click();
  assert.equal(await page.evaluate(() => location.hash), '#/');
  await alertsPanel().locator('.al-events .al-event').first().waitFor({ state: 'visible' });
  assert.match(await alertsPanel().locator('.al-title').first().textContent() ?? '', /今天觸發的（1）/);
  assert.match(await alertsPanel().locator('.al-events').textContent() ?? '', /A003.*漲到/);
  assert.equal(await page.locator('.alert-badge').count(), 0, '點過就算看過了');
  // 一次性的提醒觸發後停用
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="alerts"] .al-item')].some((li) => li.textContent?.includes('A003') && li.classList.contains('off')));
});

test('點通知打開個股頁：網址帶 ?instrument= 打開的切到那一檔、網址拿掉參數；App 開著時 service worker 送的 open 也一樣', async () => {
  await page.goto('/?instrument=SIM:A005');
  await waitQuote('A', 'A005');
  assert.equal(await page.evaluate(() => location.search), '');
  // 群組 B 的報價和提醒面板疊在一起：切回報價那一頁，記下 B 現在是哪一檔
  await page.locator('.dv-tab', { hasText: '報價 · B' }).click();
  const b = await quoteSymbol('B');
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await worker.evaluate(async () => {
    const list = await (self as unknown as { clients: { matchAll(o: object): Promise<{ postMessage(m: unknown): void }[]> } }).clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) c.postMessage({ type: 'open', url: '/?instrument=SIM:A007' });
  });
  await waitQuote('A', 'A007');
  assert.equal(await quoteSymbol('B'), b, '群組 B 不動');
  // 不認得的代號：不動
  await page.goto('/?instrument=SIM:ZZZZ');
  await page.waitForSelector('[data-panel="quote"][data-link="A"] .qt-symbol');
  await page.waitForFunction(() => location.search === '');
  assert.deepEqual(errors, []);
});

test('手機：長按自選股的列跳出選單（不切到個股頁），設好的在第三頁的提醒面板；上方的標記點了滑到提醒那一頁', async () => {
  const phone = await pairedPage(browser, server, { ...devices['iPhone 13'] });
  try {
    const p = phone.page;
    const row = p.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]');
    await row.waitFor();
    const box = (await row.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    // 手指按住 0.6 秒再放開（用 Pointer Events：iPhone 的長按不送 contextmenu）
    await row.evaluate((tr, pos) => {
      tr.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 7, button: 0, clientX: pos.x, clientY: pos.y, isPrimary: true }));
    }, { x, y });
    await p.waitForTimeout(600);
    await p.locator('.wl-menu').waitFor({ state: 'visible' });
    await row.evaluate((tr, pos) => {
      tr.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 7, button: 0, clientX: pos.x, clientY: pos.y, isPrimary: true }));
    }, { x, y });
    const stockLeft = await p.locator('.phone-stock').evaluate((el) => el.getBoundingClientRect().left);
    assert.ok(stockLeft > 0, '放開這一下不算點一下：還在自選股那一頁');
    await p.locator('.wl-menu [role=menuitem]').click();
    const dialog = p.locator('dialog.alert-editor');
    await dialog.waitFor({ state: 'visible' });
    assert.match(await dialog.locator('.ae-title').textContent() ?? '', /設提醒：A001/);
    await dialog.locator('button', { hasText: '取消' }).click();
    await dialog.waitFor({ state: 'hidden' });
    // 剛配對的裝置把之前的紀錄當成看過了：改成都沒看過、重新載入，上方出現桌面那台觸發的那一則
    assert.equal(await p.locator('.alert-badge').count(), 0, '剛配對的不顯示舊的');
    await p.evaluate(() => localStorage.setItem('istock.alerts.seen', '0'));
    await p.reload();
    await p.locator('.alert-badge').waitFor({ state: 'visible', timeout: 15_000 });
    await p.locator('.alert-badge').click();
    // 提醒面板在第三頁，看得到桌面那台設的（同一份伺服器）
    await p.waitForFunction(() => Math.abs(document.querySelector('.phone-alerts')!.getBoundingClientRect().left) < 2);
    await p.locator('.phone-alerts .al-list .al-item').first().waitFor({ state: 'visible' });
    assert.ok(await p.locator('.phone-alerts .al-list .al-item').count() >= 2);
    assert.deepEqual(phone.errors, []);
  } finally {
    await phone.context.close();
  }
});
