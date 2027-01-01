// 網頁 App 的端對端測試：電腦版第 7 段「iPad 的排法與觸控」（docs/tasks/desktop-layout.md 的 DL-7-1～DL-7-4）。
// Playwright 的 iPad（主要的指標是手指）、1180×820 與 820×1180，固定種子的模擬行情（行情停在開好那一刻，清單的順序不會自己變）。
// 手指拖把手、點兩下用 CDP 的 Input.dispatchTouchEvent。轉向用 setViewportSize。測試照順序跑，後面的用前面的狀態。
// 最後兩條用滑鼠的電腦版：沒有把手與側欄圖示、窄的標題列放得下股名、還原日最早一根有漲跌。
// 跑法：pnpm build:web && node --test apps/web/e2e/desktop-ipad.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright';
import { addDesktopPanel, addToWatchlist, afterLayout, chooseMode, deskPref, launchBrowser, pairedPage, showTab, startServer, symbols, toggleLines, triggerAlertOn, withoutPriceVolume } from './harness.ts';
import type { E2EServer } from './harness.ts';

const { deviceScaleFactor: _scale, viewport: _view, defaultBrowserType: _type, ...IPAD_BASE } = devices['iPad Pro 11 landscape'];
const LANDSCAPE = { width: 1180, height: 820 };
const PORTRAIT = { width: 820, height: 1180 };
const IPAD = { ...IPAD_BASE, viewport: LANDSCAPE, colorScheme: 'dark' as const, serviceWorkers: 'block' as const };
const IDS = symbols(6);
const STORE = 'istock.layout.desktop'; // leak-ok: 版面的儲存名稱，不是金鑰

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
let errors: string[];

before(async () => {
  server = await startServer({ instruments: 10, startAt: '10:30', history: { ids: ['SIM:A001', 'SIM:A002'], from: '2024-06-03', to: '2026-11-30' } });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, IPAD));
  cdp = await context.newCDPSession(page);
  await addToWatchlist(page, IDS);
  await priced();
  await server.pause();
  await row('A001').tap();
  await shows('SIM:A001');
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const row = (symbol: string) => page.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${symbol}"]`);
const shows = (id: string) => page.waitForFunction((want) => document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('data-instrument') === want, id, { timeout: 15_000 });
/** 每一列都有價格了（排序才排得出來）。 */
const priced = () => page.waitForFunction((n) => [...document.querySelectorAll('[data-panel="watchlist"] tbody .wl-price')].filter((e) => (e as HTMLElement).dataset.value).length === n, IDS.length);
const reload = async () => { await page.reload(); await priced(); await page.locator('[data-panel="kline"] .kl-chart[data-instrument]').waitFor(); await afterLayout(page); };
const box = async (sel: string, p = page) => (await p.locator(sel).first().boundingBox())!;
const near = (a: number, b: number, by = 2) => Math.abs(a - b) <= by;
const saved = (p = page) => p.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null') as Record<string, unknown> | null, STORE);
/** 直放、橫放各自最外面兩塊的大小（量畫面）。 */
const sideWidth = async (p = page) => (await box('[data-panel="watchlist"]', p)).width;
const bottomHeight = async () => { const b = await box('[data-panel="watchlist"]'); return PORTRAIT.height - b.y; };
const order = () => page.locator('[data-panel="watchlist"] tbody tr').evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.instrument!));

const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { x: number; y: number }[]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p) => ({ ...p, id: 1 })) });
const grip = async () => { const b = await box('.dock-divider:not([hidden]) .dock-divider-grip'); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
/** 按住把手拖（從把手中間量起的位移）。 */
async function dragGrip(dx: number, dy: number): Promise<void> {
  const from = await grip();
  await touch('touchStart', [from]);
  for (let i = 1; i <= 8; i++) await touch('touchMove', [{ x: from.x + (dx * i) / 8, y: from.y + (dy * i) / 8 }]);
  await touch('touchEnd', []);
  await afterLayout(page);
}
async function doubleTapGrip(): Promise<void> {
  const at = await grip();
  for (let i = 0; i < 2; i++) { await touch('touchStart', [at]); await touch('touchEnd', []); }
  await afterLayout(page);
}
/** 換一份存檔再打開（關頁面時會存一次，所以在那之後才寫）。 */
async function reopen(raw: string): Promise<void> {
  await page.evaluate(([k, v]) => { window.addEventListener('pagehide', () => localStorage.setItem(k!, v!)); }, [STORE, raw]);
  await reload();
}
async function rotate(size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await page.locator(`.desk-top[data-form="${size.width > size.height ? 'landscape' : 'portrait'}"]`).waitFor();
  await page.locator('[data-panel="kline"] .kl-chart[data-instrument]').waitFor();
  await afterLayout(page);
}

test('DL-7-1、DL-7-4 橫放：左欄 236、K 線佔滿其餘；每列 34 px、頂端按鈕 36 px；看不到任何鍵盤提示', async () => {
  assert.ok(near(await sideWidth(), 236), `左欄 ${await sideWidth()}`);
  const k = await box('[data-panel="kline"]');
  assert.ok(near(k.x + k.width, 1180), 'K 線到右邊');
  assert.ok(near((await box('[data-panel="watchlist"] tbody tr')).height, 34, 0.6), `一列 ${(await box('[data-panel="watchlist"] tbody tr')).height}`);
  for (const sel of ['.side-toggle', '.settings-open', '.layout-lock']) {
    const b = await box(sel);
    assert.deepEqual([b.width, b.height], [36, 36], sel);
  }
  assert.ok(await page.locator('.search-open').isVisible(), '橫放有搜尋框');
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Ctrl|⌘|Shift|Esc|↑\s*↓/, '畫面上沒有鍵盤提示');
  await page.locator('.search-open').tap();
  await page.locator('.palette input').waitFor();
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Ctrl|⌘|Shift|Esc|↑\s*↓/, '搜尋裡也沒有');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-panel="watchlist"] .wl-empty').textContent(), '還沒有自選股：用上面的搜尋加入。', '清單空著時的提示也不寫 Ctrl+K');
});

