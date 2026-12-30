// 網頁 App 的端對端測試：第一批 4d 到價提醒的畫面（docs/tasks/first-release-batch1.md 第 4 段）。
// 設提醒的視窗（報價面板、自選股右鍵、手機長按；改價位、換條件的種類、刪除）、提醒面板（清單、啟用、重新啟用已經到的、刪除、
// 最近觸發的）、上方的提醒標記（換日之後也看得到）、點通知打開個股頁（網址的 ?instrument= 與 service worker 送來的 open；
// 手機冷啟動時版面和清單誰先到都要滑到個股頁）。觸發用模擬行情：停住時鐘、用同一個種子算出之後的成交，
// 價位設在之後第一筆比現在高的成交上，再把時鐘跳過去。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addTicks, alignPrice, formatPrice, tickRule } from '@istock/sdk';
import { addDesktopPanel, addToWatchlist, alertTabCount, at, DESKTOP, launchBrowser, pairedPage, showTab, simTrades, startServer, symbols } from './harness.ts';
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
  // 報價 A、B 與全部提醒的面板不在預設版面（docs/tasks/desktop-layout.md 第 1 段）：在編輯版面加進來
  await addDesktopPanel(page, 'quote', 'A');
  await addDesktopPanel(page, 'quote', 'B');
  await addDesktopPanel(page, 'alerts', 'A');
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

