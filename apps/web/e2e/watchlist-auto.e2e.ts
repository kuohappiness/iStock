// 網頁 App 的端對端測試：自選股第 5 段（docs/tasks/watchlist-editing.md）的 WL-5-1、WL-5-2：自動群組「最近看過」。
// 一台電腦、一台手機（iPhone 尺寸）連同一台伺服器；最近看過由另一個模組（modules/recent）提供，自選股模組只顯示。
// WL-5-3（測試用的模組提供群組、自選股模組的程式沒改）在 apps/web/tests/auto-groups.test.ts。
// 模擬行情的代號（A001⋯）與股名都是虛構的。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { addToWatchlist, deskDone, deskEdit, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let desk: { context: BrowserContext; page: Page; errors: string[] };
let phone: { context: BrowserContext; page: Page; errors: string[] } | undefined;

const RECENT = '最近看過';
const COPY = '最近看過（複製）';
const dwl = () => desk.page.locator('[data-panel="watchlist"][data-link="A"]');
const ids = (panel: Locator) => panel.locator('tbody tr').evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.instrument));
const tab = (name: string) => dwl().locator('.wl-tabs').getByRole('tab', { name, exact: true });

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
/** 伺服器現在的清單：群組名稱 → 股票。 */
const serverList = (): Promise<Record<string, string[]>> => desk.page.evaluate(async () => {
  const res = await fetch('/api/watchlist', { cache: 'no-store' });
  const list = await res.json() as { groups: { name: string; items: string[] }[] };
  return Object.fromEntries(list.groups.map((g) => [g.name, g.items]));
});
/** 伺服器上「最近看過」的清單（模組的同步設定）。 */
const serverRecent = (): Promise<string[]> => desk.page.evaluate(async () => {
  const res = await fetch('/api/settings', { cache: 'no-store' });
  const all = await res.json() as { items: { key: string; value: unknown }[] };
  const list = all.items.find((x) => x.key === 'istock.recent/list')?.value;
  return Array.isArray(list) ? list as string[] : [];
});
/**
 * 電腦用代號搜尋（Ctrl＋K）切到一檔、停著（停 2 秒以上才算看過）。那一檔不在任何一般群組裡。
 * 預設等到伺服器上的清單最前面是它（不用固定的時間猜回呼做完了沒，獨立查核第 2 輪 13）；ms 是只停那麼久就換走。
 */
async function view(code: string, ms?: number): Promise<void> {
  const page = desk.page;
  await page.keyboard.press('Control+k');
  const dialog = page.locator('dialog.palette');
  await dialog.waitFor({ state: 'visible' });
  await dialog.locator('.pl-input').fill(code);
  await page.waitForFunction((c) => document.querySelector('dialog.palette [role=option][aria-selected=true]')?.getAttribute('data-instrument') === `SIM:${c}`, code);
  await dialog.locator('.pl-input').press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  if (ms !== undefined) { await page.waitForTimeout(ms); return; }
  await until(serverRecent, (v) => v[0] === `SIM:${code}`, `伺服器上最近看過的第一檔是 ${code}`);
}

before(async () => {
  server = await startServer({ instruments: 30, startAt: '10:00' });
  browser = await launchBrowser();
  desk = await pairedPage(browser, server, DESKTOP);
  await desk.page.waitForSelector('[data-panel="watchlist"]', { timeout: 15_000 });
  // 一般群組只有 A001：看過的那幾檔都不在一般群組裡，即時名額只能從自動群組來
  await addToWatchlist(desk.page, symbols(1));
});
after(async () => {
  await phone?.context.close();
  await desk?.context.close();
  await browser?.close();
  await server?.dispose();
});

