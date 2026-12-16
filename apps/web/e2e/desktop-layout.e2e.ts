// 網頁 App 的端對端測試：電腦版第 1 段「版面骨架與鎖定」、第 2 段「頂端一行與左下分頁」（docs/tasks/desktop-layout.md 的 DL-1-1～DL-1-5、DL-2-1～DL-2-4）。
// 1536×864（草稿 P07 的大小）、固定種子的模擬行情。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Page, Route } from 'playwright';
import { formatPrice } from '@istock/sdk';
import { addDesktopPanel, addToWatchlist, afterLayout, alertTabCount, at, closeTab, launchBrowser, pairedPage, showTab, simTrades, startServer, symbols, tabLocator } from './harness.ts';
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
/** 看得到的分頁標題列有幾條、各寫什麼（只看名字，不算旁邊的數字）。 */
const headers = (p: Page) => p.evaluate(() => [...document.querySelectorAll('.dv-tabs-and-actions-container')]
  .filter((h) => (h as HTMLElement).offsetParent !== null)
  .map((h) => [...h.querySelectorAll('.dv-tab .dv-default-tab-content')].map((t) => t.textContent ?? '')));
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
  // 剛按鎖頭進編輯版面時，版面下一個畫面才排好（harness 的 afterLayout）
  await afterLayout(p);
  const tab = (await tabLocator(p, title).boundingBox())!;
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

/** 觸發一則提醒（照 alerts.e2e.ts 的做法）：停住行情，用自選股的右鍵設「漲到之後第一筆比現在高的成交」，把時鐘跳過去；等左下「到價提醒」標籤出現數字。 */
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
  await page.waitForFunction(() => !!document.querySelector('.dv-tab .dock-badge'), undefined, { timeout: 15_000 });
}

test('DL-1-1 沒有存檔時打開 1536×864：左欄 256 上下兩塊、右邊 K 線；沒有分頁標題列與外框（只留左下那組分頁的標籤）', async () => {
  const [wl, intra, kl] = [await box(page, 'watchlist'), await box(page, 'intraday'), await box(page, 'kline')];
  assert.ok(near(wl.x, 0) && near(wl.width, 256), `自選股在左邊、寬 256（${wl.x}, ${wl.width}）`);
  assert.ok(near(intra.x, 0) && near(intra.width, 256), `今日走勢在左欄（${intra.x}, ${intra.width}）`);
  assert.ok(intra.y > wl.y + wl.height - 1, '今日走勢在自選股下面');
  assert.ok(wl.height > 250 && intra.height > 250, `上下兩塊都夠高（${wl.height}, ${intra.height}）`);
  assert.ok(near(kl.x, 256) && near(kl.x + kl.width, 1536), `K 線佔滿右邊（${kl.x}～${kl.x + kl.width}）`);
  assert.ok(near(kl.y, wl.y, 2) && near(kl.y + kl.height, 864, 2), `K 線從上到下（${kl.y}～${kl.y + kl.height}）`);
  assert.deepEqual(await headers(page), [['今日走勢', '五檔', '分價', '到價提醒']], '只有左下那組分頁的標籤');
  assert.equal(await page.locator('.dv-default-tab-action:visible').count(), 0, '沒有關閉的 ×');
  assert.equal(await page.locator('.add-panel').count(), 0, '鎖定時沒有加面板的選單');
  const lock = page.locator('.layout-lock');
  assert.equal(await lock.getAttribute('title'), '編輯版面');
  assert.equal(await lock.getAttribute('aria-pressed'), 'false');
  // 報價面板、群組 B 不在預設版面（看存檔：疊在後面的分頁沒有畫在畫面上）
  const saved = JSON.parse((await stored(page))!) as { v: number; dock: { panels: Record<string, { contentComponent: string; params?: { link?: string } }> } };
  assert.equal(saved.v, 3);
  const panels = Object.values(saved.dock.panels);
  assert.deepEqual(panels.map((x) => x.contentComponent).sort(), ['book', 'intraday', 'kline', 'price-volume', 'stock-alerts', 'watchlist']);
  assert.ok(panels.every((x) => x.params?.link === 'A'), '都在群組 A');
});

