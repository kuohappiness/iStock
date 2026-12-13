// 網頁 App 的端對端測試：自選股第 3 段（docs/tasks/watchlist-editing.md）的 WL-3-1、WL-3-2：個股頁的 ☆。
// 一台手機（iPhone 尺寸）、一台電腦連同一台伺服器；電腦先建好三個群組，手機在個股頁點 ☆。
// 模擬行情的代號（A001⋯）與股名都是虛構的。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addToWatchlist, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let phone: { context: BrowserContext; page: Page; errors: string[] };
let desk: { context: BrowserContext; page: Page; errors: string[] };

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
  await desk.page.waitForSelector('[data-panel="watchlist"]', { timeout: 15_000 });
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
  await phone.page.waitForFunction(() => document.querySelector('.phone-stock .wl-star')?.getAttribute('aria-pressed') === 'true');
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
  assert.match((await toast.textContent())!, /已改到「持有」/);
  // 4 秒後收起來
  await toast.waitFor({ state: 'hidden', timeout: 6_000 });
});

test('電腦的報價面板也有 ☆，跟著連動群組換股票；兩邊沒有錯誤', async () => {
  // 電腦現在看的是「電子」（最後建的），切回「自選股」點 A002
  await dwl().locator('.wl-tabs [role="tab"]', { hasText: '自選股' }).click();
  await dwl().locator('tr[data-instrument="SIM:A002"]').click();
  const deskStar = desk.page.locator('[data-panel="quote"][data-link="A"] .qt-title .wl-star');
  await desk.page.waitForFunction(() => document.querySelector('[data-panel="quote"][data-link="A"] .qt-symbol')?.textContent === 'A002');
  await desk.page.waitForFunction(() => document.querySelector('[data-panel="quote"][data-link="A"] .wl-star')?.getAttribute('aria-pressed') === 'true');
  assert.match((await deskStar.getAttribute('aria-label'))!, /已在自選股：自選股/);
  assert.deepEqual(phone.errors, []);
  assert.deepEqual(desk.errors, []);
});
