// 網頁 App 的端對端測試：自選股編輯第 1 段（docs/tasks/watchlist-editing.md）的 WL-1-1～WL-1-6。
// 一台手機（iPhone 尺寸）、一台電腦連同一台伺服器；手機的 WebSocket 經過 Playwright 轉一手，可以扣住伺服器推的自選股變動，
// 做出「拿著舊的版本去存」的情況。移除的 10 秒復原等真的 10 秒。模擬行情的代號（A001⋯）與股名都是虛構的。
// 測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addToWatchlist, deskDone, deskEdit, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let phone: { context: BrowserContext; page: Page; errors: string[] };
let desk: { context: BrowserContext; page: Page; errors: string[] };
/** 手機現在收不收得到伺服器推的自選股變動。 */
let phoneHears = true;
const held: string[] = [];
let release: (() => void) | undefined;
/** 手機現在收不收得到自己送的指令的回覆（扣住的話，用來做出「回覆晚到」）。 */
let phoneHoldsResults = false;
const heldResults: string[] = [];
let releaseResults: (() => void) | undefined;
/** 手機送出去的每一則（看批次指令什麼時候真的送出）。 */
const phoneOut: string[] = [];

before(async () => {
  server = await startServer({ instruments: 520, startAt: '10:00' });
  browser = await launchBrowser();
  phone = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block' });
  await phone.page.routeWebSocket('**/ws', (ws) => {
    const upstream = ws.connectToServer();
    upstream.onMessage((m) => {
      if (typeof m === 'string' && m.includes('"watchlist.change"') && !phoneHears) { held.push(m); return; }
      if (typeof m === 'string' && m.includes('"watchlist.result"') && phoneHoldsResults) { heldResults.push(m); return; }
      ws.send(m);
    });
    ws.onMessage((m) => { if (typeof m === 'string') phoneOut.push(m); upstream.send(m); });
    release = () => { for (const m of held.splice(0)) ws.send(m); };
    releaseResults = () => { for (const m of heldResults.splice(0)) ws.send(m); };
  });
  await phone.page.reload();
  await phone.page.waitForSelector('.phone-list [data-panel="watchlist"]', { timeout: 15_000 });
  await addToWatchlist(phone.page, symbols(6));
  desk = await pairedPage(browser, server, DESKTOP);
  await desk.page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A006"]', { timeout: 15_000 });
});
after(async () => {
  await phone?.context.close();
  await desk?.context.close();
  await browser?.close();
  await server?.dispose();
});

const pwl = () => phone.page.locator('.phone-list [data-panel="watchlist"]');
const dwl = () => desk.page.locator('[data-panel="watchlist"][data-link="A"]');
const ids = (list: ReturnType<typeof pwl>) => list.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => (tr as HTMLElement).dataset.instrument));
const S = (...codes: string[]) => codes.map((c) => `SIM:${c}`);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

interface Shown { name: string; items: string[] }
/** 伺服器現在的清單。 */
const serverList = (page: Page): Promise<Shown[]> => page.evaluate(async () => {
  const res = await fetch('/api/watchlist', { cache: 'no-store' });
  const list = await res.json() as { groups: { name: string; items: string[] }[] };
  return list.groups.map((g) => ({ name: g.name, items: g.items }));
});
const serverGroup = async (page: Page, name: string) => (await serverList(page)).find((g) => g.name === name)?.items;
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** 模擬分頁進背景、回前景。 */
async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}
const phoneRow = (code: string) => pwl().locator(`tr[data-instrument="SIM:${code}"]`);
const deskRow = (code: string) => dwl().locator(`tr[data-instrument="SIM:${code}"] td.wl-name`);
/** 電腦切到某個群組。 */
async function deskTab(name: string): Promise<void> {
  await dwl().locator('.wl-tabs [role=tab]', { hasText: name }).click();
  await desk.page.waitForFunction((n) => document.querySelector('[data-panel="watchlist"][data-link="A"] .wl-tabs [aria-selected=true]')?.textContent === n, name);
}

test('WL-1-1 手機：編輯時勾 3 檔按「移到…」、當場新增一組放進去，重新整理後兩組的內容和伺服器的一樣；勾選、把手都在，沒有 ×', async () => {
  const { page } = phone;
  await page.locator('.wl-grow-edit').tap();
  await page.locator('.wl-grow-editing').waitFor({ state: 'visible' });
  const first = pwl().locator('tbody tr').first();
  assert.equal(await first.locator('.wl-check').isVisible(), true, '左邊有勾選圈');
  assert.equal(await first.locator('.wl-handle').isVisible(), true, '右邊有把手');
  assert.equal(await pwl().locator('.wl-remove').count(), 0, '沒有 ×');
  assert.equal(await pwl().locator('.wl-actions').isHidden(), true, '還沒勾，沒有動作列');
  await phoneRow('A002').locator('.wl-check').tap();
  await phoneRow('A003').tap(); // 點一列也是勾選
  await phoneRow('A005').locator('.wl-check').tap();
  assert.equal(await pwl().locator('.wl-select-count').textContent(), '已選 3 檔');
  assert.equal(await phoneRow('A002').locator('.wl-check').getAttribute('aria-checked'), 'true');
  assert.equal(await pwl().locator('.wl-actions').isVisible(), true);
  await pwl().locator('.wl-act-move').tap();
  const picker = page.locator('dialog.wl-picker');
  await picker.waitFor({ state: 'visible' });
  assert.equal(await picker.locator('.wl-picker-title').textContent(), '移 3 檔到…');
  await picker.locator('.wl-picker-new input').fill('持有');
  await picker.locator('.wl-picker-new button[type=submit]').tap();
  await picker.waitFor({ state: 'hidden' });
  await until(() => ids(pwl()), (v) => same(v, S('A001', 'A004', 'A006')), '原群組的 3 檔藏起來');
  assert.match(await pwl().locator('.wl-toast').textContent() ?? '', /已移 3 檔到「持有」/);
  assert.deepEqual(await serverGroup(page, '持有'), [], '10 秒內目標群組也還沒加（復原時什麼都不用拿掉）');
  assert.deepEqual(await serverGroup(page, '自選股'), S(...symbols(6)), '原群組 10 秒內還沒移除');
  await setHidden(page, true); // 切到背景：馬上送
  await until(() => serverGroup(page, '自選股'), (v) => same(v, S('A001', 'A004', 'A006')), '切到背景時送出', 3_000);
  await setHidden(page, false);
  await page.reload();
  await page.waitForSelector('.phone-list tbody tr[data-instrument="SIM:A006"]', { timeout: 15_000 });
  // 重新整理後先畫這台裝置上次存的，伺服器的到了才換掉。
  await until(() => ids(pwl()), (v) => same(v, S('A001', 'A004', 'A006')), '原群組換成伺服器的');
  await page.locator('.wl-grow-name').tap();
  const sheet = page.locator('dialog.wl-sheet');
  await sheet.waitFor({ state: 'visible' });
  await sheet.locator('button[role=option]', { hasText: '持有' }).tap();
  await until(() => ids(pwl()), (v) => same(v, S('A002', 'A003', 'A005')), '「持有」和伺服器一樣');
  await page.locator('.wl-grow-name').tap();
  await sheet.locator('button[role=option]', { hasText: '自選股' }).tap();
  await until(() => ids(pwl()), (v) => same(v, S('A001', 'A004', 'A006')), '換回自選股');
});

