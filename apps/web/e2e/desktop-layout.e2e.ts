// 網頁 App 的端對端測試：電腦版第 1 段「版面骨架與鎖定」（docs/tasks/desktop-layout.md 第 1 段的 DL-1-1～DL-1-5）。
// 1536×864（草稿 P07 的大小）、固定種子的模擬行情。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Page, Route } from 'playwright';
import { formatPrice } from '@istock/sdk';
import { addDesktopPanel, addToWatchlist, at, closeTab, launchBrowser, pairedPage, showTab, simTrades, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

const VIEW = { viewport: { width: 1536, height: 864 }, colorScheme: 'dark' as const };
const STORE = 'istock.layout.desktop'; // leak-ok: 版面的儲存名稱，不是金鑰

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({ startAt: '09:20' });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, VIEW));
  await addToWatchlist(page, symbols(5));
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const box = async (p: Page, type: string) => (await p.locator(`[data-panel="${type}"]`).first().boundingBox())!;
const near = (a: number, b: number, d = 4) => Math.abs(a - b) <= d;
/** 看得到的分頁標題列有幾條、各寫什麼。 */
const headers = (p: Page) => p.evaluate(() => [...document.querySelectorAll('.dv-tabs-and-actions-container')]
  .filter((h) => (h as HTMLElement).offsetParent !== null)
  .map((h) => [...h.querySelectorAll('.dv-tab')].map((t) => t.textContent ?? '')));
/** 左下那組分頁（今日走勢在的那一組）的標籤。 */
const tabsOf = async (p: Page) => (await headers(p)).find((h) => h.includes('今日走勢')) ?? [];
const stored = (p: Page) => p.evaluate((k) => localStorage.getItem(k), STORE);
const reload = async (p: Page) => {
  await p.reload();
  await p.locator('[data-panel="kline"] .kl-chart').waitFor({ timeout: 15_000 });
  await p.waitForTimeout(300);
};
/** 左欄和 K 線之間的分隔線：直的、x 在左欄的右緣。 */
async function sideSash(p: Page): Promise<{ x: number; y: number }> {
  const wl = await box(p, 'watchlist');
  const sashes = await p.evaluate(() => [...document.querySelectorAll('.dv-sash')].map((s) => { const r = s.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }));
  const s = sashes.find((r) => r.h > 300 && Math.abs(r.x + r.w / 2 - (wl.x + wl.width)) <= 6);
  assert.ok(s, `找到左欄右緣的分隔線（${JSON.stringify(sashes)}）`);
  return { x: s.x + s.w / 2, y: s.y + s.h / 2 };
}
/** 用滑鼠把一個分頁標籤拖到某一點；放開前回報有沒有亮出落點。 */
async function dragTab(p: Page, title: string, to: { x: number; y: number }): Promise<boolean> {
  const tab = (await p.locator('.dv-tab', { hasText: new RegExp(`^${title}$`) }).boundingBox())!;
  await p.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
  await p.mouse.down();
  await p.mouse.move(tab.x + tab.width / 2 + 30, tab.y + tab.height / 2 + 30, { steps: 5 });
  await p.mouse.move(to.x, to.y, { steps: 12 });
  await p.waitForTimeout(150);
  const shown = await p.evaluate(() => [...document.querySelectorAll('.dv-drop-target-selection, .dv-drop-target-anchor')]
    .some((e) => { const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4 && getComputedStyle(e).visibility !== 'hidden' && Number(getComputedStyle(e).opacity) > 0; }));
  await p.mouse.up();
  return shown;
}
/** 自選股那一列的成交價（獨立的來源：伺服器送到自選股的價格）。 */
const rowPrice = async (id: string) => Number((await page.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"] td:nth-child(3)`).textContent() ?? '').replace(/,/g, ''));

/** 設提醒的視窗：送出；伺服器回了提示（這台沒開通知）時按「完成」。 */
async function submitAlert(): Promise<void> {
  const editor = page.locator('dialog.alert-editor');
  await editor.locator('.ae-submit').click();
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog.alert-editor') as HTMLDialogElement;
    return !d.open || d.querySelector('.ae-submit')?.textContent === '完成' || d.querySelector('.ae-submit')?.textContent === '還是要設';
  });
  if (await editor.evaluate((d) => (d as HTMLDialogElement).open) && await editor.locator('.ae-submit').textContent() === '完成') await editor.locator('.ae-submit').click();
}