test('DL-1-2 鎖定時拖面板、關面板都沒有作用；拖分隔線改左欄寬度，重新整理後寬度還在', async () => {
  const kl = await box(page, 'kline');
  const shown = await dragTab(page, '五檔', { x: kl.x + kl.width - 30, y: kl.y + kl.height / 2 });
  assert.equal(shown, false, '鎖定時拖不出落點');
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '分價', '到價提醒'], '五檔還在左下那組');
  await tabLocator(page, '分價').hover();
  assert.equal(await page.locator('.dv-default-tab-action:visible').count(), 0, '滑過分頁也沒有 ×');
  // 鍵盤：點了分頁標籤（焦點在上面）按 Delete、Backspace，或用 Tab 走到分頁再按，都關不掉（審查 R1-M2）
  await showTab(page, '五檔');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await tabLocator(page, '分價').focus();
  await page.keyboard.press('Delete');
  await page.waitForTimeout(200);
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '分價', '到價提醒'], '鍵盤也關不掉');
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
  assert.deepEqual(await headers(page), [['今日走勢', '五檔', '分價', '到價提醒']], '重新整理後還是鎖定的');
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
  assert.deepEqual(await tabsOf(page), ['今日走勢', '分價', '到價提醒'], '左下那組少了五檔');
  await lock.click();
  assert.equal(await lock.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(await headers(page), [['今日走勢', '分價', '到價提醒']], '鎖回去：只剩左下那組的標籤');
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
  assert.deepEqual(await headers(page), [['今日走勢', '五檔', '分價', '到價提醒']]);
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
    assert.deepEqual(await headers(p), [['今日走勢', '五檔', '分價', '到價提醒']], '新的預設版面');
    assert.ok(near((await box(p, 'watchlist')).width, 256));
    const first = await stored(p);
    assert.equal((JSON.parse(first!) as { v: number }).v, 3, '存成新格式');
    await reload(p);
    assert.equal(await stored(p), first, '再重新整理不會又換一次（面板的代號都沒變）');
    // 新版存的（v 比這一版大）：這次用預設版面，那一份留著
    const newer = JSON.stringify({ v: 4, dock: { anything: true } });
    await p.evaluate(([k, v]) => localStorage.setItem(k, v), [STORE, newer] as const);
    await reload(p);
    assert.deepEqual(await headers(p), [['今日走勢', '五檔', '分價', '到價提醒']]);
    assert.equal(await stored(p), newer, '新版的存檔沒有被覆蓋');
    assert.deepEqual(own.errors, []);
  } finally {
    await own.context.close();
  }
});

test('草稿 P10：第 2 版的存檔（還沒有分價）照讀、左下那組補上分價，存成第 3 版；版面其他照存檔', async () => {
  const own = await pairedPage(browser, server, VIEW);
  try {
    const p = own.page;
    const saved = JSON.parse((await stored(p))!) as { v: number; dock: { grid: { root: unknown }; panels: Record<string, { contentComponent: string }> } };
    const pv = Object.keys(saved.dock.panels).find((k) => saved.dock.panels[k]!.contentComponent === 'price-volume')!;
    delete saved.dock.panels[pv];
    const walk = (node: { type: string; data: unknown }) => {
      if (node.type === 'leaf') {
        const leaf = node.data as { views: string[]; activeView?: string };
        leaf.views = leaf.views.filter((v) => v !== pv);
        if (leaf.activeView === pv && leaf.views[0]) leaf.activeView = leaf.views[0];
      } else for (const child of node.data as { type: string; data: unknown }[]) walk(child);
    };
    walk(saved.dock.grid.root as { type: string; data: unknown });
    saved.v = 2;
    await p.evaluate(([k, v]) => localStorage.setItem(k, v), [STORE, JSON.stringify(saved)] as const);
    await reload(p);
    assert.deepEqual(await headers(p), [['今日走勢', '五檔', '到價提醒', '分價']], '補上分價（加在那一組的最後）');
    assert.equal(await p.locator('.dv-tab.dv-active-tab', { hasText: '今日走勢' }).count(), 1, '正在看的那一頁不換');
    assert.equal((JSON.parse((await stored(p))!) as { v: number }).v, 3, '存成第 3 版');
    assert.deepEqual(own.errors, []);
  } finally {
    await own.context.close();
  }
});