test('DL-7-4 手指拖把手改左欄寬度、有最窄最寬；點兩下回到預設；重新整理還在；不用解鎖', async () => {
  await dragGrip(80, 0);
  assert.ok(near(await sideWidth(), 316, 3), `拖寬 80：${await sideWidth()}`);
  const kline = await box('[data-panel="kline"]');
  assert.ok(near(kline.x + kline.width, 1180), 'K 線讓出那麼多');
  await reload();
  assert.ok(near(await sideWidth(), 316, 3), '重新整理還在');
  await dragGrip(700, 0);
  assert.ok(near(await sideWidth(), 472, 3), `最寬四成：${await sideWidth()}`);
  await dragGrip(-460, 0);
  assert.ok(near(await sideWidth(), 200, 3), `最窄 200：${await sideWidth()}`);
  await doubleTapGrip();
  assert.ok(near(await sideWidth(), 236), `點兩下回預設：${await sideWidth()}`);
  await dragGrip(44, 0);
  assert.ok(near(await sideWidth(), 280, 3));
  // 線的其他地方（不是中間的小把手）點兩下不回預設
  const at = { x: await sideWidth(), y: 200 };
  for (let i = 0; i < 2; i++) { await touch('touchStart', [at]); await touch('touchEnd', []); }
  await afterLayout(page);
  assert.ok(near(await sideWidth(), 280, 3), '只有把手上點兩下才算');
});

test('手指甩一下把手、馬上點按鈕：那一下點得到（瀏覽器會把甩一下當成慣性滑動，吃掉下一次點擊）', async () => {
  const side = await sideWidth();
  const from = await grip();
  await touch('touchStart', [from]);
  await touch('touchMove', [{ x: from.x + 30, y: from.y }]);
  await touch('touchEnd', []);
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor({ timeout: 5000 });
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor({ state: 'hidden' });
  assert.ok(near(await sideWidth(), side + 30, 3), `甩的那一下照樣調寬度（${side} → ${await sideWidth()}）`);
  await dragGrip(-30, 0);
});

test('用手指選畫線工具：提示不寫 Esc、Alt，有「取消」「完成」兩顆按鈕（畫線第 6 段）', async () => {
  // 收著的鉛筆看起來小，手指點在框外 8 點也算
  const pen = await box('.dr-pen');
  await page.touchscreen.tap(pen.x + pen.width + 8, pen.y + pen.height / 2);
  await page.locator('.dr-tool[data-tool="trend"]').tap();
  await page.locator('.dr-hint', { hasText: '趨勢線' }).waitFor();
  assert.equal(await page.locator('.dr-hint kbd:visible').count(), 0);
  assert.doesNotMatch(await page.locator('.dr-hint').evaluate((e) => (e as HTMLElement).innerText), /Esc|Alt|暫停吸附/);
  assert.deepEqual(await page.locator('.dr-done button').allTextContents(), ['取消', '完成']);
  await page.locator('.dr-done button', { hasText: '取消' }).tap();
  await page.locator('.dr-pen').tap();
});

test('DL-7-2 收起左欄：K 線佔滿、‹ › 照自選股畫面上排過的順序換檔、頭尾接起來、寫第幾檔', async () => {
  await page.locator('.wl-sort[data-sort="pct"]').tap();
  await afterLayout(page);
  const ids = await order();
  assert.notDeepEqual(ids, IDS.map((s) => `SIM:${s}`), '照幅度排過，和加入的順序不一樣');
  await page.locator(`[data-panel="watchlist"] tr[data-instrument="${ids[1]}"]`).tap();
  await shows(ids[1]!);
  assert.equal(await page.locator('.kl-step:visible').count(), 0, '打開時沒有 ‹ ›');
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor();
  const k = await box('[data-panel="kline"]');
  assert.ok(near(k.x, 0) && near(k.width, 1180), `K 線佔滿（${k.x}、${k.width}）`);
  assert.equal(await page.locator('.dock-divider:visible').count(), 0, '收起時沒有把手');
  assert.equal(await page.evaluate(() => document.querySelector('[data-panel="watchlist"]')!.closest('[inert]') !== null), true, '收起的那一塊鍵盤走不到');
  assert.equal(await page.locator('.kl-place').textContent(), '第 2 檔 · 共 6');
  for (const want of [ids[2]!, ids[3]!]) { await page.locator('.kl-next').tap(); await shows(want); }
  for (const want of [ids[2]!, ids[1]!, ids[0]!, ids[5]!]) { await page.locator('.kl-prev').tap(); await shows(want); }
  assert.equal(await page.locator('.kl-place').textContent(), '第 6 檔 · 共 6', '第一檔的上一檔是最後一檔');
  await page.locator('.kl-next').tap();
  await shows(ids[0]!);
  assert.equal(await page.locator('.kl-place').textContent(), '第 1 檔 · 共 6', '最後一檔的下一檔是第一檔');
});