/** 觸發一則提醒（照 alerts.e2e.ts 的做法）：停住行情，用自選股的右鍵設「漲到之後第一筆比現在高的成交」，把時鐘跳過去；等上方出現「提醒 N」。 */
async function triggerAlert(id: string): Promise<void> {
  const editor = page.locator('dialog.alert-editor');
  const paused = await server.pause();
  try {
    const counts = (t: { trial?: boolean; session?: string }) => !t.trial && (t.session ?? 'regular') === 'regular';
    let ceiling = Math.max(...simTrades(server.instruments, id, Math.max(at('09:00:00'), paused - 15_000_000), paused).filter(counts).map((t) => t.price));
    const later = simTrades(server.instruments, id, paused + 1, paused + 60 * 60_000_000).filter(counts);
    await page.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"]`).click({ button: 'right' });
    await page.locator('.wl-menu .wl-menu-alert').click();
    await editor.waitFor({ state: 'visible' });
    let next: { ts: number; price: number } | undefined;
    for (let attempt = 0; ; attempt++) {
      next = later.find((t) => t.price > ceiling);
      assert.ok(next, `之後 60 分鐘裡有比 ${ceiling} 高的成交`);
      await editor.locator('.ae-value').fill(formatPrice(next.price, 2));
      await submitAlert();
      if (!await editor.evaluate((d) => (d as HTMLDialogElement).open)) break;
      const shown = /現在已經是這個價位（([\d.]+)）/.exec(await editor.locator('.ae-message').textContent() ?? '')?.[1];
      if (!shown || attempt >= 2) assert.fail('設提醒的視窗沒關');
      ceiling = Math.max(ceiling, Math.round(Number(shown) * 100));
    }
    await server.admin('sim.clock', { action: 'jump', ts: next.ts + 1_000_000 });
  } finally {
    await server.resume();
  }
  await page.locator('.alert-badge').waitFor({ state: 'visible', timeout: 15_000 });
}

test('DL-1-1 沒有存檔時打開 1536×864：左欄 256 上下兩塊、右邊 K 線；沒有分頁標題列與外框（只留左下那組分頁的標籤）', async () => {
  const [wl, intra, kl] = [await box(page, 'watchlist'), await box(page, 'intraday'), await box(page, 'kline')];
  assert.ok(near(wl.x, 0) && near(wl.width, 256), `自選股在左邊、寬 256（${wl.x}, ${wl.width}）`);
  assert.ok(near(intra.x, 0) && near(intra.width, 256), `今日走勢在左欄（${intra.x}, ${intra.width}）`);
  assert.ok(intra.y > wl.y + wl.height - 1, '今日走勢在自選股下面');
  assert.ok(wl.height > 250 && intra.height > 250, `上下兩塊都夠高（${wl.height}, ${intra.height}）`);
  assert.ok(near(kl.x, 256) && near(kl.x + kl.width, 1536), `K 線佔滿右邊（${kl.x}～${kl.x + kl.width}）`);
  assert.ok(near(kl.y, wl.y, 2) && near(kl.y + kl.height, 864, 2), `K 線從上到下（${kl.y}～${kl.y + kl.height}）`);
  assert.deepEqual(await headers(page), [['今日走勢', '五檔', '逐筆', '到價提醒']], '只有左下那組分頁的標籤');
  assert.equal(await page.locator('.dv-default-tab-action:visible').count(), 0, '沒有關閉的 ×');
  assert.equal(await page.locator('.add-panel').count(), 0, '鎖定時沒有加面板的選單');
  const lock = page.locator('.layout-lock');
  assert.equal(await lock.getAttribute('title'), '編輯版面');
  assert.equal(await lock.getAttribute('aria-pressed'), 'false');
  // 報價面板、群組 B 不在預設版面（看存檔：疊在後面的分頁沒有畫在畫面上）
  const saved = JSON.parse((await stored(page))!) as { v: number; dock: { panels: Record<string, { contentComponent: string; params?: { link?: string } }> } };
  assert.equal(saved.v, 2);
  const panels = Object.values(saved.dock.panels);
  assert.deepEqual(panels.map((x) => x.contentComponent).sort(), ['book', 'intraday', 'kline', 'stock-alerts', 'trades', 'watchlist']);
  assert.ok(panels.every((x) => x.params?.link === 'A'), '都在群組 A');
});