/** 提醒面板（開頭加在最右邊一欄，一直看得到）。 */
async function showAlertsTab(): Promise<void> {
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

const rule = tickRule('tw-stock');
const escape = (text: string) => text.replace(/[.+()]/g, (c) => `\\${c}`);

test('報價面板的「設提醒」：預設填目前的成交價，＋ − 一次一檔；現在已經到了的先問「還要設嗎」；設好的出現在提醒面板；這台沒開通知有提示', async () => {
  await waitQuote('A', 'A001');
  // 停住行情：讀到的成交價到送出之間不會變（「已經到了」一定成立）
  await server.pause();
  try {
    await page.waitForTimeout(300);
    const last = Number(await page.locator('[data-panel="quote"][data-link="A"] [data-testid="quote-last"]').getAttribute('data-value'));
    assert.ok(last > 0);
    await page.locator('[data-panel="quote"][data-link="A"] .qt-alert').click();
    await editor().waitFor({ state: 'visible' });
    assert.match(await editor().locator('.ae-title').textContent() ?? '', /設提醒：A001/);
    const value = editor().locator('.ae-value');
    assert.equal(await value.inputValue(), formatPrice(last, 2), '預設是現在的成交價');
    await editor().locator('.ae-step[aria-label="多一檔"]').click();
    assert.equal(await value.inputValue(), formatPrice(addTicks(rule, last, 1), 2), '照升降單位加一檔');
    await editor().locator('.ae-step[aria-label="少一檔"]').click();
    await editor().locator('.ae-step[aria-label="少一檔"]').click();
    assert.equal(await value.inputValue(), formatPrice(addTicks(rule, last, -1), 2));
    // ≥ 比現在低很多的價位（之後的測試要用「一直是已經到了」的一條）：已經到了，先問
    const far = alignPrice(rule, Math.round(last * 0.9));
    await value.fill(formatPrice(far, 2));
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
    assert.match(await items().first().textContent() ?? '', new RegExp(`A001.*漲到 ${escape(formatPrice(far, 2))}.*價格已經到了`));
    assert.equal(await alertTabCount(page), '', '還沒有觸發');
    // 這台沒訂推播：面板提示到設定頁開
    assert.ok(await alertsPanel().locator('.al-hint').isVisible());
    assert.match(await alertsPanel().locator('.al-hint').textContent() ?? '', /還沒開啟通知/);
  } finally {
    await server.resume();
  }
});

test('破當日低（草稿 P10）：不用填價位（那一行藏起來），底下寫今天到現在的最低；設好的提醒面板寫「破當日低（最低）」，刪掉回到原本的', async () => {
  const count = await items().count();
  await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A003"]').click({ button: 'right' });
  await page.locator('.wl-menu .wl-menu-alert').click();
  await editor().waitFor({ state: 'visible' });
  await editor().locator('.ae-choices [data-condition="day.low"]').click();
  assert.equal(await editor().locator('.ae-value-row').isVisible(), false, '不用填價位');
  const low = /今天到現在的最低 (\d+\.\d\d)/.exec(await editor().locator('.ae-derived').textContent() ?? '')?.[1];
  assert.ok(low, await editor().locator('.ae-derived').textContent() ?? '');
  await submit();
  await editor().waitFor({ state: 'hidden' });
  const made = items().filter({ hasText: '破當日低' });
  await made.waitFor();
  assert.match(await made.textContent() ?? '', /A003.*破當日低（\d+\.\d\d）/);
  // 刪除按一次就藏起來、底部可以復原（草稿 P10）；等真的送出，後面的測試才不會看到它
  await made.locator('.al-delete').click();
  await page.waitForFunction((n) => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === n, count);
  await page.locator('[data-panel="alerts"] .al-undo').waitFor({ state: 'hidden', timeout: 15_000 });
});

test('自選股的列按右鍵：選單的「設提醒」打開那一檔的視窗；漲跌幅換算今天的價位', async () => {
  await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A002"]').click({ button: 'right' });
  await page.locator('.wl-menu').waitFor({ state: 'visible' });
  await page.locator('.wl-menu .wl-menu-alert').click();
  await editor().waitFor({ state: 'visible' });
  assert.match(await editor().locator('.ae-title').textContent() ?? '', /設提醒：A002/);
  // 電腦版：條件是一排按鈕，照這個順序與寫法（草稿 P10）；手機才是下拉選單
  assert.deepEqual(await editor().locator('.ae-choices button').allTextContents(), ['成交價 ≤', '成交價 ≥', '跌幅 ≤ −%', '漲幅 ≥ %', '破當日低', '過當日高']);
  assert.equal(await editor().locator('.ae-condition').count(), 0, '電腦版沒有下拉選單');
  await editor().locator('.ae-choices [data-condition="change.lte"]').click();
  assert.equal(await editor().locator('.ae-choices [aria-checked="true"]').textContent(), '跌幅 ≤ −%');
  assert.equal(await editor().locator('.ae-value').inputValue(), '3');
  assert.equal(await editor().locator('.ae-value').getAttribute('aria-label'), '漲跌幅（%）');
  assert.equal(await editor().locator('.ae-step').first().getAttribute('aria-label'), '少 0.5%');
  const derived = /今天的價位約 (\d+\.\d\d)/.exec(await editor().locator('.ae-derived').textContent() ?? '')?.[1];
  assert.ok(derived);
  await editor().locator('.ae-daily').check();
  await submit();
  await editor().waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === 2);
  const text = await items().nth(1).textContent() ?? '';
  // 視窗算的和伺服器算的是同一個價位
  assert.match(text, new RegExp(`A002.*跌幅到 −3%（${escape(derived)}）.*每天`));
});

/** 等提醒面板第 n 列的字符合。 */
async function waitItem(n: number, pattern: RegExp): Promise<void> {
  await page.waitForFunction(([i, source]) => new RegExp(source).test(document.querySelectorAll('[data-panel="alerts"] .al-list .al-item')[i]?.textContent ?? ''), [n, pattern.source] as const);
}