test('WL-1-2 電腦：移除 2 檔，10 秒內按復原，伺服器沒收到、順序不變；過了 10 秒才送出、復原不見；切到背景時馬上送出', async () => {
  const { page } = desk;
  await addToWatchlist(page, ['A007', 'A008', 'A009']);
  await until(() => ids(dwl()), (v) => same(v, S('A001', 'A004', 'A006', 'A007', 'A008', 'A009')), '電腦看到 6 檔');
  await deskRow('A004').click({ modifiers: ['Control'] });
  await deskRow('A007').click({ modifiers: ['Control'] });
  await dwl().locator('.wl-scroll').press('Delete');
  await until(() => ids(dwl()), (v) => same(v, S('A001', 'A006', 'A008', 'A009')), '兩檔先藏起來');
  assert.equal(await dwl().locator('.wl-toast-text').textContent(), '已移除 2 檔');
  await page.waitForTimeout(3_000);
  await dwl().locator('.wl-toast-undo').click();
  await until(() => ids(dwl()), (v) => same(v, S('A001', 'A004', 'A006', 'A007', 'A008', 'A009')), '復原之後回到原本的位置');
  assert.equal(await dwl().locator('.wl-toast').isHidden(), true);
  await page.waitForTimeout(8_000); // 原本的 10 秒過了
  assert.deepEqual(await serverGroup(page, '自選股'), S('A001', 'A004', 'A006', 'A007', 'A008', 'A009'), '伺服器沒收到移除、順序不變');

  await deskRow('A008').click();
  await deskRow('A009').click({ modifiers: ['Shift'] });
  const removedAt = Date.now(); // 按之前就記：按完才記的話，畫面的 10 秒早開始幾毫秒，會量到差一點點不到 10 秒
  await dwl().locator('.wl-scroll').press('Delete');
  await page.waitForTimeout(8_000);
  assert.deepEqual(await serverGroup(page, '自選股'), S('A001', 'A004', 'A006', 'A007', 'A008', 'A009'), '8 秒時還沒送');
  await until(() => serverGroup(page, '自選股'), (v) => same(v, S('A001', 'A004', 'A006', 'A007')), '10 秒後送出', 5_000);
  assert.ok(Date.now() - removedAt >= 10_000);
  await until(() => dwl().locator('.wl-toast').isHidden(), (h) => h, '復原的提示收起來');

  await deskRow('A007').click();
  await dwl().locator('.wl-scroll').press('Delete');
  await setHidden(page, true);
  await until(() => serverGroup(page, '自選股'), (v) => same(v, S('A001', 'A004', 'A006')), '切到背景時送出', 2_000);
  await setHidden(page, false);
});

test('WL-1-4 貼上「A020, A021\\n9999 A020」：認得 2 檔、不認得 9999、重複的只算一次；按新增後伺服器多 2 檔，不認得的留在輸入框', async () => {
  const { page } = desk;
  const input = dwl().locator('.wl-add input');
  await deskEdit(page, dwl());
  await input.fill('A020, A021\n9999 A020');
  assert.equal(await dwl().locator('.wl-paste').textContent(), '認得 2 檔・不認得 9999');
  assert.equal(await dwl().locator('.wl-add button[type=submit]').textContent(), '新增 2 檔');
  assert.deepEqual(await serverGroup(page, '自選股'), S('A001', 'A004', 'A006'), '按加入以前不送');
  await input.press('Enter');
  await until(() => serverGroup(page, '自選股'), (v) => same(v, S('A001', 'A004', 'A006', 'A020', 'A021')), '伺服器多 2 檔');
  await until(() => input.inputValue(), (v) => v === '9999', '不認得的留在輸入框');
  assert.equal(await dwl().locator('.wl-note').textContent(), '已新增 2 檔');
  await deskDone(dwl());
});

test('大盤指數第 1 段：輸入框打畫面上的代號 TAIEX 或代碼後面那段 IX0001 都認得是同一檔（模擬加權），只算一次；不送出', async () => {
  const { page } = desk;
  const input = dwl().locator('.wl-add input');
  await deskEdit(page, dwl());
  await input.fill('ix0001 TAIEX');
  assert.equal(await dwl().locator('.wl-paste').textContent(), '認得 1 檔');
  assert.equal(await dwl().locator('.wl-add button[type=submit]').textContent(), '新增 1 檔');
  await input.fill('');
  await deskDone(dwl());
});