test('DL-1-2 鎖定時拖面板、關面板都沒有作用；拖分隔線改左欄寬度，重新整理後寬度還在', async () => {
  const kl = await box(page, 'kline');
  const shown = await dragTab(page, '五檔', { x: kl.x + kl.width - 30, y: kl.y + kl.height / 2 });
  assert.equal(shown, false, '鎖定時拖不出落點');
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '逐筆', '到價提醒'], '五檔還在左下那組');
  await page.locator('.dv-tab', { hasText: /^逐筆$/ }).hover();
  assert.equal(await page.locator('.dv-default-tab-action:visible').count(), 0, '滑過分頁也沒有 ×');
  // 鍵盤：點了分頁標籤（焦點在上面）按 Delete、Backspace，或用 Tab 走到分頁再按，都關不掉（審查 R1-M2）
  await showTab(page, '五檔');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await page.locator('.dv-tab', { hasText: /^逐筆$/ }).focus();
  await page.keyboard.press('Delete');
  await page.waitForTimeout(200);
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '逐筆', '到價提醒'], '鍵盤也關不掉');
  await showTab(page, '今日走勢');
  // 分隔線：鎖定時也能拖
  const sash = await sideSash(page);
  await page.mouse.move(sash.x, sash.y);
  await page.mouse.down();
  await page.mouse.move(sash.x + 64, sash.y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const widened = (await box(page, 'watchlist')).width;
  assert.ok(near(widened, 320, 6), `左欄拉寬到約 320（${widened}）`);
  await reload(page);
  assert.ok(near((await box(page, 'watchlist')).width, widened, 2), '重新整理後寬度還在');
  assert.deepEqual(await headers(page), [['今日走勢', '五檔', '逐筆', '到價提醒']], '重新整理後還是鎖定的');
});