test('DL-7-2 收起時點股名：清單照畫面上的順序、標出目前這檔、不跳出鍵盤；挑一檔就換（不固定）', async () => {
  const ids = await order();
  await page.locator('.kl-name').tap();
  const list = page.locator('.kl-pick:not([hidden]) .kl-pick-row[data-instrument]');
  assert.deepEqual((await list.evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.instrument))).filter((x) => ids.includes(x!)), ids);
  assert.equal(await page.locator('.kl-pick-row[aria-selected="true"]').getAttribute('data-instrument'), ids[0]);
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BUTTON', '焦點在清單裡，不在輸入框');
  await page.locator(`.kl-pick-row[data-instrument="${ids[3]}"]`).tap();
  await shows(ids[3]!);
  assert.equal(await page.locator('.kl-pick').isHidden(), true);
  assert.equal(await page.locator('.kl-fixed').isHidden(), true, '只是換檔，沒有固定');
  assert.equal(await page.locator('.kl-place').textContent(), '第 4 檔 · 共 6');
});

test('收起的狀態記得住；打開後寬度還是原來的；股名又不能點了', async () => {
  await reload();
  await page.locator('.side-toggle[aria-pressed="true"]').waitFor();
  assert.ok(near((await box('[data-panel="kline"]')).width, 1180), '重新整理後還是收著的');
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor({ state: 'hidden' });
  assert.ok(near(await sideWidth(), 280, 3), `寬度沒變（${await sideWidth()}）`);
  assert.equal(await page.locator('.kl-name').isDisabled(), true);
});

test('DL-7-1、DL-7-3 直放：K 線在上佔滿寬、下方左自選股（多漲跌、總量）右分頁；搜尋收成放大鏡；週期與排序跟著過來', async () => {
  await page.locator('.wl-sort[data-sort="pct"]').tap();
  await chooseMode(page.locator('[data-panel="kline"]'), '5m');
  await page.locator('.kl-chart[data-interval="5m"]').waitFor();
  const ids = await order();
  await rotate(PORTRAIT);
  const [k, w, i] = [await box('[data-panel="kline"]'), await box('[data-panel="watchlist"]'), await box('[data-panel="intraday"]')];
  assert.ok(near(k.x, 0) && near(k.width, 820), 'K 線佔滿寬');
  assert.ok(near(w.x, 0) && w.y > k.y + k.height - 3, '自選股在 K 線下面靠左');
  assert.ok(near(w.width, 430, 3) && near(i.width, 390, 3), `左 ${w.width}、右 ${i.width}`);
  assert.ok(near(w.y + w.height, 1180, 3), '到最下面');
  for (const name of ['漲跌', '總量']) assert.ok(await page.locator('.wl-desk-table th', { hasText: name }).isVisible(), `有${name}欄`);
  assert.equal(await page.locator('.search-open').count(), 0, '沒有搜尋框');
  await page.locator('.search-icon-open').tap();
  await page.locator('.palette input').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.kl-chart[data-interval="5m"]').waitFor();
  assert.deepEqual(await order(), ids, '排序還在');
});

test('直放的漲跌、總量另外記：關掉總量不影響橫放；重新整理還在', async () => {
  const wl = page.locator('[data-panel="watchlist"]');
  await deskPref(page, wl, { column: 'volume' });
  assert.equal(await page.locator('.wl-desk-table th.wl-c-vol').isVisible(), false);
  await reload();
  assert.equal(await page.locator('.wl-desk-table th.wl-c-vol').isVisible(), false);
  assert.equal(await page.locator('.wl-desk-table th.wl-c-diff').isVisible(), true);
  await deskPref(page, wl, { column: 'volume' });
  assert.equal(await page.locator('.wl-desk-table th.wl-c-vol').isVisible(), true);
});

