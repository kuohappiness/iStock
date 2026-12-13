// 網頁 App 的端對端測試：自選股第 3 段（docs/tasks/watchlist-editing.md）的 WL-3-1、WL-3-2：個股頁的 ☆。
// 一台手機（iPhone 尺寸）、一台電腦連同一台伺服器；電腦先建好三個群組，手機在個股頁點 ☆。
// 模擬行情的代號（A001⋯）與股名都是虛構的。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addDesktopPanel, addToWatchlist, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let phone: { context: BrowserContext; page: Page; errors: string[] };
let desk: { context: BrowserContext; page: Page; errors: string[] };
/** 電腦現在要不要扣住自選股的變動與指令的結果（做出「回覆晚到」；第 5 段代號搜尋那幾件小事）。 */
let deskHolds = false;
const deskHeld: string[] = [];
let deskRelease: (() => void) | undefined;

const dwl = () => desk.page.locator('[data-panel="watchlist"][data-link="A"]');
async function createGroup(name: string): Promise<void> {
  const button = dwl().locator('.wl-edit');
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
  await dwl().locator('.wl-new-group input').fill(name);
  await dwl().locator('.wl-new-group button').click();
  await desk.page.waitForFunction((n) => document.querySelector('[data-panel="watchlist"][data-link="A"] .wl-tabs [aria-selected=true]')?.textContent === n, name);
}

before(async () => {
  server = await startServer({ instruments: 30, startAt: '10:00' });
  browser = await launchBrowser();
  desk = await pairedPage(browser, server, DESKTOP);
  await desk.page.routeWebSocket('**/ws', (ws) => {
    const upstream = ws.connectToServer();
    upstream.onMessage((m) => {
      if (deskHolds && typeof m === 'string' && (m.includes('"watchlist.change"') || m.includes('"watchlist.result"'))) { deskHeld.push(m); return; }
      ws.send(m);
    });
    ws.onMessage((m) => upstream.send(m));
    deskRelease = () => { deskHolds = false; for (const m of deskHeld.splice(0)) ws.send(m); };
  });
  await desk.page.reload();
  await desk.page.waitForSelector('[data-panel="watchlist"]', { timeout: 15_000 });
  // 電腦的報價面板不在預設版面（docs/tasks/desktop-layout.md 第 1 段；☆ 第 4 段搬到 K 線的標題列）：在編輯版面加進來
  await addDesktopPanel(desk.page, 'quote');
  await addToWatchlist(desk.page, symbols(3));
  await createGroup('持有');
  await createGroup('電子');
  phone = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block' });
  await phone.page.waitForSelector('.phone-list tr[data-instrument="SIM:A003"]', { timeout: 15_000 });
});
after(async () => {
  await phone?.context.close();
  await desk?.context.close();
  await browser?.close();
  await server?.dispose();
});

/** 伺服器現在的清單：群組名稱 → 股票。 */
const serverList = (): Promise<Record<string, string[]>> => phone.page.evaluate(async () => {
  const res = await fetch('/api/watchlist', { cache: 'no-store' });
  const list = await res.json() as { groups: { name: string; items: string[] }[] };
  return Object.fromEntries(list.groups.map((g) => [g.name, g.items]));
});
/** A001 在伺服器上的哪幾組。 */
const groupsOf = async (id: string) => Object.entries(await serverList()).filter(([, items]) => items.includes(id)).map(([name]) => name);
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const star = () => phone.page.locator('.phone-stock [data-panel="quote"] .wl-star');
const sheet = () => phone.page.locator('dialog.wl-star-sheet');
const sheetRow = (name: string) => sheet().locator('.wl-sheet-list [role="checkbox"]', { hasText: name });

test('☆ 放在手機個股頁標題列的鈴鐺左邊；在自選股裡的是實心', async () => {
  await phone.page.locator('.phone-list tr[data-instrument="SIM:A001"] .wl-c-name').tap();
  await phone.page.waitForFunction(() => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === 'A001');
  await phone.page.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
  await phone.page.waitForFunction(() => document.querySelector('.phone-stock .wl-star')?.getAttribute('aria-pressed') === 'true');
  await star().waitFor({ state: 'visible' });
  await phone.page.locator('.phone-stock .qt-bell').waitFor({ state: 'visible' });
  const s = (await star().boundingBox())!;
  const bell = (await phone.page.locator('.phone-stock .qt-bell').boundingBox())!;
  assert.ok(s.x + s.width <= bell.x + 1, '☆ 在鈴鐺左邊');
  assert.ok(Math.abs((s.y + s.height / 2) - (bell.y + bell.height / 2)) < 2, '☆ 和鈴鐺同一列');
});