test('WL-1-5 電腦：Ctrl 點選、Shift 點選、Delete、右鍵選單各一次，結果和手機同樣的操作一樣', async () => {
  const { page } = desk;
  await until(() => ids(dwl()), (v) => same(v, S('A001', 'A004', 'A006', 'A020', 'A021')), '電腦看到 5 檔');
  // Shift 點選一段、Ctrl 點選拿掉一檔：選了 A004、A020
  await deskRow('A004').click();
  await deskRow('A020').click({ modifiers: ['Shift'] });
  await deskRow('A006').click({ modifiers: ['Control'] });
  assert.deepEqual(await dwl().locator('tbody tr.picked').evaluateAll((trs) => trs.map((tr) => (tr as HTMLElement).dataset.instrument)), S('A004', 'A020'));
  // 右鍵選單：複製到「持有」（手機的「複製到…」一樣叫核心的 transfer）
  await deskRow('A020').click({ button: 'right' });
  const menu = page.locator('.wl-menu');
  await menu.waitFor({ state: 'visible' });
  assert.deepEqual(await menu.locator('button').allTextContents(), ['設提醒', '備註…', '移到…', '複製到…', '移除 2 檔']);
  await menu.getByRole('menuitem', { name: '複製到…' }).click();
  const picker = page.locator('dialog.wl-picker');
  await picker.waitFor({ state: 'visible' });
  assert.deepEqual(await picker.locator('.wl-sheet-name').allTextContents(), ['持有'], '不列自己這一組');
  await picker.locator('button[role=option]', { hasText: '持有' }).click();
  await until(() => serverGroup(page, '持有'), (v) => same(v, S('A002', 'A003', 'A005', 'A004', 'A020')), '複製到「持有」');
  assert.deepEqual(await serverGroup(page, '自選股'), S('A001', 'A004', 'A006', 'A020', 'A021'), '複製不動原群組');
  // 右鍵選單的「移除」：在沒選到的列上按右鍵，只移除那一檔
  await deskRow('A021').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '移除' }).click();
  await until(() => ids(dwl()), (v) => same(v, S('A001', 'A004', 'A006', 'A020')), '移除藏起來');
  await setHidden(page, true);
  await until(() => serverGroup(page, '自選股'), (v) => same(v, S('A001', 'A004', 'A006', 'A020')), '送出移除', 3_000);
  await setHidden(page, false);
  // 手機那邊看到一樣的結果
  await until(() => ids(pwl()), (v) => same(v, S('A001', 'A004', 'A006', 'A020')), '手機也一樣');
});

test('WL-1-3 移到：目標群組放不下（500 檔滿了）時一檔都不加，原群組的股票沒有被移除，畫面寫出原因', async () => {
  const { page } = desk;
  await deskEdit(page, dwl());
  await dwl().locator('.wl-new-group input').fill('滿');
  await dwl().locator('.wl-new-group button').click();
  await desk.page.waitForFunction(() => document.querySelector('[data-panel="watchlist"][data-link="A"] .wl-tabs [aria-selected=true]')?.textContent === '滿');
  const codes = symbols(500, 21);
  await dwl().locator('.wl-add input').fill(codes.join('\n'));
  assert.equal(await dwl().locator('.wl-paste').textContent(), '認得 500 檔');
  await dwl().locator('.wl-add input').press('Enter');
  await deskDone(dwl());
  await until(async () => (await serverGroup(page, '滿'))?.length, (n) => n === 500, '「滿」加到 500 檔', 60_000);
  await deskTab('自選股');
  await deskRow('A001').click();
  await deskRow('A001').click({ button: 'right' });
  await page.locator('.wl-menu').getByRole('menuitem', { name: '移到…' }).click();
  await page.locator('dialog.wl-picker button[role=option]', { hasText: '滿' }).click();
  await until(() => dwl().locator('.wl-message').textContent(), (t) => t === '「滿」放不下：一個群組最多 500 檔，還能加 0 檔', '寫出原因');
  assert.deepEqual(await serverGroup(page, '自選股'), S('A001', 'A004', 'A006', 'A020'), '原群組沒有被移除');
  assert.equal((await serverGroup(page, '滿'))?.length, 500);
  assert.deepEqual(await ids(dwl()), S('A001', 'A004', 'A006', 'A020'));
});

test('WL-1-6 手機：照幅度排好後「存成這個順序」，另一台收到的順序一樣；另一台先改過時被擋、拿到最新清單、畫面有提示', async () => {
  const { page } = phone;
  assert.equal(await page.locator('.wl-grow-editing').isHidden(), true, '重新整理過，不在編輯');
  assert.equal(await pwl().locator('.wl-sortbar').isHidden(), true, '沒在排序時沒有「存成這個順序」');
  await pwl().locator('.wl-sort[data-sort="pct"]').tap();
  await pwl().locator('.wl-sortbar').waitFor({ state: 'visible' });
  assert.equal(await pwl().locator('.wl-sortbar-text').textContent(), '照幅度由大到小');
  const sorted = await ids(pwl());
  await pwl().locator('.wl-save-sort').tap();
  await until(() => serverGroup(page, '自選股'), (v) => same(v, sorted), '伺服器存成畫面上的順序');
  await until(() => ids(dwl()), (v) => same(v, sorted), '另一台收到一樣的順序');
  assert.equal(await pwl().locator('.wl-message').textContent(), '已存成這個順序');
  await pwl().locator('.wl-sortbar').waitFor({ state: 'hidden' });

  // 手機收不到變動的時候，電腦加了一檔：手機拿著舊的版本存
  phoneHears = false;
  await addToWatchlist(desk.page, ['A030']);
  await until(() => serverGroup(page, '自選股'), (v) => !!v?.includes('SIM:A030'), '電腦加好了');
  await pwl().locator('.wl-sort[data-sort="last"]').tap();
  await pwl().locator('.wl-save-sort').tap();
  await until(() => pwl().locator('.wl-message').textContent(), (t) => t === '已被另一台裝置更新，畫面是最新的了，請再試一次', '畫面寫出被擋');
  await until(() => ids(pwl()), (v) => v.includes('SIM:A030'), '拿到最新的清單（多了 A030）');
  assert.deepEqual(await serverGroup(page, '自選股'), [...sorted, 'SIM:A030'], '伺服器的順序沒被蓋掉');
  phoneHears = true;
  release?.();
});

/** 用滑鼠把 from 那一列拖到 to 那一列的上面。 */
async function mouseDrag(page: Page, from: string, to: string): Promise<void> {
  const src = (await dwl().locator(`tr[data-instrument="${from}"]`).boundingBox())!;
  const dst = (await dwl().locator(`tr[data-instrument="${to}"]`).boundingBox())!;
  await page.mouse.move(src.x + 20, src.y + src.height / 2);
  await page.mouse.down();
  await page.mouse.move(src.x + 20, src.y + src.height / 2 - 10, { steps: 3 });
  await page.mouse.move(dst.x + 20, dst.y + 3, { steps: 8 });
  await page.mouse.up();
}