test('WL-5-2「最近看過」：看過 3 檔後依序出現在群組裡（新的在前）；一下子就換走的不算', async () => {
  // 一開 App 選著的那一檔（A001）停著也算看過：先把它換走，從乾淨的開始算
  await tab(RECENT).waitFor({ state: 'visible' });
  // 看 7 檔：最前面幾檔不在主程式「剛選過的 5 檔」的訂閱裡、也不在任何一般群組，下面才驗得到自動群組自己申請了即時名額
  for (const code of ['A002', 'A003', 'A004', 'A005', 'A006', 'A007']) await view(code);
  // A009 只停一下馬上換走（不到 2 秒）
  await view('A009', 0);
  await view('A008');
  await tab(RECENT).click();
  const got = await until(() => ids(dwl()), (v) => v.slice(0, 7).join() === 'SIM:A008,SIM:A007,SIM:A006,SIM:A005,SIM:A004,SIM:A003,SIM:A002', '最近看過照看的順序（新的在前）');
  assert.ok(!got.includes('SIM:A009'), '不到 2 秒就換走的不算');
  // 正在看自動群組時主程式也訂它的股票、向伺服器申請即時名額（盤中）：每一列都是即時的，不是只有快照
  const live = () => dwl().locator('tbody tr').evaluateAll((rows) => rows.map((r) => `${(r as HTMLElement).dataset.instrument}=${(r as HTMLElement).dataset.realtime}`));
  await until(live, (v) => v.length >= 7 && v.every((x) => x.endsWith('=true')), '自動群組的每一列都即時');
  // 切到背景時不算（獨立查核第 1 輪 6）：選了 A010 馬上切到背景、停 2.5 秒，不算看過；切回前景再停夠久才算
  const visibility = (state: 'hidden' | 'visible') => desk.page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await view('A010', 0);
  await visibility('hidden');
  await desk.page.waitForTimeout(2500);
  assert.equal((await ids(dwl()))[0], 'SIM:A008', '在背景停著不算看過');
  await visibility('visible');
  await until(() => ids(dwl()), (v) => v[0] === 'SIM:A010', '切回前景停夠久才算');
  // 清單只在伺服器上（規格 3.2）：裝置存的那份同步設定裡沒有（獨立查核第 2 輪 2）
  const local = await desk.page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
  assert.ok(!local.includes('istock.recent/'), '裝置上沒存最近看過');
  assert.deepEqual(desk.errors, []);
});

test('看一般群組時「最近看過」換了內容：一般群組的列不重畫（正在閃的價格不會被切掉）', async () => {
  await tab('自選股').click();
  await until(() => ids(dwl()), (v) => v.includes('SIM:A001'), '一般群組');
  await dwl().locator('tbody tr').first().evaluate((tr) => { (tr as HTMLElement).dataset.mark = 'same'; });
  await view('A011');
  assert.equal(await dwl().locator('tbody tr').first().getAttribute('data-mark'), 'same', '同一個列，沒有重畫');
});

test('看著「最近看過」時重看清單裡的一檔：畫面上的順序先不動（換檔列的下一檔走得完）；換組回來才照新的（獨立查核第 4 輪）', async () => {
  await tab(RECENT).click();
  const before = await ids(dwl());
  const second = before[1]!;
  await dwl().locator(`tr[data-instrument="${second}"] td.wl-name`).click();
  await until(serverRecent, (v) => v[0] === second, '伺服器上排到最前面');
  assert.deepEqual(await ids(dwl()), before, '畫面上的順序沒動');
  await tab('自選股').click();
  await tab(RECENT).click();
  await until(() => ids(dwl()), (v) => v[0] === second, '換組回來照新的順序');
});