test('DL-1-3 點鎖頭 → 把五檔拖到 K 線右邊，出現落點、放開後吸進去；再點鎖頭鎖回；重新整理後版面還在', async () => {
  const lock = page.locator('.layout-lock');
  await lock.click();
  assert.equal(await lock.getAttribute('aria-pressed'), 'true');
  assert.equal((await headers(page)).length, 3, '編輯版面：每塊都有分頁列');
  assert.ok(await page.locator('.add-panel').isVisible(), '編輯版面才有加面板的選單');
  const kl = await box(page, 'kline');
  const shown = await dragTab(page, '五檔', { x: kl.x + kl.width - 20, y: kl.y + kl.height / 2 });
  assert.equal(shown, true, '拖的時候亮出落點');
  await page.locator('[data-panel="book"]').waitFor();
  const [book, after] = [await box(page, 'book'), await box(page, 'kline')];
  assert.ok(book.x >= after.x + after.width - 2, `五檔吸到 K 線右邊（五檔 ${book.x}，K 線到 ${after.x + after.width}）`);
  assert.ok(near(book.x + book.width, 1536), '五檔貼齊右緣');
  assert.ok(near(book.y, after.y, 2) && near(book.height, after.height, 2), '和 K 線一樣高');
  assert.deepEqual(await tabsOf(page), ['今日走勢', '逐筆', '到價提醒'], '左下那組少了五檔');
  await lock.click();
  assert.equal(await lock.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(await headers(page), [['今日走勢', '逐筆', '到價提醒']], '鎖回去：只剩左下那組的標籤');
  await reload(page);
  const again = await box(page, 'book');
  assert.ok(near(again.x, book.x, 2) && near(again.width, book.width, 2), '重新整理後五檔還在 K 線右邊');
  // 編輯版面「＋ 面板」加的放在最右邊一欄（不蓋住正在用的那一塊）
  await addDesktopPanel(page, 'quote');
  const quote = await box(page, 'quote');
  assert.ok(near(quote.x + quote.width, 1536) && quote.x > (await box(page, 'book')).x, `加在最右邊（${quote.x}～${quote.x + quote.width}）`);
  // 編輯版面時鍵盤照樣關得掉（只有鎖定時擋）
  await lock.click();
  await page.locator('.dv-tab', { hasText: /^報價/ }).focus();
  await page.keyboard.press('Delete');
  await page.locator('[data-panel="quote"]').waitFor({ state: 'detached' });
  // 回到預設版面，給後面的測試用
  await page.click('.add-panel button:has-text("預設版面")');
  await lock.click();
  assert.deepEqual(await headers(page), [['今日走勢', '五檔', '逐筆', '到價提醒']]);
  assert.ok(near((await box(page, 'watchlist')).width, 256), '預設版面的左欄回到 256');
});

test('DL-1-4 有骨架版的舊存檔（含連動群組 B）：換成新的預設版面，不報錯；再重新整理不會又被換掉；比這一版新的存檔不覆蓋', async () => {
  const own = await pairedPage(browser, server, VIEW);
  try {
    const p = own.page;
    // 骨架版的存法：dockview 的 JSON 直接存、沒有版本欄；左邊報價 · B、右邊 K 線 · A
    const skeleton = {
      grid: { root: { type: 'branch', data: [
        { type: 'leaf', data: { views: ['quote-old-0'], activeView: 'quote-old-0', id: '1' }, size: 380 },
        { type: 'leaf', data: { views: ['kline-old-1'], activeView: 'kline-old-1', id: '2' }, size: 1156 },
      ], size: 824 }, width: 1536, height: 824, orientation: 'HORIZONTAL' },
      panels: {
        'quote-old-0': { id: 'quote-old-0', contentComponent: 'quote', params: { link: 'B' }, title: '報價 · B' },
        'kline-old-1': { id: 'kline-old-1', contentComponent: 'kline', params: { link: 'A' }, title: 'K 線圖 · A' },
      },
      activeGroup: '1',
    };
    await p.evaluate(([k, v]) => localStorage.setItem(k, v), [STORE, JSON.stringify(skeleton)] as const);
    await reload(p);
    assert.equal(await p.locator('[data-panel="quote"]').count(), 0, '舊的報價 · B 換掉了');
    assert.deepEqual(await headers(p), [['今日走勢', '五檔', '逐筆', '到價提醒']], '新的預設版面');
    assert.ok(near((await box(p, 'watchlist')).width, 256));
    const first = await stored(p);
    assert.equal((JSON.parse(first!) as { v: number }).v, 2, '存成新格式');
    await reload(p);
    assert.equal(await stored(p), first, '再重新整理不會又換一次（面板的代號都沒變）');
    // 新版存的（v 比這一版大）：這次用預設版面，那一份留著
    const newer = JSON.stringify({ v: 3, dock: { anything: true } });
    await p.evaluate(([k, v]) => localStorage.setItem(k, v), [STORE, newer] as const);
    await reload(p);
    assert.deepEqual(await headers(p), [['今日走勢', '五檔', '逐筆', '到價提醒']]);
    assert.equal(await stored(p), newer, '新版的存檔沒有被覆蓋');
    assert.deepEqual(own.errors, []);
  } finally {
    await own.context.close();
  }
});

test('DL-1-5 點自選股的另一檔：K 線、今日走勢、五檔、逐筆、這一檔的提醒都換到那一檔', async () => {
  /** 數字和那一檔的成交價差不到兩成：A001（約 500 多）和 A002（約 12）差很多，看得出是哪一檔。 */
  const sameLevel = (values: number[], price: number) => values.length > 0 && values.every((v) => Math.abs(v - price) / price < 0.2);
  const check = async (id: string) => {
    await page.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"]`).click();
    await page.waitForFunction((x) => new RegExp(`${x} .*，\\d+ 根$`).test(document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('aria-label') ?? ''), id, { timeout: 15_000 });
    const price = await rowPrice(id);
    assert.ok(price > 0, `${id} 有成交價`);
    await showTab(page, '今日走勢');
    await page.waitForFunction((p) => {
      const nums = [...document.querySelectorAll('[data-panel="intraday"] .ic-label:not(.ic-total):not(.off)')].map((t) => Number((t.textContent ?? '').replace(/,/g, ''))).filter((n) => n > 0);
      return nums.length > 0 && nums.every((n) => Math.abs(n - p) / p < 0.2);
    }, price, { timeout: 15_000 });
    await showTab(page, '五檔');
    await page.waitForFunction((p) => {
      const nums = [...document.querySelectorAll('[data-panel="book"] .bk-table tbody td:nth-child(2), [data-panel="book"] .bk-table tbody td:nth-child(3)')].map((t) => Number((t.textContent ?? '').replace(/,/g, ''))).filter((n) => n > 0);
      return nums.length > 0 && nums.every((n) => Math.abs(n - p) / p < 0.2);
    }, price, { timeout: 15_000 });
    await showTab(page, '逐筆');
    await page.locator('[data-panel="trades"] tbody tr[data-price]').first().waitFor({ timeout: 15_000 });
    const trades = (await page.locator('[data-panel="trades"] tbody tr[data-price]').evaluateAll((trs) => trs.map((tr) => Number(tr.getAttribute('data-price')) / 100)));  // data-price 是整數（模擬行情的股票小數兩位）
    assert.ok(sameLevel(trades, price), `${id} 的逐筆（${trades.slice(0, 3).join('、')}…，成交 ${price}）`);
    await showTab(page, '到價提醒');
    await page.locator('[data-panel="stock-alerts"] .sa-add').waitFor();
  };
  // 在 A001 設一則提醒：只在 A001 的「到價提醒」看得到
  await check('SIM:A001');
  await page.locator('[data-panel="stock-alerts"] .sa-add').click();
  const editor = page.locator('dialog.alert-editor');
  await editor.waitFor({ state: 'visible' });
  assert.match(await editor.locator('.ae-title').textContent() ?? '', /設提醒：A001/, '「＋ 新增」設的是 A001');
  // 價位設得很高（等著的，不會馬上到）
  await editor.locator('.ae-value').fill((Math.round(await rowPrice('SIM:A001') * 1.05)).toFixed(2));
  await editor.locator('.ae-submit').click();
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog.alert-editor') as HTMLDialogElement;
    return !d.open || d.querySelector('.ae-submit')?.textContent === '完成';
  });
  if (await editor.evaluate((d) => (d as HTMLDialogElement).open)) await editor.locator('.ae-submit').click();
  await page.locator('[data-panel="stock-alerts"] .sa-item').first().waitFor({ timeout: 10_000 });
  await check('SIM:A002');
  assert.equal(await page.locator('[data-panel="stock-alerts"] .sa-item').count(), 0, 'A002 沒有提醒');
  await check('SIM:A001');
  await page.locator('[data-panel="stock-alerts"] .sa-item').first().waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('[data-panel="stock-alerts"] .sa-item').count(), 1, '回到 A001 又看到那一則');
});