test('WL-3-2 ☆ 實心時點一下：打開清單、沒有任何群組被改；勾另外兩組後三組都有', async () => {
  const before = await serverList();
  await star().tap();
  await sheet().waitFor({ state: 'visible' });
  assert.equal(await sheetRow('自選股').getAttribute('aria-checked'), 'true');
  assert.equal(await sheetRow('持有').getAttribute('aria-checked'), 'false');
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(await serverList(), before, '打開清單不改任何一組');
  await sheetRow('持有').tap();
  await phone.page.waitForFunction(() => [...document.querySelectorAll('dialog.wl-star-sheet [role="checkbox"]')].find((b) => b.textContent?.includes('持有'))?.getAttribute('aria-checked') === 'true');
  await sheetRow('電子').tap();
  await until(() => groupsOf('SIM:A001'), (g) => same(g, ['自選股', '持有', '電子']), '三組都有 A001');
  await sheet().locator('.wl-picker-cancel').tap();
  await sheet().waitFor({ state: 'hidden' });
  assert.equal(await star().getAttribute('aria-pressed'), 'true');
});

test('清單上取消勾選才會拿掉；三組都取消後 ☆ 變空心', async () => {
  await star().tap();
  await sheet().waitFor({ state: 'visible' });
  for (const name of ['自選股', '持有', '電子']) {
    await sheetRow(name).tap();
    await phone.page.waitForFunction((n) => [...document.querySelectorAll('dialog.wl-star-sheet [role="checkbox"]')].find((b) => b.textContent?.includes(n))?.getAttribute('aria-checked') === 'false', name);
  }
  await until(() => groupsOf('SIM:A001'), (g) => g.length === 0, 'A001 不在任何一組');
  await sheet().locator('.wl-picker-cancel').tap();
  await phone.page.waitForFunction(() => document.querySelector('.phone-stock .wl-star')?.getAttribute('aria-pressed') === 'false');
});

test('WL-3-1 ☆ 空心時點一下：加進目前的群組、☆ 變實心、浮出「已加入」4 秒；在提示上改到另一組後，只在那一組裡', async () => {
  await star().tap();
  await until(() => groupsOf('SIM:A001'), (g) => same(g, ['自選股']), 'A001 加進目前的群組（自選股）');
  await phone.page.waitForFunction(() => document.querySelector('.phone-stock .wl-star')?.getAttribute('aria-pressed') === 'true');
  const toast = phone.page.locator('.wl-star-toast');
  await toast.waitFor({ state: 'visible' });
  assert.match((await toast.textContent())!, /已加入「自選股」.*改群組/);
  assert.equal(await sheet().isVisible(), false, '空心時點不打開清單');
  await toast.locator('.wl-star-change').tap();
  const picker = phone.page.locator('dialog.wl-picker[open]:not(.wl-star-sheet)');
  await picker.waitFor({ state: 'visible' });
  assert.equal(await picker.locator('.wl-picker-title').textContent(), '改放到哪一組');
  assert.equal(await picker.locator('[role="option"]', { hasText: '自選股' }).count(), 0, '清單不列原本那一組');
  await picker.locator('[role="option"]', { hasText: '持有' }).tap();
  await until(() => groupsOf('SIM:A001'), (g) => same(g, ['持有']), 'A001 只在「持有」');
  await toast.waitFor({ state: 'visible' });
  const shownAt = Date.now();
  assert.match((await toast.textContent())!, /已改到「持有」/);
  // 留 4 秒（和「已加入」同一個計時）：3 秒時還在，5.5 秒內收起來
  await new Promise((r) => setTimeout(r, 3000 - (Date.now() - shownAt)));
  assert.equal(await toast.isVisible(), true, '3 秒時提示還在');
  await toast.waitFor({ state: 'hidden', timeout: 5_500 - (Date.now() - shownAt) });
});

test('加入後馬上回自選股頁：提示跟著收起來，不留在別的頁', async () => {
  // A001 現在只在「持有」：從清單取消，☆ 變空心
  await star().tap();
  await sheet().waitFor({ state: 'visible' });
  await sheetRow('持有').tap();
  await until(() => groupsOf('SIM:A001'), (g) => g.length === 0, 'A001 不在任何一組');
  await sheet().locator('.wl-picker-cancel').tap();
  await phone.page.waitForFunction(() => document.querySelector('.phone-stock .wl-star')?.getAttribute('aria-pressed') === 'false');
  await star().tap();
  const toast = phone.page.locator('.wl-star-toast');
  await toast.waitFor({ state: 'visible' });
  await phone.page.locator('.phone-back').tap();
  await phone.page.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-list')!.hidden);
  await toast.waitFor({ state: 'hidden', timeout: 1_000 });
});