test('DL-7-3 轉向：直放下方的高度、橫放左欄的寬度各自記住，收起來也各記各的', async () => {
  const start = await bottomHeight();
  await dragGrip(0, -100);
  assert.ok(near(await bottomHeight(), start + 100, 3), `拖高 100：${start} → ${await bottomHeight()}`);
  await rotate(LANDSCAPE);
  assert.ok(near(await sideWidth(), 280, 3), `橫放左欄還是 280（${await sideWidth()}）`);
  assert.equal(await page.locator('.wl-desk-table th.wl-c-diff').isVisible(), false, '橫放不多放');
  await dragGrip(40, 0);
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor();
  await rotate(PORTRAIT);
  assert.equal(await page.locator('.side-toggle').getAttribute('aria-pressed'), 'false', '直放沒有收');
  assert.ok(near(await bottomHeight(), start + 100, 3), `直放還是拖過的高度（${await bottomHeight()}）`);
  await reload();
  assert.ok(near(await bottomHeight(), start + 100, 3), '重新整理還在');
  await doubleTapGrip();
  assert.ok(near(await bottomHeight(), start, 3), `點兩下回預設（${await bottomHeight()}）`);
  await rotate(LANDSCAPE);
  assert.equal(await page.locator('.side-toggle').getAttribute('aria-pressed'), 'true', '橫放還是收著的');
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor({ state: 'hidden' });
  assert.ok(near(await sideWidth(), 320, 3), `橫放打開是拖過的 320（${await sideWidth()}）`);
});

/** 接下來排的 requestAnimationFrame 都留到下一次轉向那個畫面才跑：轉向剛好接在別的重排後面、還差一個畫面沒做完。 */
const holdFramesUntilResize = () => page.evaluate(() => {
  const { requestAnimationFrame: request, cancelAnimationFrame: cancel } = window;
  const held = new Map<number, FrameRequestCallback>();
  let id = 0;
  window.requestAnimationFrame = (callback) => { held.set(--id, callback); return id; };
  window.cancelAnimationFrame = (handle) => { if (!held.delete(handle)) cancel.call(window, handle); };
  window.addEventListener('resize', () => {
    window.requestAnimationFrame = request;
    window.requestAnimationFrame((time) => {
      window.cancelAnimationFrame = cancel;
      for (const callback of held.values()) callback(time);
    });
  }, { once: true, capture: true });
});

test('收起左欄後馬上轉直放（上一次重排還差一個畫面）：下方還是拖過的高度，不會變成橫放那一份的大小', async () => {
  // 直放那一份在重新整理之後才第一次排：組的代號會和橫放那一份重複，橫放的大小才套得到直放上面（沒重複的話，沒修也會過）
  await page.evaluate((k) => { const { portrait: _drop, ...rest } = JSON.parse(localStorage.getItem(k)!) as Record<string, unknown>; localStorage.setItem(k, JSON.stringify(rest)); }, STORE);
  await reload();
  await rotate(PORTRAIT);
  const start = await bottomHeight();
  await dragGrip(0, -100);
  await rotate(LANDSCAPE);
  await holdFramesUntilResize();
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor();
  await page.waitForTimeout(100); // 看盤區變大了：版面的觀察器都看到、排好下一個畫面要做的事
  await rotate(PORTRAIT);
  assert.ok(near(await bottomHeight(), start + 100, 3), `直放還是拖過的高度（${start} + 100，看到 ${await bottomHeight()}）`);
  await reload();
  assert.ok(near(await bottomHeight(), start + 100, 3), `存的也是（${await bottomHeight()}）`);
  // 還原：直放回預設、橫放打開
  await doubleTapGrip();
  await rotate(LANDSCAPE);
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor({ state: 'hidden' });
});

test('直放收起下方：K 線佔滿、一樣用 ‹ ›；螢幕鍵盤（只有高度變小）不換排法', async () => {
  await rotate(PORTRAIT);
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor();
  const k = await box('[data-panel="kline"]');
  assert.ok(near(k.y + k.height, 1180, 3), `K 線到最下面（${k.y + k.height}）`);
  const ids = await order();
  const now = await page.locator('.kl-chart').getAttribute('data-instrument');
  await page.locator('.kl-next').tap();
  await shows(ids[(ids.indexOf(now!) + 1) % ids.length]!);
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 820, height: 700 });
  await afterLayout(page);
  assert.equal(await page.locator('.desk-top').getAttribute('data-form'), 'portrait');
  await page.setViewportSize(PORTRAIT);
  await rotate(LANDSCAPE);
});

test('鎖頭按住看說明、不會打開；點一下才是編輯版面，收著的左欄這時打開', async () => {
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor();
  const b = await box('.layout-lock');
  const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  await touch('touchStart', [at]);
  await page.locator('.press-hint', { hasText: '編輯版面' }).waitFor();
  const tip = await box('.press-hint');
  assert.ok(tip.x > 0 && tip.x + tip.width <= 1180, '說明在畫面裡');
  await touch('touchEnd', []);
  await page.locator('.press-hint').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.layout-lock').getAttribute('aria-pressed'), 'false', '按住放開不算點');
  await page.locator('.layout-lock').tap();
  await page.locator('.edit-bar').waitFor();
  assert.equal(await page.locator('.side-toggle').isDisabled(), true);
  assert.ok(near(await sideWidth(), 320, 3), '編輯時左欄打開');
  assert.ok((await box('[data-panel="watchlist"]')).x >= 0);
  await page.locator('.layout-lock').tap();
  assert.equal(await page.locator('.side-toggle').getAttribute('aria-pressed'), 'false', '離開編輯後開著');
  assert.deepEqual(errors, []);
});