test('草稿 P10：設定頁開了逐筆，左下那組分頁多一個「逐筆」、跟著換股；關掉就拿掉；編輯版面的「＋ 面板」也只在開著時列出逐筆', async () => {
  const addable = async () => { await page.locator('.layout-lock').click(); const v = await page.locator('select[aria-label="新增面板"] option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value)); await page.locator('.layout-lock').click(); return v; };
  assert.ok(!(await addable()).includes('trades'), '關著時不能加逐筆');
  await page.goto('/#/settings');
  await page.locator('[data-testid="show-trades"]').check();
  await page.goto('/#/');
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '分價', '到價提醒', '逐筆']);
  await showTab(page, '逐筆');
  await page.locator('[data-panel="trades"] tbody tr[data-price]').first().waitFor({ timeout: 15_000 });
  assert.ok((await addable()).includes('trades'), '開著時列出逐筆');
  await reload(page);
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '分價', '到價提醒', '逐筆'], '重新整理還在');
  await page.goto('/#/settings');
  await page.locator('[data-testid="show-trades"]').uncheck();
  await page.goto('/#/');
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '分價', '到價提醒'], '關掉就拿掉');
  assert.equal(await page.locator('[data-panel="trades"]').count(), 0);
  await showTab(page, '今日走勢');
});

test('DL-1-5 點自選股的另一檔：K 線、今日走勢、五檔、分價、這一檔的提醒都換到那一檔', async () => {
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
      const nums = [...document.querySelectorAll('[data-panel="book"] .bk-bprice, [data-panel="book"] .bk-aprice')].map((t) => Number((t.textContent ?? '').replace(/,/g, ''))).filter((n) => n > 0);
      return nums.length > 0 && nums.every((n) => Math.abs(n - p) / p < 0.2);
    }, price, { timeout: 15_000 });
    await showTab(page, '分價');
    await page.locator('[data-panel="price-volume"] .pvp-row').first().waitFor({ timeout: 15_000 });
    await page.waitForFunction((p) => {
      const nums = [...document.querySelectorAll('[data-panel="price-volume"] .pvp-row .pvp-price')].map((t) => Number((t.textContent ?? '').replace(/,/g, ''))).filter((n) => n > 0);
      return nums.length > 0 && nums.every((n) => Math.abs(n - p) / p < 0.2);
    }, price, { timeout: 15_000 });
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
  // 滑鼠移到那一則上：最右邊的狀態換成「刪除」鈕（使用者 2026-12-16）；點一次就刪、不問，底部可以復原
  const row = page.locator('[data-panel="stock-alerts"] .sa-list > li').first();
  const del = row.locator('.al-swipe-del');
  await page.mouse.move(0, 0);
  assert.equal(await del.count() ? await del.isVisible() : false, false, '滑鼠不在上面時沒有刪除鈕');
  await row.hover();
  await del.waitFor({ state: 'visible' });
  assert.equal(await row.locator('.sa-state').evaluate((e) => getComputedStyle(e).visibility), 'hidden', '狀態那一格讓給刪除鈕');
  const box = await del.boundingBox(), rowBox = await row.boundingBox();
  assert.ok(box && rowBox && box.x + box.width > rowBox.x + rowBox.width * 0.75, '刪除鈕在最右邊');
  await del.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="stock-alerts"] .sa-item').length === 0);
  assert.ok(await editor.evaluate((d) => !(d as HTMLDialogElement).open), '點刪除不打開設定視窗');
  const undo = page.locator('[data-panel="stock-alerts"] .al-undo:not([hidden])');
  assert.match(await undo.textContent() ?? '', /已刪除 1 條/);
  await undo.locator('.al-undo-btn').click();
  await page.locator('[data-panel="stock-alerts"] .sa-item').first().waitFor({ timeout: 10_000 });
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