test('提醒面板：取消啟用寫「停用」；修改打開同一個視窗、改價位、換條件的種類；視窗裡的刪除要按兩次，面板的「刪除」不問、10 秒內可復原', async () => {
  const second = items().nth(1);
  await second.locator('.al-toggle input').uncheck();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-item.off').length === 1);
  assert.match(await items().nth(1).locator('.al-status').textContent() ?? '', /停用/);
  await items().nth(1).locator('.al-edit').click();
  await editor().waitFor({ state: 'visible' });
  assert.match(await editor().locator('.ae-title').textContent() ?? '', /改提醒：A002/);
  assert.match(await editor().locator('.ae-message').textContent() ?? '', /停用中/);
  // 改價位：儲存後重新啟用
  await editor().locator('.ae-value').fill('4');
  await submit();
  await editor().waitFor({ state: 'hidden' });
  await waitItem(1, /A002.*跌幅到 −4%/);
  assert.equal(await page.locator('[data-panel="alerts"] .al-item.off').count(), 0, '儲存後重新啟用');
  const before = await items().nth(1).getAttribute('data-alert');
  // 換條件的種類：設一條新的、刪掉舊的，清單還是兩條
  await items().nth(1).locator('.al-edit').click();
  await editor().waitFor({ state: 'visible' });
  await editor().locator('.ae-choices [data-condition="change.gte"]').click();
  await submit();
  await editor().waitFor({ state: 'hidden' });
  await waitItem(1, /A002.*漲幅到 \+3%/);
  assert.equal(await items().count(), 2);
  assert.notEqual(await items().nth(1).getAttribute('data-alert'), before);
  // 視窗裡的刪除：第一下變成「確定刪除」，取消就不刪
  await items().nth(1).locator('.al-edit').click();
  await editor().waitFor({ state: 'visible' });
  await editor().locator('.ae-delete').click();
  assert.equal(await editor().locator('.ae-delete').textContent(), '確定刪除');
  assert.equal(await isOpen(), true, '按一次還沒刪');
  await editor().locator('button', { hasText: '取消' }).click();
  await editor().waitFor({ state: 'hidden' });
  assert.equal(await items().count(), 2);
  // 面板的「刪除」（草稿 P10）：不再問「確定刪除」，先藏起來、底部「已刪除 1 條　復原」；復原就回來
  const undo = alertsPanel().locator('.al-undo');
  await items().nth(1).locator('.al-delete').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === 1);
  await undo.waitFor({ state: 'visible' });
  assert.match(await undo.textContent() ?? '', /已刪除 1 條/);
  await undo.locator('.al-undo-btn').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === 2);
  assert.equal(await undo.isVisible(), false);
  // 再刪一次、不復原：10 秒後真的送出去，提示收起來，那一條不再回來
  await items().nth(1).locator('.al-delete').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === 1);
  await undo.waitFor({ state: 'hidden', timeout: 15_000 });
  await page.waitForTimeout(500);
  assert.equal(await items().count(), 1);
});

test('提醒面板：重新啟用已經到了的提醒，打開視窗問「還要設嗎」，按了才啟用；沒改成時勾選框畫回原本的', async () => {
  const first = items().first();
  await first.locator('.al-toggle input').uncheck();
  await page.waitForFunction(() => document.querySelector('[data-panel="alerts"] .al-item')?.classList.contains('off'));
  // 用 click：伺服器拒絕之後勾選框會畫回未勾，check() 會以為沒勾上
  await items().first().locator('.al-toggle input').click();
  await editor().waitFor({ state: 'visible' });
  assert.match(await editor().locator('.ae-title').textContent() ?? '', /改提醒：A001/);
  assert.match(await alertsPanel().locator('.al-note').textContent() ?? '', /現在已經是這個價位/);
  assert.equal(await items().first().locator('.al-toggle input').isChecked(), false, '伺服器沒有改成：勾選框畫回停用');
  await editor().locator('.ae-submit').click();
  await editor().locator('.ae-submit', { hasText: '還是要設' }).waitFor();
  await editor().locator('.ae-submit').click();
  // 這台沒開通知：提示寫在視窗裡，按「完成」才關
  await editor().locator('.ae-submit', { hasText: '完成' }).waitFor();
  await editor().locator('.ae-submit').click();
  await editor().waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('[data-panel="alerts"] .al-item')?.classList.contains('off'));
  assert.equal(await items().first().locator('.al-toggle input').isChecked(), true);
});