test('收著左欄時按提醒的「查看」：左欄打開、切到到價提醒', async () => {
  await showTab(page, '今日走勢');
  await triggerAlertOn(page, server, 'SIM:A003');
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor();
  await page.waitForTimeout(400); // 剛跳出來的 0.35 秒不收點擊（alert-desk.ts）
  await page.locator('.alert-toast-desk .at-view').first().tap();
  await page.locator('[data-panel="stock-alerts"]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.side-toggle').getAttribute('aria-pressed'), 'false');
  assert.ok((await box('[data-panel="stock-alerts"]')).x >= 0, '在畫面裡');
  await shows('SIM:A003');
});

test('之前存的版面（第 6 段）在 iPad 橫放：還是舊預設寬度的換成新預設一次；自己拖過的不動', async () => {
  const layout = (await saved())!;
  const withWidth = (width: number) => {
    const old = JSON.parse(JSON.stringify(layout)) as { grid?: never; dock: { grid: { root: { data: { size: number }[] } } } } & Record<string, unknown>;
    delete old.touch; delete old.portrait; delete old.folded;
    old.dock.grid.root.data[0]!.size = width;
    old.dock.grid.root.data[1]!.size = 1180 - width;
    return JSON.stringify(old);
  };
  await reopen(withWidth(200));
  assert.ok(near(await sideWidth(), 236), `舊預設 200 換成 236（${await sideWidth()}）`);
  assert.equal((await saved())!.touch, true);
  await dragGrip(-120, 0); // 拖過頭：停在最窄的 200，正好和舊預設一樣寬
  assert.ok(near(await sideWidth(), 200, 1), `最窄 200（${await sideWidth()}）`);
  await reload();
  assert.ok(near(await sideWidth(), 200, 1), `換過一次之後，自己拖成 200 的不再動（${await sideWidth()}）`);
  await rotate(PORTRAIT);
  await rotate(LANDSCAPE);
  assert.ok(near(await sideWidth(), 200, 1), `轉過去再轉回來也不動（${await sideWidth()}）`);
  await reopen(withWidth(300));
  assert.ok(near(await sideWidth(), 300), '自己拖過的 300 不動');
  // 大的 iPad（1366×1024）直著存的是 200（1024 寬的預設），橫著打開時照 1366 算的舊預設是 228：一樣換成新預設（查核第 1 輪）
  await page.setViewportSize({ width: 1366, height: 1024 });
  await reopen(withWidth(200));
  assert.ok(near(await sideWidth(), 256), `直著存的舊預設 200 換成 256（${await sideWidth()}）`);
  await reopen(withWidth(228));
  assert.ok(near(await sideWidth(), 256), `橫著存的舊預設 228 換成 256（${await sideWidth()}）`);
  await reopen(withWidth(300));
  assert.ok(near(await sideWidth(), 300), '自己拖過的不動');
  await rotate(LANDSCAPE);
});

test('自己把自選股那一塊排到右邊（直放排到上面）：收起時 K 線一樣佔滿、那一塊整個推出去；打開、收著重新整理都是原來的大小（查核第 1 輪）', async () => {
  const flipped = async (part: 'main' | 'portrait') => {
    interface Node { type: string; data: Node[] }
    const s = (await saved()) as { dock: { grid: { root: Node } }; portrait?: { dock: { grid: { root: Node } } } };
    let root = (part === 'main' ? s : s.portrait!).dock.grid.root;
    while (root.data.length === 1) root = root.data[0]!; // 外面只包一層的往裡走
    root.data.reverse();
    return JSON.stringify(s);
  };
  const kline = () => box('[data-panel="kline"]');
  const list = () => box('[data-panel="watchlist"]');
  for (const [size, part] of [[LANDSCAPE, 'main'], [PORTRAIT, 'portrait']] as const) {
    await rotate(size);
    await reopen(await flipped(part));
    const [k, w] = [await kline(), await list()];
    if (part === 'main') assert.ok(w.x > k.x + 300, '自選股在右邊'); else assert.ok(w.y < k.y, '自選股在上面');
    for (const way of ['直接打開', '收著重新整理再打開']) {
      await page.locator('.side-toggle').tap();
      await page.locator('.kl-next').waitFor();
      if (way !== '直接打開') await reload();
      const big = await kline();
      if (part === 'main') {
        assert.ok(near(big.width, size.width, 3), `${way}：收起時 K 線佔滿寬（${big.width}）`);
        assert.ok((await list()).x >= size.width - 1, '自選股整個在畫面外');
      } else {
        assert.ok(near(big.height, k.height + (k.y - w.y), 40), `${way}：收起時 K 線佔滿高（${big.height}）`);
        assert.ok(big.y < 60, `K 線貼著頂端一行（${big.y}）`);
      }
      await page.locator('.side-toggle').tap();
      await page.locator('.kl-next').waitFor({ state: 'hidden' });
      await afterLayout(page);
      const [k2, w2] = [await kline(), await list()];
      assert.ok(near(k2.width, k.width) && near(k2.height, k.height) && near(w2.width, w.width) && near(w2.height, w.height), `${way}：回到原來的大小（${JSON.stringify([k, w, k2, w2])}）`);
    }
    await reopen(await flipped(part));
  }
  await rotate(LANDSCAPE);
});