test('移除之後 10 秒內又加回同一檔：不會被移除，回到原本的位置', async () => {
  const { page } = desk;
  const before = (await serverGroup(page, '自選股'))!;
  await until(() => ids(dwl()), (v) => same(v, before), '電腦和伺服器一樣');
  const victim = before[1]!;
  await dwl().locator(`tr[data-instrument="${victim}"] td.wl-name`).click();
  await dwl().locator('.wl-scroll').press('Delete');
  await until(() => ids(dwl()), (v) => !v.includes(victim), '先藏起來');
  await deskEdit(desk.page, dwl());
  await dwl().locator('.wl-add input').fill(victim.split(':')[1]!);
  await dwl().locator('.wl-add input').press('Enter');
  await deskDone(dwl());
  await until(() => ids(dwl()), (v) => same(v, before), '又出現在原本的位置');
  await page.waitForTimeout(10_500);
  assert.deepEqual(await serverGroup(page, '自選股'), before, '伺服器沒有移除那一檔、順序不變');
  await until(() => dwl().locator('.wl-toast').isHidden(), (h) => h, '復原的提示收起來');
});

test('等著移除的時候拖曳排序：伺服器收下新的順序（藏著的那一檔留在原本的位置一起送），按復原回到那個位置', async () => {
  const { page } = desk;
  const before = (await serverGroup(page, '自選股'))!;
  const [a, hidden, , , last] = before as [string, string, string, string, string];
  await dwl().locator(`tr[data-instrument="${hidden}"] td.wl-name`).click();
  await dwl().locator('.wl-scroll').press('Delete');
  await until(() => ids(dwl()), (v) => !v.includes(hidden), '先藏起來');
  await mouseDrag(page, last, a); // 最後一檔拖到最上面
  const visible = [last, ...before.filter((x) => x !== last && x !== hidden)];
  await until(() => ids(dwl()), (v) => same(v, visible), '畫面照拖的順序');
  // 伺服器的順序：藏著的那一檔佔原本的第 2 個位置，其他照拖的順序
  const expected = [visible[0]!, hidden, ...visible.slice(1)];
  await until(() => serverGroup(page, '自選股'), (v) => same(v, expected), '伺服器收下新的順序（沒有被擋成 notSameItems）');
  assert.equal(await dwl().locator('.wl-note').textContent(), '');
  await dwl().locator('.wl-toast-undo').click();
  await until(() => ids(dwl()), (v) => same(v, expected), '復原之後那一檔回到它的位置');
  await page.waitForTimeout(10_500);
  assert.deepEqual(await serverGroup(page, '自選股'), expected, '伺服器沒有移除');
});

const code = (id: string) => id.split(':')[1]!;
/** 手機進入編輯（底部的搜尋鈕）、離開編輯（「完成」）。 */
async function phoneEdit(on: boolean): Promise<void> {
  if (on) await phone.page.locator('.wl-grow-edit').tap();
  else await phone.page.locator('.wl-grow-done').tap();
  await phone.page.locator('.wl-grow-editing').waitFor({ state: on ? 'visible' : 'hidden' });
}
/** 手機換到某個群組（底部的群組列）。 */
async function phoneGroup(name: string): Promise<void> {
  await phone.page.locator('.wl-grow-name').tap();
  const sheet = phone.page.locator('dialog.wl-sheet');
  await sheet.waitFor({ state: 'visible' });
  await sheet.locator('button[role=option]', { hasText: name }).tap();
  await sheet.waitFor({ state: 'hidden' });
}