test('WL-5-1 自動群組上沒有編輯、勾選、把手；右鍵只剩設提醒與備註', async () => {
  await tab(RECENT).click();
  await dwl().locator('.wl-auto-bar').waitFor({ state: 'visible' });
  const edit = dwl().locator('.wl-edit');
  await deskEdit(desk.page, dwl());
  assert.equal(await dwl().locator('tbody .wl-handle').count(), 0, '沒有把手');
  assert.equal(await dwl().locator('tbody .wl-remove').count(), 0, '沒有 ×');
  assert.equal(await dwl().locator('.wl-add').isVisible(), false, '沒有加入的輸入框');
  assert.equal(await dwl().locator('.wl-plus').isVisible(), false, '沒有「新增個股」');
  await edit.click();
  // Ctrl 點選不選取（不能移除、移到）
  const first = dwl().locator('tbody tr').first();
  await first.locator('td.wl-name').click({ modifiers: ['Control'] });
  assert.equal(await dwl().locator('tbody tr.picked').count(), 0, '沒有選取');
  // Delete 不移除（Ctrl 點那一下照樣切到那一檔，和一般群組點一下一樣）
  const before = await ids(dwl());
  await dwl().locator('.wl-scroll').press('Delete');
  await desk.page.waitForTimeout(300);
  assert.deepEqual(await ids(dwl()), before, 'Delete 沒有拿掉');
  await first.locator('td.wl-name').click({ button: 'right' });
  const menu = desk.page.locator('.wl-menu:not([hidden])');
  await menu.waitFor({ state: 'visible' });
  assert.deepEqual(await menu.locator('button:visible').allTextContents(), ['設提醒', '備註…']);
  await desk.page.keyboard.press('Escape');
});

test('WL-5-1「複製成一般群組」後可以編輯；來源再變時複製出來的不變', async () => {
  await tab(RECENT).click();
  const source = await ids(dwl());
  await dwl().locator('.wl-auto-copy').click();
  await desk.page.waitForFunction((n) => document.querySelector('[data-panel="watchlist"][data-link="A"] .wl-tabs [aria-selected=true]')?.textContent === n, COPY);
  const copied = await until(serverList, (l) => same(l[COPY], source), '伺服器上複製出來的群組和來源一樣');
  assert.equal(await dwl().locator('.wl-auto-bar').isVisible(), false, '複製出來的是一般群組');
  const edit = dwl().locator('.wl-edit');
  await deskEdit(desk.page, dwl());
  assert.equal(await dwl().locator('tbody .wl-handle').count(), source.length, '可以拖曳排序');
  await edit.click();
  // 再看一檔：最近看過變了，複製出來的不變
  await view('A005');
  await tab(RECENT).click();
  await until(() => ids(dwl()), (v) => v[0] === 'SIM:A005', '最近看過多了 A005');
  await desk.page.waitForTimeout(500);
  assert.deepEqual((await serverList())[COPY], copied[COPY]);
  await tab(COPY).click();
  assert.deepEqual(await ids(dwl()), copied[COPY]);
});

test('手機：最近看過跟著人走（電腦看過的也在）；群組列寫「自動」；編輯時自動群組沒有勾選圈', async () => {
  phone = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block' });
  const p = phone.page;
  await p.waitForSelector('.phone-list tr[data-instrument="SIM:A001"]', { timeout: 15_000 });
  await p.locator('.wl-grow-name').tap();
  const sheet = p.locator('dialog.wl-sheet');
  await sheet.waitFor({ state: 'visible' });
  const option = sheet.locator('button.wl-sheet-auto');
  assert.match((await option.locator('.wl-auto-tag').textContent()) ?? '', /自動/);
  await option.tap();
  await sheet.waitFor({ state: 'hidden' });
  const list = p.locator('.phone-list [data-panel="watchlist"]');
  await until(() => ids(list), (v) => v.slice(0, 4).join() === 'SIM:A005,SIM:A010,SIM:A011,SIM:A008', '手機的最近看過和電腦一樣');
  await list.locator('.wl-auto-bar').waitFor({ state: 'visible' });
  await p.locator('.wl-grow-edit').tap();
  await p.locator('.wl-grow-editing').waitFor({ state: 'visible' });
  assert.equal(await list.locator('tbody .wl-check').count(), 0, '沒有勾選圈');
  assert.equal(await list.locator('tbody .wl-handle').count(), 0, '沒有把手');
  assert.equal(await list.locator('.wl-select-bar').isVisible(), false);
  await p.locator('.wl-grow-done').tap();
  assert.deepEqual(phone.errors, []);
});