/** 用自選股的右鍵設一條「漲到之後第一筆比現在高的成交」，停在 beforeJump 之後把時鐘跳過去觸發；回那一筆成交。 */
async function trigger(id: string, count: number, beforeJump: () => Promise<void> = async () => {}): Promise<{ ts: number; price: number }> {
  const paused = await server.pause();
  try {
    const counts = (t: { trial?: boolean; session?: string }) => !t.trial && (t.session ?? 'regular') === 'regular';
    // 價位要比伺服器手上的價格高，伺服器才會當成「還沒到」、等穿越才響。伺服器的價格不一定是算出來的最後一筆
    // （模擬行情一段一段送；CI 上偶發卡在「還是要設」）：先取最近 15 秒的最高，伺服器還是回「已經到了」就照它回的價格再往上找。
    const recent = simTrades(server.instruments, id, Math.max(at('09:00:00'), paused - 15_000_000), paused).filter(counts);
    assert.ok(recent.length > 0, '停住前 15 秒有成交');
    let ceiling = Math.max(...recent.map((t) => t.price));
    const later = simTrades(server.instruments, id, paused + 1, paused + 60 * 60_000_000).filter(counts);
    await page.locator(`[data-panel="watchlist"][data-link="A"] tr[data-instrument="${id}"]`).click({ button: 'right' });
    await page.locator('.wl-menu .wl-menu-alert').click();
    await editor().waitFor({ state: 'visible' });
    let next: { ts: number; price: number } | undefined;
    for (let attempt = 0; ; attempt++) {
      next = later.find((t) => t.price > ceiling);
      assert.ok(next, `之後 60 分鐘裡有比 ${ceiling} 高的成交`);
      await editor().locator('.ae-value').fill(formatPrice(next.price, 2));
      await submit();
      if (!await isOpen()) break;
      const message = await editor().locator('.ae-message').textContent() ?? '';
      const shown = /現在已經是這個價位（([\d.]+)）/.exec(message)?.[1];
      // 沒關掉、也不是「已經到了」：把視窗上的字寫進失敗的訊息
      if (!shown || attempt >= 2) assert.fail(`視窗沒關：${await editor().locator('.ae-submit').textContent()}／${message}`);
      ceiling = Math.max(ceiling, Math.round(Number(shown) * 100));
    }
    await page.waitForFunction((n) => document.querySelectorAll('[data-panel="alerts"] .al-list .al-item').length === n, count);
    await beforeJump();
    await server.admin('sim.clock', { action: 'jump', ts: next.ts + 1_000_000 });
    return next;
  } finally {
    await server.resume();
  }
}

test('觸發：最近觸發的出現在面板（成交的時間與價格）；左下「到價提醒」標籤寫 1，打開那一頁就算看過、數字消失（電腦版第 2 段，頂端不放鈴鐺）', async () => {
  // 換到設定頁等：回看盤時數字在標籤上
  const next = await trigger('SIM:A003', 2, () => page.locator('.topbar .settings-open').click());
  await page.locator('.topbar .brand').click();
  await page.waitForFunction(() => location.hash === '#/' || location.hash === '');
  await page.waitForFunction(() => document.querySelector('.dv-tab .dock-badge')?.textContent === '1', undefined, { timeout: 15_000 });
  assert.equal(await page.locator('.alert-badge').count(), 0, '頂端沒有提醒的標記');
  await alertsPanel().locator('.al-events .al-event').first().waitFor({ state: 'visible' });
  assert.equal(await alertsPanel().locator('.al-events .al-event').count(), 1);
  assert.match(await alertsPanel().locator('.al-events').textContent() ?? '', new RegExp(`^\\d\\d:\\d\\d:\\d\\dA003.*漲到 ${escape(formatPrice(next.price, 2))}成交 ${escape(formatPrice(next.price, 2))}`));
  await showTab(page, '到價提醒');
  await page.waitForFunction(() => !document.querySelector('.dv-tab .dock-badge'));
  await showTab(page, '今日走勢');
  // 一次性的提醒觸發後停用
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="alerts"] .al-item')].some((li) => li.textContent?.includes('A003') && li.classList.contains('off')));
});