test('電腦的報價面板也有 ☆，跟著連動群組換股票；兩邊沒有錯誤', async () => {
  // 電腦現在看的是「電子」（最後建的），切回「自選股」點 A002
  await dwl().locator('.wl-tabs [role="tab"]', { hasText: '自選股' }).click();
  await dwl().locator('tr[data-instrument="SIM:A002"]').click();
  const deskStar = desk.page.locator('[data-panel="quote"][data-link="A"] .qt-title .wl-star');
  await desk.page.waitForFunction(() => document.querySelector('[data-panel="quote"][data-link="A"] .qt-symbol')?.textContent === 'A002');
  await desk.page.waitForFunction(() => document.querySelector('[data-panel="quote"][data-link="A"] .wl-star')?.getAttribute('aria-pressed') === 'true');
  assert.match((await deskStar.getAttribute('aria-label'))!, /已在自選股：自選股/);
});

test('「改群組」的清單開著時用 Ctrl＋K 換了股票：清單關掉，原本那一檔不被搬走', async () => {
  const pick = async (code: string) => {
    await desk.page.keyboard.press('Control+k');
    await desk.page.keyboard.type(code.toLowerCase());
    await desk.page.waitForFunction((c) => document.querySelector('dialog.palette [role=option]')?.getAttribute('data-instrument') === `SIM:${c}`, code);
    await desk.page.keyboard.press('Enter');
    await desk.page.waitForFunction((c) => document.querySelector('[data-panel="quote"][data-link="A"] .qt-symbol')?.textContent === c, code);
  };
  await pick('A010');
  const deskStar = desk.page.locator('[data-panel="quote"][data-link="A"] .qt-title .wl-star');
  await desk.page.waitForFunction(() => document.querySelector('[data-panel="quote"][data-link="A"] .wl-star')?.getAttribute('aria-pressed') === 'false');
  await deskStar.click();
  await until(() => groupsOf('SIM:A010'), (g) => same(g, ['自選股']), 'A010 加進「自選股」');
  await desk.page.locator('.wl-star-toast:not([hidden]) .wl-star-change').click();
  const picker = desk.page.locator('dialog.wl-picker[open]:not(.wl-star-sheet)');
  await picker.waitFor({ state: 'visible' });
  await pick('A011');
  await picker.waitFor({ state: 'hidden', timeout: 2_000 });
  assert.equal(await desk.page.locator('dialog.wl-picker[open]').count(), 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(await groupsOf('SIM:A010'), ['自選股'], 'A010 沒被搬走');
  assert.deepEqual(await groupsOf('SIM:A011'), [], 'A011 沒被加進去');
  assert.deepEqual(phone.errors, []);
  assert.deepEqual(desk.errors, []);
});

test('代號搜尋（Ctrl＋K）貼一串代號：列出認得幾檔，Enter 一次加進選的群組（第 1 段留下的技術債）', async () => {
  await desk.page.keyboard.press('Control+k');
  const dialog = desk.page.locator('dialog.palette');
  await dialog.waitFor({ state: 'visible' });
  const value = await dialog.locator('select option').evaluateAll((os) => (os as HTMLOptionElement[]).find((o) => o.text.startsWith('電子'))?.value ?? '');
  await dialog.locator('select').selectOption(value);
  await dialog.locator('.pl-input').focus();
  await desk.page.keyboard.insertText('A020, A021 9999 A020');
  await desk.page.waitForFunction(() => document.querySelector('dialog.palette .pl-caption')?.textContent === '認得 2 檔・不認得 9999・按 Enter 一次加進下面的群組');
  assert.equal(await dialog.locator('[role=option]').count(), 2);
  await desk.page.keyboard.press('Enter');
  await until(() => serverList().then((l) => l['電子']), (items) => same(items, ['SIM:A020', 'SIM:A021']), '「電子」多了 A020、A021');
  await desk.page.waitForFunction(() => document.querySelector('dialog.palette .pl-note')?.textContent === '已把 2 檔加進「電子」');
  // 一檔新的、一檔已經在：連按兩次 Enter 只送一批，提示只算新加的那一檔
  await desk.page.keyboard.insertText('A020 A022');
  await desk.page.waitForFunction(() => document.querySelector('dialog.palette .pl-caption')?.textContent === '認得 1 檔・已經在群組裡 1 檔・按 Enter 一次加進下面的群組');
  await desk.page.keyboard.press('Enter');
  await desk.page.keyboard.press('Enter');
  await until(() => serverList().then((l) => l['電子']), (items) => same(items, ['SIM:A020', 'SIM:A021', 'SIM:A022']), '「電子」多了 A022');
  await desk.page.waitForFunction(() => document.querySelector('dialog.palette .pl-note')?.textContent === '已把 1 檔加進「電子」');
  // 再貼一次：兩檔都已經在了
  await desk.page.keyboard.insertText('A020 A021');
  await desk.page.waitForFunction(() => document.querySelector('dialog.palette .pl-caption')?.textContent === '認得 0 檔・已經在群組裡 2 檔');
  // 一個代號加一個不是代號的字：照原本的搜尋（商品名稱裡可以有空白）
  await desk.page.locator('dialog.palette .pl-input').fill('A020 模擬');
  await desk.page.waitForFunction(() => !/認得/.test(document.querySelector('dialog.palette .pl-caption')?.textContent ?? ''));
  // 同一個代號打兩次也不算一串（照原本的搜尋）
  await desk.page.locator('dialog.palette .pl-input').fill('A020 A020');
  await desk.page.waitForFunction(() => !/認得/.test(document.querySelector('dialog.palette .pl-caption')?.textContent ?? ''));
  await desk.page.keyboard.press('Escape');
  assert.deepEqual(desk.errors, []);
});

test('代號搜尋貼一串代號：送出後改了字又貼回一樣的，結果回來時不整段選起來；重新打開看著另一串時，舊那一批的變動推過來，反白留在原本那一檔（第 3 段的建議 ①）', async () => {
  const page = desk.page;
  await page.keyboard.press('Control+k');
  const dialog = page.locator('dialog.palette');
  await dialog.waitFor({ state: 'visible' });
  const value = await dialog.locator('select option').evaluateAll((os) => (os as HTMLOptionElement[]).find((o) => o.text.startsWith('持有'))?.value ?? '');
  await dialog.locator('select').selectOption(value);
  const input = dialog.locator('.pl-input');
  await input.fill('A010 A011');
  await page.waitForFunction(() => document.querySelector('dialog.palette .pl-caption')?.textContent?.startsWith('認得 2 檔') ?? false);
  deskHolds = true;
  await input.press('Enter');
  await until(() => serverList().then((l) => l['持有'] ?? []), (items) => items.includes('SIM:A010') && items.includes('SIM:A011'), '伺服器收到第一批');
  // 改了字又貼回一樣的
  await input.fill('A010');
  await input.fill('A010 A011');
  deskRelease?.();
  await page.waitForFunction(() => document.querySelector('dialog.palette .pl-note')?.textContent === '已把 2 檔加進「持有」');
  const sel = await input.evaluate((el) => [(el as HTMLInputElement).selectionStart, (el as HTMLInputElement).selectionEnd]);
  assert.equal(sel[0], sel[1], `打的字沒有被整段選起來（${JSON.stringify(sel)}）`);
  // 第二批送出、扣住；關掉再打開，看另一串、反白移到第二列
  deskHolds = true;
  await input.fill('A012 A013');
  await page.waitForFunction(() => document.querySelector('dialog.palette .pl-caption')?.textContent?.startsWith('認得 2 檔') ?? false);
  await input.press('Enter');
  await until(() => serverList().then((l) => l['持有'] ?? []), (items) => items.includes('SIM:A013'), '伺服器收到第二批');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+k');
  await dialog.waitFor({ state: 'visible' });
  await dialog.locator('select').selectOption(value);
  await input.fill('A014 A015 A016');
  await page.waitForFunction(() => document.querySelector('dialog.palette .pl-caption')?.textContent?.startsWith('認得 3 檔') ?? false);
  await input.press('ArrowDown');
  const active = () => dialog.locator('[role=option][aria-selected=true]').getAttribute('data-instrument');
  assert.equal(await active(), 'SIM:A015');
  const before = await dialog.locator('select option:checked').textContent();
  deskRelease?.();
  // 變動推到了（選單上「持有」的檔數變了）：清單重畫過，反白還在 A015
  await until(() => dialog.locator('select option:checked').textContent(), (t) => t !== before, '變動推到', 5_000);
  assert.equal(await active(), 'SIM:A015');
  await page.keyboard.press('Escape');
  assert.deepEqual(desk.errors, []);
});