test('右欄收著時主要的指標換成滑鼠（接上觸控板）：右欄照原來的寬度打開、存的也是；換回手指還是收著（查核第 2 輪）', async () => {
  interface Root { data: { size: number }[] }
  const s = (await saved()) as { dock: { grid: { root: Root } } };
  s.dock.grid.root.data.reverse();
  await reopen(JSON.stringify(s));
  const before = await sideWidth();
  const form = (name: string) => page.locator(`.desk-top[data-form="${name}"]`).waitFor();
  const storedWidth = async () => ((await saved()) as { dock: { grid: { root: Root } } }).dock.grid.root.data.at(-1)!.size;
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor();
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await form('desk');
  await afterLayout(page);
  assert.ok(near(await sideWidth(), before), `打開是原來的 ${before}（${await sideWidth()}）`);
  assert.ok(near(await storedWidth(), before), `存的也是（${await storedWidth()}）`);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await form('landscape');
  await page.locator('.kl-next').waitFor();
  assert.ok(near((await box('[data-panel="kline"]')).width, LANDSCAPE.width, 3), '換回手指還是收著、K 線佔滿');
  await page.locator('.side-toggle').tap();
  await page.locator('.kl-next').waitFor({ state: 'hidden' });
  await afterLayout(page);
  assert.ok(near(await sideWidth(), before), `再打開還是 ${before}（${await sideWidth()}）`);
  const back = (await saved()) as { dock: { grid: { root: Root } } };
  back.dock.grid.root.data.reverse();
  await reopen(JSON.stringify(back));
});

test('自選股直式、橫式在直放各調過，到橫放換了排法再轉回來：直放的兩套都還在（查核第 1 輪）', async () => {
  const wl = page.locator('[data-panel="watchlist"]');
  /** 換排法（面板重建）之後那一塊的高度。 */
  const arrange = async (to: 'v' | 'h') => { await deskPref(page, wl, { arrange: to }); await page.locator(`[data-panel="watchlist"]${to === 'h' ? '.wl-h' : ':not(.wl-h)'}`).waitFor(); await page.waitForTimeout(300); await afterLayout(page); };
  await rotate(PORTRAIT);
  await arrange('h');
  await dragGrip(0, 60);
  const wide = await bottomHeight();
  await arrange('v');
  await dragGrip(0, -90);
  const tall = await bottomHeight();
  assert.ok(Math.abs(wide - tall) > 40, `兩套高度不同（${wide}、${tall}）`);
  await rotate(LANDSCAPE);
  await arrange('h');
  await reload();
  await rotate(PORTRAIT);
  assert.ok(near(await bottomHeight(), wide, 3), `直放的橫式還是 ${wide}（${await bottomHeight()}）`);
  await arrange('v');
  assert.ok(near(await bottomHeight(), tall, 3), `直放的直式還是 ${tall}（${await bottomHeight()}）`);
  await rotate(LANDSCAPE);
});

test('第 2 版的存檔（還沒有分價），更新後第一次直著打開：轉成橫放時左下那組補上分價，中間重新整理過也一樣；只補一次', async () => {
  const tabs = () => page.locator('.dv-tab').evaluateAll((all) => all.filter((t) => t.textContent!.trim() === '分價').length);
  const kinds = async () => {
    const s = (await saved()) as { from?: number; dock?: { panels: Record<string, { contentComponent: string }> } };
    return { from: s.from, main: Object.values(s.dock!.panels).filter((p) => p.contentComponent === 'price-volume').length };
  };
  const old = withoutPriceVolume(await page.evaluate((k) => localStorage.getItem(k)!, STORE));
  await page.setViewportSize(PORTRAIT);
  await reopen(old);
  assert.deepEqual(await kinds(), { from: 2, main: 0 }, '橫放那一份還沒打開：記著要補');
  assert.equal(await tabs(), 1, '直放是新的預設，本來就有分價');
  await reload();
  await rotate(LANDSCAPE);
  assert.equal(await tabs(), 1, '橫放補上分價');
  assert.deepEqual(await kinds(), { from: undefined, main: 1 });
  await rotate(PORTRAIT);
  await rotate(LANDSCAPE);
  await reload();
  assert.equal(await tabs(), 1, '只補一次');
  assert.deepEqual(await kinds(), { from: undefined, main: 1 });
});