test('點通知打開個股頁：網址帶 ?instrument= 打開的切到那一檔、網址拿掉參數；App 開著時 service worker 送的 open 也一樣', async () => {
  await page.goto('/?instrument=SIM:A005');
  await waitQuote('A', 'A005');
  assert.equal(await page.evaluate(() => location.search), '');
  // 記下群組 B 現在是哪一檔
  const b = await quoteSymbol('B');
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await worker.evaluate(async () => {
    const list = await (self as unknown as { clients: { matchAll(o: object): Promise<{ postMessage(m: unknown): void }[]> } }).clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) c.postMessage({ type: 'open', url: '/?instrument=SIM:A007' });
  });
  await waitQuote('A', 'A007');
  assert.equal(await quoteSymbol('B'), b, '群組 B 不動');
  // 不認得的代號：不動（還是 A007）
  await page.goto('/?instrument=SIM:ZZZZ');
  await waitQuote('A', 'A007');
  await page.waitForFunction(() => location.search === '');
  await page.waitForTimeout(300);
  assert.equal(await quoteSymbol('A'), 'A007');
  assert.deepEqual(errors, []);
});

test('手機：長按自選股的列跳出選單（不切到個股頁），設好的在提醒頁；底部快捷列的提醒數點了換到提醒頁', async () => {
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
    assert.equal(await p.locator('section.phone-stock').isHidden(), true, '放開這一下不算點一下：還在自選股那一頁');
    // 點選單外面（另一列）關掉選單：這一下不切到那一檔、不滑到個股頁
    const other = p.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A002"]');
    await other.tap({ position: { x: 5, y: 5 } });
    await p.locator('.wl-menu').waitFor({ state: 'hidden' });
    await p.waitForTimeout(200);
    assert.equal(await p.locator('section.phone-stock').isHidden(), true, '關選單的那一下不算點一下');
    // 按住之後手指移動超過 10 px（捲動）：不出選單
    await row.evaluate((tr, pos) => {
      tr.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 8, button: 0, clientX: pos.x, clientY: pos.y, isPrimary: true }));
      tr.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'touch', pointerId: 8, button: 0, clientX: pos.x, clientY: pos.y + 20, isPrimary: true }));
    }, { x, y });
    await p.waitForTimeout(700);
    assert.equal(await p.locator('.wl-menu').isVisible(), false, '移動了就不是長按');
    await row.evaluate((tr, pos) => {
      tr.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerType: 'touch', pointerId: 8, clientX: pos.x, clientY: pos.y + 20, isPrimary: true }));
    }, { x, y });
    // 再長按一次打開選單
    await row.evaluate((tr, pos) => {
      tr.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 9, button: 0, clientX: pos.x, clientY: pos.y, isPrimary: true }));
    }, { x, y });
    await p.locator('.wl-menu').waitFor({ state: 'visible' });
    await row.evaluate((tr, pos) => {
      tr.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 9, button: 0, clientX: pos.x, clientY: pos.y, isPrimary: true }));
    }, { x, y });
    await p.locator('.wl-menu .wl-menu-alert').click();
    const dialog = p.locator('dialog.alert-editor');
    await dialog.waitFor({ state: 'visible' });
    assert.match(await dialog.locator('.ae-title').textContent() ?? '', /設提醒：A001/);
    await dialog.locator('button', { hasText: '取消' }).click();
    await dialog.waitFor({ state: 'hidden' });
    // 剛配對的裝置把之前的紀錄當成看過了：改成都沒看過、重新載入，快捷列的提醒那一格寫出桌面那台觸發的幾則
    assert.equal(await p.locator('.tab-count').count(), 0, '剛配對的不顯示舊的');
    await p.evaluate(() => localStorage.setItem('istock.alerts.seen', '0'));
    await p.reload();
    await p.locator('.tab-count').waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await p.locator('.alert-badge').count(), 0, '手機上方沒有「提醒 N」，數字在快捷列');
    // 在設定頁點提醒那一格：先回看盤頁、看盤區顯示了才換到提醒頁
    await p.evaluate(() => { location.hash = '#/settings'; });
    await p.waitForFunction(() => getComputedStyle(document.querySelector('main.board')!).display === 'none');
    assert.equal(await p.locator('.tabbar [data-tab="settings"]').getAttribute('aria-current'), 'page');
    await p.locator('.tabbar [data-tab="alerts"]').tap();
    // 提醒頁看得到桌面那台設的（同一份伺服器）；看過了，數字拿掉
    await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-alerts')!.hidden);
    assert.equal(await p.locator('.tabbar [data-tab="alerts"]').getAttribute('aria-current'), 'page');
    await p.locator('.tab-count').waitFor({ state: 'detached' });
    await p.locator('.phone-alerts .al-list .al-item').first().waitFor({ state: 'visible' });
    assert.ok(await p.locator('.phone-alerts .al-list .al-item').count() >= 2);
    // 快捷列的「自選股」回自選股頁；一次只顯示一頁
    await p.locator('.tabbar [data-tab="list"]').tap();
    await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-list')!.hidden);
    assert.deepEqual(await p.locator('section.phone-page').evaluateAll((els) => els.map((el) => (el as HTMLElement).hidden)), [false, true, true]);
    // 在設定頁時看盤區藏起來（不疊在設定頁上）
    await p.evaluate(() => { location.hash = '#/settings'; });
    await p.waitForFunction(() => getComputedStyle(document.querySelector('main.board')!).display === 'none');
    assert.deepEqual(phone.errors, []);
  } finally {
    await phone.context.close();
  }
});