test('電腦移除一檔、還在等 10 秒時另一台已經把它移除了：電腦再加回來會真的送出去，伺服器有那一檔（獨立查核第 1 輪 R3）', async () => {
  const before = (await serverGroup(desk.page, '自選股'))!;
  await until(() => ids(dwl()), (v) => same(v, before), '電腦和伺服器一樣');
  const x = before.at(-1)!;
  await dwl().locator(`tr[data-instrument="${x}"] td.wl-name`).click();
  await dwl().locator('.wl-scroll').press('Delete');
  await until(() => ids(dwl()), (v) => !v.includes(x), '電腦先藏起來');
  // 手機把同一檔移除、馬上送出
  await phoneEdit(true);
  await phoneRow(code(x)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-remove').tap();
  await setHidden(phone.page, true);
  await until(() => serverGroup(desk.page, '自選股'), (v) => !v?.includes(x), '手機送出移除', 3_000);
  await setHidden(phone.page, false);
  await phoneEdit(false);
  await desk.page.waitForTimeout(500); // 電腦收到變動
  await deskEdit(desk.page, dwl());
  await dwl().locator('.wl-add input').fill(code(x));
  await dwl().locator('.wl-add input').press('Enter');
  await deskDone(dwl());
  await until(() => serverGroup(desk.page, '自選股'), (v) => !!v?.includes(x), '電腦真的送了加入');
  await until(() => ids(dwl()), (v) => v.includes(x), '電腦畫面上有那一檔');
  await desk.page.waitForTimeout(10_500);
  assert.ok((await serverGroup(desk.page, '自選股'))!.includes(x), '10 秒後也沒被移除');
});

test('兩台同時反方向搬同一檔（兩組都有；電腦「自選股」→「持有」、手機「持有」→「自選股」）：都送出之後那一檔還留在一邊，不會兩邊都不見（獨立查核第 1 輪 R1）', async () => {
  const mine = (await serverGroup(desk.page, '自選股'))!;
  const held0 = (await serverGroup(desk.page, '持有'))!;
  const x = mine.find((id) => !held0.includes(id))!;
  await until(() => ids(dwl()), (v) => same(v, mine), '電腦和伺服器一樣');
  // 先複製一份到「持有」：兩組都有
  await deskRow(code(x)).click();
  await deskRow(code(x)).click({ button: 'right' });
  await desk.page.locator('.wl-menu').getByRole('menuitem', { name: '複製到…' }).click();
  await desk.page.locator('dialog.wl-picker button[role=option]', { hasText: '持有' }).click();
  await until(() => serverGroup(desk.page, '持有'), (v) => !!v?.includes(x), '「持有」也有');
  // 電腦：「自選股」→「持有」（等 10 秒）
  await deskRow(code(x)).click();
  await deskRow(code(x)).click({ button: 'right' });
  await desk.page.locator('.wl-menu').getByRole('menuitem', { name: '移到…' }).click();
  await desk.page.locator('dialog.wl-picker button[role=option]', { hasText: '持有' }).click();
  await until(() => dwl().locator('.wl-toast-text').textContent(), (t) => t === '已移 1 檔到「持有」（1 檔已經在了）', '電腦的復原提示');
  // 手機：「持有」→「自選股」（等 10 秒）
  await phoneGroup('持有');
  await until(() => ids(pwl()), (v) => v.includes(x), '手機的「持有」有那一檔');
  await phoneEdit(true);
  await phoneRow(code(x)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-move').tap();
  await phone.page.locator('dialog.wl-picker button[role=option]', { hasText: '自選股' }).tap();
  await until(() => pwl().locator('.wl-toast-text').textContent(), (t) => t === '已移 1 檔到「自選股」（1 檔已經在了）', '手機的復原提示');
  // 電腦先送：「自選股」拿掉；手機再送：加回「自選股」、才從「持有」拿掉
  await setHidden(desk.page, true);
  await until(() => serverGroup(desk.page, '自選股'), (v) => !v?.includes(x), '電腦送出', 3_000);
  await setHidden(desk.page, false);
  await phone.page.waitForTimeout(500);
  await setHidden(phone.page, true);
  await until(() => serverGroup(desk.page, '持有'), (v) => !v?.includes(x), '手機送出', 3_000);
  await setHidden(phone.page, false);
  assert.ok((await serverGroup(desk.page, '自選股'))!.includes(x), '那一檔在「自選股」');
  await phoneEdit(false);
  await phoneGroup('自選股');
});

test('手機「移到…」新增群組，回覆還沒到就取消、再打開一次：晚到的回覆不會替這一次選好、也不會搬（獨立查核第 1 輪 R5）', async () => {
  const { page } = phone;
  const mine = (await serverGroup(page, '自選股'))!;
  await until(() => ids(pwl()), (v) => v.length === mine.length, '手機和伺服器一樣');
  await phoneEdit(true);
  await pwl().locator('tbody tr').first().locator('.wl-check').tap();
  await pwl().locator('.wl-act-move').tap();
  const picker = page.locator('dialog.wl-picker');
  await picker.waitFor({ state: 'visible' });
  await picker.locator('.wl-picker-new input').fill('晚到');
  phoneHoldsResults = true;
  await picker.locator('.wl-picker-new button[type=submit]').tap();
  await until(async () => (await serverList(page)).some((g) => g.name === '晚到'), (v) => v, '伺服器建好了「晚到」');
  await picker.locator('.wl-picker-cancel').tap();
  await picker.waitFor({ state: 'hidden' });
  await pwl().locator('.wl-act-move').tap();
  await picker.waitFor({ state: 'visible' });
  assert.equal(await picker.locator('.wl-picker-new button[type=submit]').isDisabled(), false, '這一次也能新增（不等上一次的回覆；第 2 輪 5）');
  phoneHoldsResults = false;
  releaseResults?.();
  await page.waitForTimeout(800);
  assert.equal(await picker.isVisible(), true, '第二次打開的還在等使用者選');
  assert.deepEqual(await serverGroup(page, '晚到'), [], '沒有搬進「晚到」');
  assert.deepEqual(await serverGroup(page, '自選股'), mine);
  await picker.locator('.wl-picker-cancel').tap();
  await picker.waitFor({ state: 'hidden' });
  await phoneEdit(false);
});

test('手機編輯時也能長按設提醒；放開那一下不算勾選（獨立查核第 1 輪建議 3）', async () => {
  const { page } = phone;
  await phoneEdit(true);
  const row = pwl().locator('tbody tr').nth(1);
  const box = (await row.boundingBox())!;
  const pos = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await row.evaluate((td, p) => {
    td.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 31, button: 0, clientX: p.x, clientY: p.y, isPrimary: true }));
  }, pos);
  await page.waitForTimeout(600);
  await page.locator('.wl-menu').waitFor({ state: 'visible' });
  assert.deepEqual(await page.locator('.wl-menu button:not([hidden])').allTextContents(), ['設提醒', '備註…']);
  await row.evaluate((td, p) => {
    td.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 31, button: 0, clientX: p.x, clientY: p.y, isPrimary: true }));
  }, pos);
  assert.equal(await row.locator('.wl-check').getAttribute('aria-checked'), 'false', '放開不算勾選');
  await page.keyboard.press('Escape');
  await page.locator('.wl-menu').waitFor({ state: 'hidden' });
  await phoneEdit(false);
});

test('電腦：只選一檔時按 Esc 也取消選取', async () => {
  const first = dwl().locator('tbody tr').first();
  await first.locator('td.wl-name').click();
  await until(() => dwl().locator('tbody tr.picked').count(), (n) => n === 1, '選了一檔');
  await dwl().locator('.wl-scroll').press('Escape');
  await until(() => dwl().locator('tbody tr.picked').count(), (n) => n === 0, '取消選取');
});

test('電腦用觸控長按另一列：先改成只選那一列，選單的「移除」是那一列（獨立查核第 2 輪 6）', async () => {
  const { page } = desk;
  const rowsNow = await ids(dwl());
  await deskRow(code(rowsNow[0]!)).click();
  const b = dwl().locator(`tr[data-instrument="${rowsNow[1]}"]`);
  const box = (await b.boundingBox())!;
  const pos = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await b.evaluate((tr, p) => {
    tr.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 41, button: 0, clientX: p.x, clientY: p.y, isPrimary: true }));
  }, pos);
  await page.waitForTimeout(600);
  await page.locator('.wl-menu').waitFor({ state: 'visible' });
  await b.evaluate((tr, p) => {
    tr.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 41, button: 0, clientX: p.x, clientY: p.y, isPrimary: true }));
  }, pos);
  assert.deepEqual(await dwl().locator('tbody tr.picked').evaluateAll((trs) => trs.map((tr) => (tr as HTMLElement).dataset.instrument)), [rowsNow[1]]);
  await page.keyboard.press('Escape');
  await page.locator('.wl-menu').waitFor({ state: 'hidden' });
  await dwl().locator('.wl-scroll').press('Escape');
});