test('DL-2-1 頂端一行由左到右：iStock、加權指數的位置、搜尋框、連線狀態與時間、設定齒輪、鎖頭（和草稿 P07 一樣）；Ctrl+K 打開搜尋；沒有提醒鈴鐺與舊的導覽', async () => {
  // 搜尋框預設藏起來（使用者 2026-12-14）：中間空著，Ctrl+K 照樣打開；設定頁打開後回到 P07 的樣子
  assert.equal(await page.locator('.topbar .search-open').count(), 0, '搜尋框預設不顯示');
  const lockBefore = (await page.locator('.topbar .layout-lock').boundingBox())!;
  assert.ok(near(lockBefore.x + lockBefore.width, 1536, 16), `藏起來時鎖頭照樣在最右邊（${lockBefore.x + lockBefore.width}）`);
  await page.keyboard.press('Control+k');
  await page.locator('dialog.palette[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog.palette[open]').waitFor({ state: 'detached' });
  await page.click('.topbar .settings-open');
  const toggle = page.locator('[data-testid="top-search"]');
  assert.equal(await toggle.isChecked(), false);
  await toggle.check();
  await page.goto(page.url().replace(/#.*$/, '#/'));
  await page.locator('.topbar .search-open').waitFor();
  await page.reload();
  await page.locator('.topbar .search-open').waitFor({ timeout: 15_000 });
  await page.locator('[data-panel="kline"] .kl-chart').waitFor({ timeout: 15_000 });
  const items = await page.evaluate(() => {
    const pick = (sel: string) => { const e = document.querySelector(`.topbar ${sel}`); if (!e) return null; const r = e.getBoundingClientRect(); return { sel, x: r.x, right: r.right, y: r.y, h: r.height }; };
    return ['.brand', '.dt-index', '.search-open', '.status', '.settings-open', '.layout-lock'].map(pick);
  });
  assert.ok(items.every(Boolean), `每一項都在（${JSON.stringify(items)}）`);
  const xs = items.map((i) => i!.x);
  assert.deepEqual([...xs].sort((a, b) => a - b), xs, `由左到右的順序（${xs.join('、')}）`);
  const search = items[2]!;
  assert.ok(near((search.x + search.right) / 2, 768, 8), `搜尋框在正中間（${search.x}～${search.right}）`);
  assert.ok(near(items[5]!.right, 1536, 16), `鎖頭在最右邊（${items[5]!.right}）`);
  assert.equal(await page.locator('.topbar .brand-mark').count(), 1, 'iStock 前面有圖示');
  assert.match(await page.locator('.topbar .status .pt-text').textContent() ?? '', /^(即時連線|休市|還沒有今天的成交)$/);
  assert.match(await page.locator('.topbar .status .pt-clock').textContent() ?? '', /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/, '日期加時間，不寫星期（草稿 P10）');
  assert.equal(await page.locator('.topbar .nav, .topbar .alert-badge, .topbar .add-panel').count(), 0, '沒有看盤、效能紀錄、關於、提醒 N、加面板');
  const top = (await page.locator('.topbar').boundingBox())!;
  assert.ok(top.height <= 44, `頂端一行只有一行（高 ${top.height}）`);
  await page.locator('.topbar .search-open').click();
  await page.locator('dialog.palette[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog.palette[open]').waitFor({ state: 'detached' });
  // 關回去（後面的測試照預設）
  await page.evaluate(() => localStorage.setItem('istock.desktop.search', '0'));
});

test('DL-2-3 觸發一則提醒：左下「到價提醒」標籤的數字加一、浮出提示；打開那個分頁後數字歸零；頂端沒有鈴鐺', async () => {
  await showTab(page, '今日走勢');
  const before = Number(await alertTabCount(page) || 0);
  await triggerAlert('SIM:A003');
  assert.equal(Number(await alertTabCount(page)), before + 1, '標籤的數字加一');
  await page.locator('.alert-toast-desk').waitFor({ state: 'visible', timeout: 15_000 });
  assert.match(await page.locator('.alert-toast-desk .at-title').textContent() ?? '', /漲到/);
  assert.equal(await page.locator('.topbar .alert-badge, .topbar [aria-label*="提醒"]').count(), 0, '頂端沒有鈴鐺');
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '分價', '到價提醒'], '鎖定時不會多出「全部提醒」那一頁');
  // 左欄最窄（200 px，1180 寬的 iPad 預設）時，四個標籤加數字都看得到，不會收進「∨」（第 1 輪 M2）
  const before200 = (await box(page, 'watchlist')).width;
  const sash = await sideSash(page);
  await page.mouse.move(sash.x, sash.y);
  await page.mouse.down();
  await page.mouse.move(sash.x - (before200 - 200), sash.y, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  assert.ok(near((await box(page, 'watchlist')).width, 200, 3), `左欄拉到 200（${(await box(page, 'watchlist')).width}）`);
  assert.deepEqual(await tabsOf(page), ['今日走勢', '五檔', '分價', '到價提醒'], '200 px 四個標籤都在');
  const hit = await page.evaluate(() => {
    const b = document.querySelector('.dv-tab .dock-badge')!.getBoundingClientRect();
    return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.classList.contains('dock-badge') ?? false;
  });
  assert.ok(hit, '200 px 時標籤旁的數字看得到');
  assert.equal(await page.locator('.dv-tabs-overflow-dropdown-default:visible').count(), 0, '沒有收進「∨」');
  const back = await sideSash(page);
  await page.mouse.move(back.x, back.y);
  await page.mouse.down();
  await page.mouse.move(back.x + (before200 - 200), back.y, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  await showTab(page, '到價提醒');
  await page.waitForFunction(() => !document.querySelector('.dv-tab .dock-badge'));
  // 這一頁本來就開著時新觸發的：照樣寫數字（人可能不在螢幕前）；在這一頁裡點一下才算看過（第 1 輪 M3）
  await triggerAlert('SIM:A004');
  await page.waitForTimeout(500);
  assert.equal(await alertTabCount(page), '1', '開著的時候新觸發的照樣寫數字');
  await page.locator('[data-panel="stock-alerts"] .sa-head').click();
  await page.waitForFunction(() => !document.querySelector('.dv-tab .dock-badge'));
  // 全部提醒收在「到價提醒」那一頁下面，展開才看到
  await page.locator('[data-panel="stock-alerts"] .sa-all > summary').click();
  await page.locator('[data-panel="stock-alerts"] .sa-all .al-events .al-event', { hasText: 'A003' }).first().waitFor();
  // 提示的「查看」：換到那一檔、切到「到價提醒」那一頁
  await showTab(page, '今日走勢');
  await page.locator('.alert-toast-desk .at-view').click();
  await page.locator('.alert-toast-desk').waitFor({ state: 'hidden' });
  await page.locator('[data-panel="stock-alerts"]').waitFor({ state: 'visible' });
  await page.waitForFunction(() => new RegExp('A004 .*，\\d+ 根$').test(document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('aria-label') ?? ''), undefined, { timeout: 15_000 });
  // 那一頁開著時按提示的「查看」：數字也消失（第 2 輪 R2-M1）
  await triggerAlert('SIM:A005');
  await page.waitForTimeout(500);
  assert.equal(await alertTabCount(page), '1', '開著的時候新觸發的照樣寫數字（第二次）');
  await page.locator('.alert-toast-desk .at-view').click();
  await page.waitForFunction(() => !document.querySelector('.dv-tab .dock-badge'));
  // 在那一頁裡按鍵也算看過（第 2 輪 S3）
  await triggerAlert('SIM:A003');
  await page.waitForTimeout(500);
  assert.equal(await alertTabCount(page), '1', '開著的時候新觸發的照樣寫數字（第三次）');
  await page.locator('[data-panel="stock-alerts"] .sa-all > summary').focus();
  await page.keyboard.press('Shift');
  await page.waitForFunction(() => !document.querySelector('.dv-tab .dock-badge'));
  await showTab(page, '今日走勢');
});

test('DL-2-4 效能紀錄與關於從設定頁進得去；頂端的齒輪打開設定頁', async () => {
  await page.locator('.topbar .settings-open').click();
  await page.waitForFunction(() => location.hash === '#/settings');
  await page.locator('.settings-more a', { hasText: '效能紀錄' }).click();
  await page.waitForFunction(() => location.hash === '#/perf');
  assert.equal(await page.locator('.topbar .settings-open').getAttribute('aria-current'), 'page');
  await page.goto('/#/settings');
  await page.locator('.settings-more a', { hasText: '關於' }).click();
  await page.waitForFunction(() => location.hash === '#/about');
  await page.locator('.topbar .brand').click();
  await page.waitForFunction(() => location.hash === '#/');
  await page.locator('[data-panel="kline"] .kl-chart').waitFor();
});

test('第 2 段技術債：視窗變寬變窄時左欄保持使用者設的寬度，多的少的都給 K 線', async () => {
  await page.setViewportSize({ width: 1536, height: 864 });
  await page.waitForTimeout(300);
  const wl = (await box(page, 'watchlist')).width;
  for (const width of [1920, 1280, 1100, 1536]) {
    await page.setViewportSize({ width, height: 864 });
    await page.waitForTimeout(300);
    const [w, kl] = [await box(page, 'watchlist'), await box(page, 'kline')];
    assert.ok(near(w.width, wl, 2), `寬 ${width}：左欄還是 ${wl}（${w.width}）`);
    assert.ok(near(kl.x + kl.width, width, 2), `寬 ${width}：K 線佔滿右邊（到 ${kl.x + kl.width}）`);
  }
  // 重新整理（照存檔排）在不同寬度打開也一樣
  await page.setViewportSize({ width: 1280, height: 800 });
  await reload(page);
  assert.ok(near((await box(page, 'watchlist')).width, wl, 2), '換寬度打開：左欄寬度照存的');
  // 在設定頁縮放視窗（看盤區藏著）再回來：左欄沒被擠到最小。在設定頁停一下（藏起來之後一個畫面內又回來的是已知的限制）
  await page.goto('/#/settings');
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 1536, height: 864 });
  await page.waitForTimeout(200);
  await page.goto('/#/');
  await page.waitForTimeout(300);
  assert.ok(near((await box(page, 'watchlist')).width, wl, 2), `在設定頁縮放視窗：左欄寬度不變（${(await box(page, 'watchlist')).width}，原本 ${wl}）`);
  // 在設定頁重新整理（看盤區藏著時讀存檔）再回看盤：左欄寬、上下的分法照存的（第 1 輪 M1）
  const tall = (await box(page, 'watchlist')).height;
  await page.goto('/#/settings');
  await page.reload();
  await page.locator('.settings-more').waitFor();
  await page.locator('.topbar .brand').click();
  await page.locator('[data-panel="kline"] .kl-chart').waitFor();
  await page.waitForTimeout(300);
  const after = await box(page, 'watchlist');
  assert.ok(near(after.width, wl, 2) && near(after.height, tall, 2), `在設定頁重新整理：自選股 ${after.width}×${after.height}，原本 ${wl}×${tall}`);
});