test('手機冷啟動點通知（/?instrument=）：版面比清單晚到、清單比版面晚到，都換到那一檔的個股頁', async () => {
  // 不用 service worker：每一個請求都經過 page.route，才能調先後
  for (const slow of ['**/assets/phone-*.js', '**/api/instruments*']) {
    const phone = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block' });
    try {
      const p = phone.page;
      await p.route(slow, async (route) => { await new Promise((r) => setTimeout(r, 800)); await route.continue(); });
      await p.goto('/?instrument=SIM:A004');
      await p.waitForFunction(() => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === 'A004', undefined, { timeout: 15_000 });
      await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden, undefined, { timeout: 5_000 });
      assert.equal(await p.evaluate(() => location.search), '', slow);
      assert.deepEqual(phone.errors, [], slow);
    } finally {
      await phone.context.close();
    }
  }
});

test('手機：App 開著時觸發，快捷列上方浮出提示（股票、條件、時間與現價）；左右滑掉就關閉，「查看」換到那一檔的個股頁', async () => {
  const phone = await pairedPage(browser, server, { ...devices['iPhone 13'] });
  try {
    const p = phone.page;
    await p.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A003"]').waitFor();
    await page.goto('/');
    await showAlertsTab();
    await items().first().waitFor(); // 清單還沒到就數會少算
    const toast = p.locator('.alert-toast');
    const settled = async () => {
      let last = -1;
      for (let same = 0; same < 4; await p.waitForTimeout(500)) {
        const n = await p.locator('.phone-alerts .al-events .al-event').count();
        same = n === last ? same + 1 : 0;
        last = n;
      }
    };
    assert.equal(await toast.isVisible(), false, '開 App 之前就有的觸發不跳');
    const first = await trigger('SIM:A003', await items().count() + 1);
    await toast.waitFor({ state: 'visible', timeout: 15_000 });
    // 時鐘跳過去時別的提醒也可能接著響（提示換成最新的那一則）：等提醒頁的紀錄 2 秒不再變多再看
    await settled();
    assert.match(await toast.locator('.at-cond').textContent() ?? '', new RegExp(`漲到.*${escape(formatPrice(first.price, 2))}`));
    assert.match(await toast.locator('.at-sub').textContent() ?? '', new RegExp(`^\\d\\d:\\d\\d:\\d\\d 觸發 · 現價 ${escape(formatPrice(first.price, 2))}`));
    // 名稱很長（美股的英文名）：省略名稱，代號與條件整個看得到
    await toast.locator('.at-name').evaluate((e) => { e.textContent = 'SAMPLE 500 ETF TRUST UNITS SERIES 1 AB'; e.nextElementSibling!.textContent = 'ABCD'; });
    assert.ok(await toast.locator('.at-cond').evaluate((e) => e.getBoundingClientRect().right <= e.parentElement!.getBoundingClientRect().right));
    // 手指往右滑 120 px：關閉
    const box = (await toast.boundingBox())!;
    const cdp = await phone.context.newCDPSession(p);
    const y = box.y + box.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 40, y }] });
    for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + 40 + i * 20, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await toast.waitFor({ state: 'hidden' });
    // 再觸發一次：按「查看」換到個股頁
    await trigger('SIM:A003', await items().count() + 1);
    await toast.waitFor({ state: 'visible', timeout: 15_000 });
    await settled();
    await toast.locator('.at-view').tap();
    await toast.waitFor({ state: 'hidden' });
    await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
    await p.waitForFunction(() => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === 'A003');
    assert.deepEqual(phone.errors, []);
    // 桌面那台把這幾則看過（下一個測試要從「沒有標記」開始）：打開左下的「到價提醒」
    await showTab(page, '到價提醒');
    await page.waitForFunction(() => !document.querySelector('.dv-tab .dock-badge'));
    await showTab(page, '今日走勢');
  } finally {
    await phone.context.close();
  }
});