test('還在等著移除時另一台移除了同一檔、這台還沒收到變動就加回來：照樣送出加入，伺服器有那一檔（獨立查核第 2 輪 3）', async () => {
  const before = (await serverGroup(phone.page, '自選股'))!;
  await until(() => ids(pwl()), (v) => v.length === before.length, '手機和伺服器一樣');
  const x = before.at(-1)!;
  await phoneEdit(true);
  await phoneRow(code(x)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-remove').tap();
  await until(() => ids(pwl()), (v) => !v.includes(x), '手機先藏起來');
  phoneHears = false; // 手機收不到電腦的變動
  await until(() => ids(dwl()), (v) => same(v, before), '電腦和伺服器一樣');
  await deskRow(code(x)).click();
  await dwl().locator('.wl-scroll').press('Delete');
  await setHidden(desk.page, true);
  await until(() => serverGroup(desk.page, '自選股'), (v) => !v?.includes(x), '電腦送出移除', 3_000);
  await setHidden(desk.page, false);
  await pwl().locator('.wl-add input').fill(code(x));
  await pwl().locator('.wl-add input').press('Enter');
  await until(() => serverGroup(desk.page, '自選股'), (v) => !!v?.includes(x), '手機真的送了加入', 5_000);
  phoneHears = true;
  release?.();
  await until(() => ids(pwl()), (v) => v.includes(x), '手機畫面上有那一檔');
  await phoneEdit(false);
});

test('移除送出去、結果還沒回來時另一台又加回同一檔：結果晚到也不會把它從畫面拿掉（獨立查核第 1 輪 R4）', async () => {
  const before = (await serverGroup(phone.page, '自選股'))!;
  await until(() => ids(pwl()), (v) => same([...v].sort(), [...before].sort()), '手機和伺服器一樣');
  const x = before[0]!;
  await phoneEdit(true);
  await phoneRow(code(x)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-remove').tap();
  phoneHoldsResults = true; // 扣住手機的結果，變動照常收
  await setHidden(phone.page, true);
  await until(() => serverGroup(desk.page, '自選股'), (v) => !v?.includes(x), '手機送出移除', 3_000);
  await addToWatchlist(desk.page, [code(x)]);
  await until(() => serverGroup(desk.page, '自選股'), (v) => !!v?.includes(x), '電腦加回來');
  await phone.page.waitForTimeout(500); // 手機收到「又加回來」的變動
  phoneHoldsResults = false;
  releaseResults?.();
  await setHidden(phone.page, false);
  await phone.page.waitForTimeout(800);
  assert.ok((await ids(pwl())).includes(x), '手機畫面上還有那一檔');
  await phoneEdit(false);
});

test('移到一個群組後，10 秒內把那個群組刪掉、切到背景一起送出：股票留在原群組，不會兩邊都不見（獨立查核第 2 輪 2）', async () => {
  const { page } = desk;
  await deskTab('自選股');
  const mine = (await serverGroup(page, '自選股'))!;
  await until(() => ids(dwl()), (v) => same(v, mine), '電腦和伺服器一樣');
  const x = mine[0]!;
  await deskRow(code(x)).click();
  await deskRow(code(x)).click({ button: 'right' });
  await page.locator('.wl-menu').getByRole('menuitem', { name: '移到…' }).click();
  const picker = page.locator('dialog.wl-picker');
  await picker.locator('.wl-picker-new input').fill('暫放');
  await picker.locator('.wl-picker-new button[type=submit]').click();
  await until(() => dwl().locator('.wl-toast-text').textContent(), (t) => t === '已移 1 檔到「暫放」', '復原提示');
  assert.deepEqual(await serverGroup(page, '暫放'), [], '10 秒內還沒加');
  await deskEdit(page, dwl());
  const id = await dwl().locator('.wl-group').evaluateAll((lis) => lis.find((li) => li.querySelector<HTMLInputElement>('input')?.value === '暫放')?.getAttribute('data-group') ?? null);
  await dwl().locator(`.wl-group[data-group="${id}"]`).getByRole('button', { name: '刪除群組' }).click();
  await dwl().locator('.wl-banner').getByRole('button', { name: '刪除' }).click();
  await setHidden(page, true);
  await until(async () => (await serverList(page)).some((g) => g.name === '暫放'), (v) => !v, '「暫放」刪掉了', 3_000);
  await page.waitForTimeout(800);
  await setHidden(page, false);
  assert.ok((await serverGroup(page, '自選股'))!.includes(x), '那一檔留在「自選股」');
  assert.equal(await dwl().locator('.wl-message').textContent(), '沒有移到「暫放」：目標群組刪掉了');
  await deskDone(dwl());
});

test('目標群組 500 檔、其中一檔正等著移除：再複製一檔過去還是放不下（主程式交出等著移除的那幾檔；獨立查核第 1 輪 R6）', async () => {
  const { page } = desk;
  await deskTab('滿');
  await dwl().locator('tbody tr').first().locator('td.wl-name').click();
  await dwl().locator('.wl-scroll').press('Delete');
  await deskTab('自選股');
  const x = (await ids(dwl()))[0]!;
  await deskRow(code(x)).click();
  await deskRow(code(x)).click({ button: 'right' });
  await page.locator('.wl-menu').getByRole('menuitem', { name: '複製到…' }).click();
  await page.locator('dialog.wl-picker button[role=option]', { hasText: '滿' }).click();
  await until(() => dwl().locator('.wl-message').textContent(), (t) => t === '「滿」放不下：一個群組最多 500 檔，還能加 0 檔', '寫出放不下');
  await dwl().locator('.wl-toast-undo').click();
  assert.equal((await serverGroup(page, '滿'))?.length, 500);
});

test('移到之後馬上換到目標群組：等著的移到現在送，看得到剛移過去的', async () => {
  const { page } = desk;
  await deskTab('自選股');
  const mine = (await serverGroup(page, '自選股'))!;
  await until(() => ids(dwl()), (v) => same(v, mine), '電腦和伺服器一樣');
  const x = mine.at(-1)!;
  await deskRow(code(x)).click();
  await deskRow(code(x)).click({ button: 'right' });
  await page.locator('.wl-menu').getByRole('menuitem', { name: '移到…' }).click();
  await page.locator('dialog.wl-picker button[role=option]', { hasText: '持有' }).click();
  await until(() => dwl().locator('.wl-toast-text').textContent(), (t) => t?.startsWith('已移 1 檔到「持有」') ?? false, '復原提示');
  await deskTab('持有');
  await until(() => ids(dwl()), (v) => v.includes(x), '「持有」看得到', 3_000);
  await until(() => serverGroup(page, '自選股'), (v) => !v?.includes(x), '原群組移除了', 3_000);
  await deskTab('自選股');
});

test('目標群組有一批移除還在送（結果還沒回來），緊接著把同一檔移到那一組：等那一批做完才送，股票不會兩邊都不見（獨立查核第 4 輪 1）', async () => {
  const mine = (await serverGroup(desk.page, '自選股'))!;
  const held0 = (await serverGroup(desk.page, '持有'))!;
  const x = mine.find((id) => !held0.includes(id))!;
  const y = held0.find((id) => !mine.includes(id))!;
  // 「持有」也放一份 X
  await deskTab('自選股');
  await deskRow(code(x)).click();
  await deskRow(code(x)).click({ button: 'right' });
  await desk.page.locator('.wl-menu').getByRole('menuitem', { name: '複製到…' }).click();
  await desk.page.locator('dialog.wl-picker button[role=option]', { hasText: '持有' }).click();
  await until(() => serverGroup(desk.page, '持有'), (v) => !!v?.includes(x), '「持有」也有 X');
  // 手機：在「持有」移除 Y、X，送出時扣住結果（第一檔的結果沒回來，這一批還在送）
  await phoneGroup('持有');
  await until(() => ids(pwl()), (v) => v.includes(x) && v.includes(y), '手機的「持有」有 X、Y');
  await phoneEdit(true);
  await phoneRow(code(y)).locator('.wl-check').tap();
  await phoneRow(code(x)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-remove').tap();
  await phoneEdit(false);
  phoneHoldsResults = true;
  await setHidden(phone.page, true);
  await until(() => serverGroup(desk.page, '持有'), (v) => !v?.includes(y), '送出了移除 Y', 3_000);
  await setHidden(phone.page, false);
  // 緊接著在「自選股」把 X 移到「持有」、送出
  await phoneGroup('自選股');
  await phoneEdit(true);
  await phoneRow(code(x)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-move').tap();
  await phone.page.locator('dialog.wl-picker button[role=option]', { hasText: '持有' }).tap();
  await until(() => pwl().locator('.wl-toast-text').textContent(), (t) => t?.startsWith('已移 1 檔到「持有」') ?? false, '復原提示');
  const sentBefore = phoneOut.length;
  await setHidden(phone.page, true);
  // 切到背景時就交給主程式了，但排在還沒回結果的那一批後面：還沒送（不用固定等一段時間，第 1 段第 5 輪的建議 ③）
  assert.ok(!phoneOut.slice(sentBefore).some((m) => m.includes('"moveItems"')), '前一批的結果回來前不送');
  phoneHoldsResults = false;
  releaseResults?.();
  await until(() => serverGroup(desk.page, '自選股'), (v) => !v?.includes(x), '移到送完', 5_000);
  await setHidden(phone.page, false);
  assert.ok((await serverGroup(desk.page, '持有'))!.includes(x), 'X 在「持有」');
  await phoneEdit(false);
});

test('移到送出時目標群組放不下（另一台剛把目標群組放到 499）：伺服器一步做完，兩組都不動，畫面照實寫（正式的主程式；第 5 段的批次指令）', async () => {
  const { page } = desk;
  // 「滿」先拿掉兩檔：剩 498
  await deskTab('滿');
  const full = (await serverGroup(page, '滿'))!;
  await deskRow(code(full[0]!)).click();
  await deskRow(code(full[1]!)).click({ modifiers: ['Shift'] });
  await dwl().locator('.wl-scroll').press('Delete');
  await setHidden(page, true);
  await until(async () => (await serverGroup(page, '滿'))?.length, (n) => n === 498, '「滿」剩 498 檔', 5_000);
  await setHidden(page, false);
  // 電腦：「自選股」兩檔移到「滿」（498＋2，預檢過了，等 10 秒）
  await deskTab('自選股');
  const mine = (await serverGroup(page, '自選股'))!;
  const [p, q] = mine.filter((id) => !full.includes(id));
  await deskRow(code(p!)).click();
  await deskRow(code(q!)).click({ modifiers: ['Control'] });
  await deskRow(code(q!)).click({ button: 'right' });
  await page.locator('.wl-menu').getByRole('menuitem', { name: '移到…' }).click();
  await page.locator('dialog.wl-picker button[role=option]', { hasText: '滿' }).click();
  await until(() => dwl().locator('.wl-toast-text').textContent(), (t) => t === '已移 2 檔到「滿」', '復原提示');
  // 另一台（手機）先放一檔進「滿」：499
  await phoneGroup('滿');
  await addToWatchlist(phone.page, [code(full[0]!)]);
  await until(async () => (await serverGroup(page, '滿'))?.length, (n) => n === 499, '「滿」499 檔');
  // 電腦送出：放不下，整批不做
  await setHidden(page, true);
  await until(() => dwl().locator('.wl-message').textContent(), (t) => t === '沒有移到「滿」：這個群組滿了（最多 500 檔）', '畫面寫出沒移到', 5_000);
  await setHidden(page, false);
  const after = (await serverGroup(page, '自選股'))!;
  assert.ok(after.includes(p!) && after.includes(q!), '原群組兩檔都在');
  assert.equal((await serverGroup(page, '滿'))?.length, 499, '目標群組一檔都沒加');
  await phoneGroup('自選股');
});

test('貼上的一串裡有剛移除、還在等 10 秒的那一檔：整批被拒絕時，那一檔照原本的移除（獨立查核第 1 輪 4）', async () => {
  const { page } = desk;
  await deskTab('滿');
  const full = (await serverGroup(page, '滿'))!;
  assert.equal(full.length, 499);
  const r = full.at(-1)!;
  await deskRow(code(r)).click();
  await dwl().locator('.wl-scroll').press('Delete');
  await until(() => ids(dwl()), (v) => !v.includes(r), '那一檔先藏起來');
  // 貼那一檔和兩檔不在「滿」裡的：伺服器上是 499＋2，放不下，整批不加
  const extra = (await serverGroup(page, '自選股'))!.filter((id) => !full.includes(id)).slice(0, 2);
  await deskEdit(desk.page, dwl());
  await dwl().locator('.wl-add input').fill([r, ...extra].map(code).join(' '));
  await dwl().locator('.wl-add input').press('Enter');
  await deskDone(dwl());
  await until(() => dwl().locator('.wl-note').first().textContent(), (t) => t?.startsWith('沒有加進去') ?? false, '畫面寫沒加進去');
  await until(() => ids(dwl()), (v) => !v.includes(r), '那一檔還在等著移除');
  await setHidden(page, true);
  await until(async () => (await serverGroup(page, '滿'))?.length, (n) => n === 498, '那一檔照原本的移除', 5_000);
  await setHidden(page, false);
  assert.ok(!(await serverGroup(page, '滿'))!.includes(r));
});

test('同上，但等結果的時候那一批移除已經送出去了（切到背景）：被拒絕後不補送移除，那一檔留著、畫面看得到（拒絕是舊消息，補送可能刪掉另一台剛加的；獨立查核第 3 輪 3）', async () => {
  const { page } = desk;
  await phoneGroup('滿');
  const full = (await serverGroup(page, '滿'))!;
  const r = full.at(-1)!;
  await phoneEdit(true);
  await phoneRow(code(r)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-remove').tap();
  await until(() => ids(pwl()), (v) => !v.includes(r), '那一檔先藏起來');
  // 貼那一檔和 3 檔不在「滿」裡的：498＋3 放不下。結果先扣住
  const extra = symbols(20).filter((c) => !full.includes(`SIM:${c}`)).slice(0, 3);
  phoneHoldsResults = true;
  const sentBefore = phoneOut.length;
  await pwl().locator('.wl-add input').fill([code(r), ...extra].join(' '));
  await pwl().locator('.wl-add input').press('Enter');
  await until(async () => phoneOut.slice(sentBefore).some((m) => m.includes('"addItems"')), (v) => v, '加入送出去了');
  // 等結果的時候切到背景：那一批移除（拿掉那一檔之後是空的）送出去了
  await setHidden(phone.page, true);
  await setHidden(phone.page, false);
  phoneHoldsResults = false;
  releaseResults?.();
  await until(() => pwl().locator('.wl-note').first().textContent(), (t) => t?.startsWith('沒有加進去') ?? false, '畫面寫沒加進去');
  await until(() => ids(pwl()), (v) => v.includes(r), '那一檔又出現在畫面上');
  // 不補送的事只能等一段時間看
  await phone.page.waitForTimeout(1500);
  assert.ok((await serverGroup(page, '滿'))!.includes(r), '伺服器上那一檔還在');
  assert.ok(!phoneOut.slice(sentBefore).some((m) => m.includes('"removeItems"')), '沒有送移除');
  await phoneEdit(false);
});

test('前一批移除還在送（結果還沒回來）、下一批切到背景時交出去了但還沒開始：按復原照樣復原，那一批沒送（第 1 段第 5 輪的建議 ②）', async () => {
  await phoneGroup('自選股');
  const mine = (await serverGroup(desk.page, '自選股'))!;
  const shown = await until(() => ids(pwl()), (v) => v.length >= 2 && v.every((id) => mine.includes(id!)), '手機那幾檔伺服器上都有');
  const [y, z] = shown.slice(-2) as string[];
  await phoneEdit(true);
  await phoneRow(code(y!)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-remove').tap();
  phoneHoldsResults = true;
  await setHidden(phone.page, true);
  await until(() => serverGroup(desk.page, '自選股'), (v) => !v?.includes(y!), '第一批送出了', 3_000);
  await setHidden(phone.page, false);
  // 第二批：移除 Z，切到背景交出去（排在第一批後面）
  await phoneRow(code(z!)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-remove').tap();
  const sentBefore = phoneOut.length;
  await setHidden(phone.page, true);
  await setHidden(phone.page, false);
  await until(() => pwl().locator('.wl-toast-text').textContent(), (t) => t === '已移除 1 檔', '第二批的復原提示還在');
  await pwl().locator('.wl-toast-undo').tap();
  await until(() => ids(pwl()), (v) => v.includes(z!), 'Z 又出現', 3_000);
  assert.equal(await pwl().locator('.wl-message').textContent().then((t) => t ?? ''), '', '沒有寫「已經送出去了」');
  phoneHoldsResults = false;
  releaseResults?.();
  await until(() => ids(pwl()), (v) => !v.includes(y!) && v.includes(z!), '第一批做完、Z 還在');
  assert.ok((await serverGroup(desk.page, '自選股'))!.includes(z!), '伺服器上 Z 還在');
  // 第三批：再移除一檔、送出去、等伺服器做完。一批做完才送下一批，第二批要是會送，一定在這一批之前（獨立查核第 1 輪 14）
  const w = (await ids(pwl())).find((id) => id !== z && id !== y)!;
  await phoneRow(code(w)).locator('.wl-check').tap();
  await pwl().locator('.wl-act-remove').tap();
  await setHidden(phone.page, true);
  await until(() => serverGroup(desk.page, '自選股'), (v) => !v?.includes(w), '第三批做完', 5_000);
  await setHidden(phone.page, false);
  const removals = phoneOut.slice(sentBefore).filter((m) => m.includes('"removeItems"'));
  assert.equal(removals.length, 1, '只送了第三批');
  assert.ok(!removals[0]!.includes(z!), '第二批（Z）沒送');
  assert.ok((await serverGroup(desk.page, '自選股'))!.includes(z!), '伺服器上 Z 還在');
  await phoneEdit(false);
});

test('移到「持有」還在等 10 秒時又把那一檔加回原本的群組：留在原本的群組、不移過去（第 1 段的行為；獨立查核第 2 輪）', async () => {
  const { page } = desk;
  await deskTab('自選股');
  const held = (await serverGroup(page, '持有')) ?? [];
  const x = (await ids(dwl())).find((id) => id && !held.includes(id))!;
  await deskRow(code(x)).click();
  await deskRow(code(x)).click({ button: 'right' });
  await page.locator('.wl-menu').getByRole('menuitem', { name: '移到…' }).click();
  await page.locator('dialog.wl-picker button[role=option]', { hasText: '持有' }).click();
  await until(() => ids(dwl()), (v) => !v.includes(x), '那一檔先藏起來');
  await deskEdit(desk.page, dwl());
  await dwl().locator('.wl-add input').fill(code(x));
  await dwl().locator('.wl-add input').press('Enter');
  await deskDone(dwl());
  await until(() => ids(dwl()), (v) => v.includes(x), '加回來又出現');
  await setHidden(page, true);
  // 等著的「移到」現在送：拿掉那一檔之後是空的，什麼都不送（沒送的事只能等一段時間）
  await page.waitForTimeout(1500);
  await setHidden(page, false);
  assert.ok((await serverGroup(page, '自選股'))!.includes(x), '還在原本的群組');
  assert.ok(!(await serverGroup(page, '持有'))!.includes(x), '沒有移過去');
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(phone.errors, []);
  assert.deepEqual(desk.errors, []);
});