test('第 2 段技術債：820 px 以下進編輯版面，頂端一行不折行、鎖頭留在右上角', async () => {
  for (const width of [1536, 820, 760]) {
    await page.setViewportSize({ width, height: 700 });
    await page.waitForTimeout(200);
    const lock = page.locator('.layout-lock');
    const locked = (await lock.boundingBox())!;
    await lock.click();
    const open = (await lock.boundingBox())!;
    assert.ok(near(open.x, locked.x, 1) && near(open.y, locked.y, 1), `寬 ${width}：鎖頭沒跳位（${locked.x},${locked.y} → ${open.x},${open.y}）`);
    assert.ok(near(open.x + open.width, width, 16) && open.y < 20, `寬 ${width}：在右上角`);
    assert.ok((await page.locator('.topbar').boundingBox())!.height <= 44, `寬 ${width}：頂端一行只有一行`);
    await lock.click();
  }
  await page.setViewportSize({ width: 1536, height: 864 });
});

test('第 2 段技術債：存檔裡有這一版沒有的面板種類，讀的時候拿掉（鎖定下不留一塊關不掉的空白）', async () => {
  const own = await pairedPage(browser, server, VIEW);
  try {
    const p = own.page;
    const saved = JSON.parse((await stored(page))!) as { v: number; dock: { grid: { root: { data: { type: string; data: unknown }[] } }; panels: Record<string, unknown> } };
    // 在 K 線那一欄疊一塊不認得的面板
    const dock = saved.dock as unknown as { grid: { root: unknown }; panels: Record<string, { id: string; contentComponent: string; params?: object; title: string }> };
    const klineId = Object.values(dock.panels).find((x) => x.contentComponent === 'kline')!.id;
    const walk = (node: { type: string; data: unknown }): void => {
      if (node.type === 'leaf') {
        const leaf = node.data as { views: string[] };
        if (leaf.views.includes(klineId)) leaf.views.push('ghost-0');
      } else for (const child of node.data as { type: string; data: unknown }[]) walk(child);
    };
    walk(dock.grid.root as { type: string; data: unknown });
    dock.panels['ghost-0'] = { id: 'ghost-0', contentComponent: 'no-such-panel', params: { link: 'A' }, title: '舊面板' };
    await p.evaluate(([k, v]) => localStorage.setItem(k, v), [STORE, JSON.stringify(saved)] as const);
    await reload(p);
    assert.equal(await p.locator('.dv-tab', { hasText: '舊面板' }).count(), 0, '不認得的那一塊拿掉了');
    assert.deepEqual(await headers(p), [['今日走勢', '五檔', '分價', '到價提醒']], '其他照存檔');
    const again = JSON.parse((await stored(p))!) as { dock: { panels: Record<string, { contentComponent: string }> } };
    assert.ok(Object.values(again.dock.panels).every((x) => x.contentComponent !== 'no-such-panel'), '存回去的也沒有');
    assert.deepEqual(own.errors, []);
  } finally {
    await own.context.close();
  }
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