test('換股時前一檔晚到的今天 1 分 K 不畫進這一檔的今日走勢（審查 R1-M1：今日走勢等空檔才拿）', { timeout: 90_000 }, async () => {
  // 要有今天的 1 分 K：另開一台快轉 30 倍的伺服器，等幾檔各累積幾分鐘
  const fast = await startServer({ startAt: '09:20', extraArgs: ['--clock', 'fast', '--speed', '30'] });
  const own = await pairedPage(browser, fast, VIEW);
  try {
    const p = own.page;
    // 讓「瀏覽器空下來」由測試決定：hold 時排進佇列，flush 才跑（只影響這一頁）
    await p.addInitScript(() => {
      const w = window as unknown as { __idleHold: boolean; __idleFlush: () => void };
      const queue: IdleRequestCallback[] = [];
      const original = window.requestIdleCallback.bind(window);
      w.__idleHold = false;
      window.requestIdleCallback = (fn, options) => { if (w.__idleHold) { queue.push(fn); return -1; } return original(fn, options); };
      w.__idleFlush = () => { w.__idleHold = false; for (const fn of queue.splice(0)) fn({ didTimeout: false, timeRemaining: () => 0 }); };
    });
    await addToWatchlist(p, symbols(5));
    await reload(p);
    await p.waitForTimeout(6_000);
    const row = (id: string) => p.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${id}"]`);
    // 只讀看得到的標籤：圖空白（.blank）時標籤藏著，裡面的字還是上一次畫的，不算
    const labels = () => p.evaluate(() => (document.querySelector('[data-panel="intraday"] .ic-svg')?.classList.contains('blank') ? [] : [...document.querySelectorAll('[data-panel="intraday"] .ic-label:not(.ic-total):not(.off)')]
      .map((t) => Number((t.textContent ?? '').replace(/,/g, ''))).filter((n) => n > 0)));
    const atLevel = (price: number) => {
      if (document.querySelector('[data-panel="intraday"] .ic-svg')?.classList.contains('blank')) return false;
      const nums = [...document.querySelectorAll('[data-panel="intraday"] .ic-label:not(.ic-total):not(.off)')].map((t) => Number((t.textContent ?? '').replace(/,/g, ''))).filter((n) => n > 0);
      return nums.length > 0 && nums.every((n) => Math.abs(n - price) / price < 0.2);
    };
    /** 今日走勢已經照 A002 重畫過：空白，或是 A002 的價位（換股後上一檔的畫面最多留 0.25 秒才重畫，那不是混線）。 */
    const redrawn = (price: number) => {
      if (document.querySelector('[data-panel="intraday"] .ic-svg')?.classList.contains('blank')) return true;
      const nums = [...document.querySelectorAll('[data-panel="intraday"] .ic-label:not(.ic-total):not(.off)')].map((t) => Number((t.textContent ?? '').replace(/,/g, ''))).filter((n) => n > 0);
      return nums.length > 0 && nums.every((n) => Math.abs(n - price) / price < 0.2);
    };
    const a002 = Number((await row('A002').locator('td:nth-child(3)').textContent() ?? '').replace(/,/g, ''));
    const a004 = Number((await row('A004').locator('td:nth-child(3)').textContent() ?? '').replace(/,/g, ''));
    assert.ok(a002 > 0 && a004 > a002 * 1.5, `兩檔的價位差得夠多，看得出是哪一檔（A002 ${a002}、A004 ${a004}）`);
    const level = (nums: number[]) => nums.every((n) => Math.abs(n - a002) / a002 < 0.2);
    await row('A002').click();
    await p.waitForFunction(atLevel, a002, { timeout: 15_000 });
    // 行情往前走約 2 分鐘：A002 暫存的今天 1 分 K（60 秒內再看不重拿）停在剛才那一分鐘，A004 的比它新
    await p.waitForTimeout(4_000);
    // A004（這一頁還沒看過、沒有暫存）的今天 1 分 K 攔在路上；它送出之後換回 A002，A002 的拿資料排在空檔，這時才放行 A004 的
    const held: Route[] = [];
    await p.route((url) => url.pathname === '/api/bars' && url.searchParams.get('interval') === '1m' && url.searchParams.get('instrument') === 'SIM:A004', (route) => { held.push(route); });
    await row('A004').click();
    const deadline = Date.now() + 10_000;
    while (held.length === 0 && Date.now() < deadline) await p.waitForTimeout(50);
    assert.equal(held.length, 1, '今日走勢要了 A004 今天的 1 分 K');
    await p.evaluate(() => { (window as unknown as { __idleHold: boolean }).__idleHold = true; });
    await row('A002').click();
    await p.waitForFunction(redrawn, a002, { timeout: 5_000, polling: 'raf' });
    const response = await held[0]!.fetch();
    // 回應是二進位的：原封不動交回去（讀成文字再交回會壞掉，App 解不開就等於沒收到）
    assert.match((await response.body()).toString('latin1'), /"rows":[1-9]/, 'A004 今天有 1 分 K');
    await held[0]!.fulfill({ response });
    // 放行後的 0.6 秒內每 50 毫秒看一次（沒修之前，A004 的走勢會畫在 A002 的圖上約 0.4 秒）
    for (let k = 0; k < 12; k++) {
      await p.waitForTimeout(50);
      const now = await labels();
      assert.ok(level(now), `A004 晚到的不畫進 A002（第 ${k + 1} 次：${now.join('、')}）`);
    }
    await p.evaluate(() => { (window as unknown as { __idleFlush: () => void }).__idleFlush(); });
    await p.waitForFunction(atLevel, a002, { timeout: 15_000 });
    await p.waitForTimeout(500);
    const after = await labels();
    assert.ok(after.length > 0 && level(after), `拿到 A002 之後也沒有 A004 的（${after.join('、')}）`);
    assert.deepEqual(own.errors, []);
  } finally {
    await own.context.close();
    await fast.dispose();
  }
});

test('鎖定時點上方的「提醒 N」：全部提醒疊進左下那組（標籤「全部提醒」）；沒有那一組時加在最右邊一欄、鎖定時沒有分頁列', async () => {
  await triggerAlert('SIM:A003');
  await page.locator('.alert-badge').click();
  await page.locator('[data-panel="alerts"]').waitFor();
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '逐筆', '到價提醒', '全部提醒']);
  // 在編輯版面關掉「全部提醒」「到價提醒」，再觸發一次
  await closeTab(page, '全部提醒');
  await closeTab(page, '到價提醒');
  await triggerAlert('SIM:A004');
  await page.locator('.alert-badge').click();
  await page.locator('[data-panel="alerts"]').waitFor();
  const al = await box(page, 'alerts');
  assert.ok(near(al.x + al.width, 1536) && al.x > 1000, `加在最右邊一欄（${al.x}～${al.x + al.width}）`);
  assert.deepEqual(await headers(page), [['今日走勢', '五檔', '逐筆']], '鎖定時新加的那一欄沒有分頁列');
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