test('接著今日走勢時，手指拖 K 線與今日走勢中間的把手改寬度，點兩下回到自動；不用解鎖', async () => {
  await rotate(LANDSCAPE);
  await chooseMode(page.locator('[data-panel="kline"]'), '1d+adj'); // 預設只在日與還原日接著
  const before = JSON.stringify(await saved());
  const docked = JSON.parse(before) as { dock: { panels: Record<string, { contentComponent: string; params: Record<string, unknown> }> } };
  for (const p of Object.values(docked.dock.panels)) if (p.contentComponent === 'kline') p.params.snap = 'intraday';
  await reopen(JSON.stringify(docked));
  const width = async () => (await box('.kl-today')).width;
  const auto = await width();
  const edge = async () => { const b = await box('.dock-snap-edge'); assert.ok(b.width >= 24 && b.height >= 72, '手指按得到'); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
  const from = await edge();
  await touch('touchStart', [from]);
  for (let i = 1; i <= 8; i++) await touch('touchMove', [{ x: from.x - 10 * i, y: from.y }]);
  await touch('touchEnd', []);
  await afterLayout(page);
  assert.ok(near(await width(), auto + 80), `${auto} → ${await width()}`);
  await reload();
  assert.ok(near(await width(), auto + 80), '重新整理還在');
  // 直放是另一份：轉過去再轉回來、在直放重新整理，橫放的寬度都還在
  await rotate(PORTRAIT);
  await reload();
  await rotate(LANDSCAPE);
  assert.ok(near(await width(), auto + 80), `轉回來還在（${await width()}）`);
  // 第二根手指碰到把手：第一根拖到那裡為止，照樣記住
  const two = async (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { x: number; y: number; id: number }[]) => { await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points }); };
  const first = { ...(await edge()), id: 1 };
  await two('touchStart', [first]);
  for (let i = 1; i <= 4; i++) await two('touchMove', [{ ...first, x: first.x - 10 * i }]);
  await afterLayout(page);
  const [held, second] = [{ ...first, x: first.x - 40 }, { ...(await edge()), id: 2 }];
  second.y += 20;
  await two('touchStart', [held, second]);
  await two('touchEnd', [second]);
  await two('touchEnd', []);
  await afterLayout(page);
  assert.ok(near(await width(), auto + 120), `第一根拖到的寬度（${await width()}）`);
  await reload();
  assert.ok(near(await width(), auto + 120), '重新整理還在');
  // 點一下、再沿著那一條滑，還沒放開第二根就點到：不是點兩下
  const tap = { ...(await edge()), id: 1 };
  const slid = { ...tap, y: tap.y + 24 };
  const other = { ...tap, y: tap.y - 20, id: 2 };
  await two('touchStart', [tap]);
  await two('touchEnd', []);
  await two('touchStart', [tap]);
  await two('touchMove', [slid]);
  await two('touchStart', [slid, other]);
  await two('touchEnd', [slid]);
  await two('touchEnd', []);
  await afterLayout(page);
  assert.ok(near(await width(), auto + 120), `沒有回到自動（${await width()}）`);
  await page.waitForTimeout(500);
  const at = await edge();
  // 2027-01-01 在 CI 失敗過一次、找不到原因：再失敗時印出收到的指標事件（backlog 的技術債）
  const heard = await page.evaluateHandle(() => { const list: string[] = []; for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) document.addEventListener(type, (e) => list.push(`${type}@${Math.round(e.timeStamp)} ${(e.target as Element).className}`), true); return list; });
  for (let i = 0; i < 2; i++) { await touch('touchStart', [at]); await touch('touchEnd', []); }
  await afterLayout(page);
  assert.ok(near(await width(), auto), `點兩下回到自動：${await width()}，應該是 ${auto}；${(await heard.jsonValue()).join('、')}`);
  // 直放時換了週期，轉回橫放：照現在的週期放回去，不會兩邊都有、也不會都沒有
  const own = async () => {
    await page.waitForTimeout(300);
    const { dock } = JSON.parse(JSON.stringify(await saved())) as { dock: { panels: Record<string, { contentComponent: string }> } };
    return Object.values(dock.panels).filter((p) => p.contentComponent === 'intraday').length;
  };
  const count = await own();
  await rotate(PORTRAIT);
  await chooseMode(page.locator('[data-panel="kline"]'), '5m');
  await rotate(LANDSCAPE);
  await page.waitForFunction(() => document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('data-shown-mode') === '5m');
  await afterLayout(page);
  assert.deepEqual([await page.locator('.kl-docked').count(), await own()], [0, count + 1]);
  await chooseMode(page.locator('[data-panel="kline"]'), '1d+adj');
  await page.locator('.kl-docked').waitFor();
  assert.equal(await own(), count);
  await reopen(before);
  assert.equal(await page.locator('.dock-snap-edge').count(), 0);
});