test('換日之後才打開：左下「到價提醒」標籤寫著數字，面板列出前一天觸發的那一筆（寫日期），打開那一頁數字消失', async () => {
  await page.goto('/');
  await showAlertsTab();
  await items().first().waitFor(); // 清單還沒到就數會少算
  const count = await items().count();
  const next = await trigger('SIM:A002', count + 1);
  await page.waitForFunction(() => !!document.querySelector('.dv-tab .dock-badge'), undefined, { timeout: 15_000 });
  // 伺服器換到隔天的交易日（早上 8 點之後）
  await server.pause();
  try {
    await server.admin('sim.clock', { action: 'jump', ts: at('08:10:00', '2026-12-02') });
  } finally {
    await server.resume();
  }
  await showTab(page, '到價提醒');
  const row = alertsPanel().locator('.al-events .al-event', { hasText: 'A002' });
  await row.waitFor({ state: 'visible' });
  // 換日推到裝置之後，前一天的那一筆前面寫日期
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="alerts"] .al-events .al-event')].some((li) => /^12\/01 /.test(li.textContent ?? '') && li.textContent?.includes('A002')), undefined, { timeout: 15_000 });
  assert.match(await row.textContent() ?? '', new RegExp(`^12/01 \\d\\d:\\d\\d:\\d\\dA002.*成交 ${escape(formatPrice(next.price, 2))}`));
  // 數字在那一頁看得到之後的下一個畫面才消失（到價提醒模組先確認這一頁真的看得到，modules/alerts/src/stock.ts）。
  // 上面兩個等待在換日推播已經到了時當下就過，不等畫面：直接讀會讀到還沒消失的 1（CI 偶發失敗的原因）。等它消失。
  await page.waitForFunction(() => ![...document.querySelectorAll('.dv-tab')].some((t) => t.textContent?.includes('到價提醒') && t.querySelector('.dock-badge')), undefined, { timeout: 15_000 });
  assert.equal(await alertTabCount(page), '');
  await showTab(page, '今日走勢');
});