test('滑鼠的電腦版不變：沒有側欄圖示與把手、直的視窗也是電腦版的排法；存檔沒有多出欄位', async () => {
  const pc = await pairedPage(browser, server, { viewport: PORTRAIT, serviceWorkers: 'block' });
  try {
    await pc.page.locator('[data-panel="watchlist"] tbody tr').first().waitFor();
    assert.equal(await pc.page.locator('.side-toggle').count(), 0);
    assert.equal(await pc.page.locator('.dock-divider:visible').count(), 0);
    assert.ok((await box('[data-panel="kline"]', pc.page)).x > 100, 'K 線在右邊');
    const b = await box('.layout-lock', pc.page);
    assert.deepEqual([b.width, b.height], [28, 28]);
    assert.ok((await box('[data-panel="watchlist"] tbody tr', pc.page)).height < 29);
    assert.deepEqual(Object.keys((await saved(pc.page))!).sort(), ['dock', 'v']);
    assert.match((await pc.page.locator('[data-panel="watchlist"] .wl-empty').textContent())!, /Ctrl\+K/);
    assert.deepEqual(pc.errors, []);
  } finally { await pc.context.close(); }
});

test('並排兩張 K 線的窄標題列：備註按鈕與 ☆ 看起來小，手指按得到的範圍往上下多一點', async () => {
  const two = await pairedPage(browser, server, IPAD);
  try {
    const p = two.page;
    await p.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').tap();
    await addDesktopPanel(p, 'kline', 'A');
    await p.locator('[data-panel="kline"] .kl-head.kl-narrow').nth(1).waitFor();
    const hit = await p.locator('[data-panel="kline"] .kl-title button:is(.wl-star, .wl-nt)').evaluateAll((all) => all.map((b) => {
      const r = b.getBoundingClientRect();
      const reach = (x: number, y: number) => document.elementFromPoint(x, y)?.closest('button') === b;
      return [reach(r.left + 2, r.top + 10), reach(r.left + 12, r.top - 6), reach(r.left + 12, r.bottom + 6)].join();
    }));
    assert.deepEqual(hit, Array(4).fill('true,true,true'));
  } finally { await two.context.close(); }
});

test('標題列窄的時候股名整個看得到，快照那段字移到下一行；還原日最早一根寫得出漲跌（技術債）', async () => {
  const pc = await pairedPage(browser, server, { viewport: { width: 710, height: 700 }, serviceWorkers: 'block' });
  try {
    const p = pc.page;
    // 線都藏起來（不靠均線暖機多拿的那幾根），再換到有歷史的那一檔
    const kline = p.locator('[data-panel="kline"]');
    await toggleLines(kline);
    const seen = kline.locator('.kl-line-hide[aria-pressed="false"]');
    while (await seen.count()) await seen.first().click();
    await p.keyboard.press('Escape');
    await p.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A002"]').click();
    await p.waitForFunction(() => Number(document.querySelector<HTMLElement>('.kl-chart[data-instrument="SIM:A002"]')?.dataset.bars) > 400, undefined, { timeout: 20_000 });
    await p.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').click();
    await p.waitForFunction(() => { const c = document.querySelector<HTMLElement>('.kl-chart'); return c?.dataset.instrument === 'SIM:A001' && Number(c.dataset.bars) > 400; }, undefined, { timeout: 20_000 });
    const m = await p.evaluate(() => {
      const q = (s: string) => document.querySelector<HTMLElement>(s)!;
      q('.kl-name').textContent = '曜石半導體';
      q('.kl-flags').textContent = '快照 10:30';
      return { head: q('.kl-head').clientWidth, shown: q('.kl-name').clientWidth, need: q('.kl-name').scrollWidth, flags: q('.kl-flags').getBoundingClientRect().top, name: q('.kl-name').getBoundingClientRect().bottom, flagsWidth: q('.kl-flags').clientWidth, flagsNeed: q('.kl-flags').scrollWidth };
    });
    assert.ok(m.head < 560, `標題列 ${m.head}`);
    assert.ok(m.shown >= m.need && m.need > 80, `股名 ${m.shown}／${m.need}`);
    assert.ok(m.flags > m.name && m.flagsWidth >= m.flagsNeed, '快照在下一行、整段看得到');
    // 拉到最左邊，指最早那一根
    const chart = await box('.kl-chart', p);
    await p.mouse.move(chart.x + 200, chart.y + 150);
    const first = await p.locator('.kl-chart').getAttribute('data-first-start');
    // 拉過頭：最早那幾根停在圖的右緣。滾到指得到為止，不寫死次數：剛換完股票的頭幾個畫面圖還在畫，前幾次滾動會落空（CI 上滾 8 次還沒到底）
    const right = chart.x + chart.width - await p.evaluate(() => (document.querySelector('.kl-chart table tr td:last-child') as HTMLElement).clientWidth);
    const pointed = async () => (await p.locator('.kl-ohlc').getAttribute('data-start')) === first;
    for (let round = 0; round < 30 && !await pointed(); round++) {
      await p.mouse.wheel(-1500, 0);
      await afterLayout(p);
      for (let x = 1; x < 24 && !await pointed(); x += 2) { await p.mouse.move(right - x, chart.y + 150); await afterLayout(p); }
    }
    assert.equal(await p.locator('.kl-ohlc').getAttribute('data-start'), first, '指到最早那一根');
    assert.match((await p.locator('.kl-info-pct').textContent()) ?? '', /^[+−-]?\d+\.\d\d%$/);
  } finally { await pc.context.close(); }
});
