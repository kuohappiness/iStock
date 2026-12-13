// 網頁 App 的端對端測試：第一批 3b 自選股多群組（docs/tasks/first-release-batch1.md）的 B1-3-4～B1-3-6，加上拖曳排序與移除。
// 兩台裝置（兩個瀏覽器環境）連同一台伺服器；第二台的 WebSocket 經過 Playwright 轉一手，可以扣住伺服器推的自選股變動，
// 做出「拿著舊的版本去改」的情況。刪除的 10 秒復原等真的 10 秒。
// 測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addToWatchlist, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let a: { context: BrowserContext; page: Page; errors: string[] };
let b: { context: BrowserContext; page: Page; errors: string[] };
/** 第二台現在收不收得到伺服器推的自選股變動。 */
let bHearsChanges = true;
/** 第二台現在收不收得到自己指令的結果（扣住時連變動也扣住：模擬送出去之後連線就斷了）。 */
let bHearsReplies = true;
const held: string[] = [];

before(async () => {
  server = await startServer({ instruments: 50, startAt: '10:00' });
  browser = await launchBrowser();
  a = await pairedPage(browser, server, DESKTOP);
  await addToWatchlist(a.page, symbols(5));
  b = await pairedPage(browser, server, DESKTOP);
  await b.page.routeWebSocket('**/ws', (ws) => {
    const upstream = ws.connectToServer();
    upstream.onMessage((m) => {
      if (typeof m === 'string' && m.includes('"watchlist.change"') && (!bHearsChanges || !bHearsReplies)) { held.push(m); return; }
      if (typeof m === 'string' && m.includes('"watchlist.result"') && !bHearsReplies) { held.push(m); return; }
      ws.send(m);
    });
    ws.onMessage((m) => upstream.send(m));
  });
  await b.page.reload();
  await b.page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A005"]', { timeout: 15_000 });
});
after(async () => {
  await a?.context.close();
  await b?.context.close();
  await browser?.close();
  await server?.dispose();
});

const wl = (page: Page) => page.locator('[data-panel="watchlist"][data-link="A"]');
const tabNames = (page: Page) => wl(page).locator('.wl-tabs [role=tab]:not(.wl-tab-auto)').allTextContents();
const rowsOf = (page: Page) => wl(page).locator('tbody tr').evaluateAll((trs) => trs.map((tr) => tr.getAttribute('data-instrument')));
const note = (page: Page) => wl(page).locator('.wl-note');
const banner = (page: Page) => wl(page).locator('.wl-banner');

interface Shown { name: string; items: (string | null)[] }
/** 伺服器現在的清單（裝置的 cookie 拿得到）。 */
const serverList = async (page: Page): Promise<Shown[]> =>
  page.evaluate(async () => {
    const res = await fetch('/api/watchlist', { cache: 'no-store' });
    const list = await res.json() as { groups: { name: string; items: string[] }[] };
    return list.groups.map((g) => ({ name: g.name, items: g.items }));
  });
/** 畫面上每個群組（一個一個點開）的名稱與股票。 */
async function shown(page: Page): Promise<Shown[]> {
  const out: Shown[] = [];
  const names = await tabNames(page);
  for (let i = 0; i < names.length; i++) {
    await wl(page).locator('.wl-tabs [role=tab]:not(.wl-tab-auto)').nth(i).click();
    await page.waitForFunction((n) => document.querySelector('[data-panel="watchlist"][data-link="A"] .wl-tabs [aria-selected=true]')?.textContent === n, names[i]);
    out.push({ name: names[i]!, items: await rowsOf(page) });
  }
  return out;
}
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);

async function edit(page: Page, on: boolean): Promise<void> {
  const button = wl(page).locator('.wl-edit');
  if ((await button.getAttribute('aria-pressed')) !== String(on)) await button.click();
}
async function createGroup(page: Page, name: string): Promise<void> {
  await edit(page, true);
  await wl(page).locator('.wl-new-group input').fill(name);
  await wl(page).locator('.wl-new-group button').click();
  await page.waitForFunction((n) => document.querySelector('[data-panel="watchlist"][data-link="A"] .wl-tabs [aria-selected=true]')?.textContent === n, name);
}
/** 群組清單裡名稱是 name 的那一列（看輸入框現在的值）。 */
async function groupItem(page: Page, name: string) {
  const id = await wl(page).locator('.wl-group').evaluateAll((lis, n) => lis.find((li) => li.querySelector<HTMLInputElement>('input')?.value === n)?.getAttribute('data-group') ?? null, name);
  assert.ok(id, `群組清單裡沒有「${name}」`);
  return wl(page).locator(`.wl-group[data-group="${id}"]`);
}

/** 用滑鼠把 from 那一列拖到 to 那一列的上面。 */
async function mouseDrag(page: Page, from: string, to: string): Promise<void> {
  const src = (await wl(page).locator(`tr[data-instrument="${from}"]`).boundingBox())!;
  const dst = (await wl(page).locator(`tr[data-instrument="${to}"]`).boundingBox())!;
  await page.mouse.move(src.x + 20, src.y + src.height / 2);
  await page.mouse.down();
  await page.mouse.move(src.x + 20, src.y + src.height / 2 - 10, { steps: 3 });
  await page.mouse.move(dst.x + 20, dst.y + 3, { steps: 8 });
  await page.mouse.up();
}

/** 模擬分頁進背景、回前景。 */
async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('B1-3-4 新增、改名、排序群組，拖曳排序股票，再刪除一個群組：重新整理後和伺服器的一樣，另一台也一樣', async () => {
  const { page } = a;
  await createGroup(page, '長期');
  await addToWatchlist(page, ['A010', 'A011', 'A012']);
  assert.deepEqual(await rowsOf(page), ['SIM:A010', 'SIM:A011', 'SIM:A012'], '加進現在看的「長期」');

  const name = (await groupItem(page, '長期')).locator('input');
  await name.fill('長線');
  await name.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="watchlist"][data-link="A"] .wl-tabs [role=tab]:not(.wl-tab-auto)')].some((t) => t.textContent === '長線'));

  await (await groupItem(page, '長線')).getByRole('button', { name: '往前移' }).click();
  await until(() => tabNames(page), (t) => same(t, ['長線', '自選股']), '群組的順序');

  // 滑鼠直接拖（不用編輯）：A012 拖到最上面
  await edit(page, false);
  await mouseDrag(page, 'SIM:A012', 'SIM:A010');
  await until(() => serverList(page), (l) => same(l[0]?.items, ['SIM:A012', 'SIM:A010', 'SIM:A011']), '伺服器的順序');
  assert.deepEqual(await rowsOf(page), ['SIM:A012', 'SIM:A010', 'SIM:A011']);

  // 刪掉一個群組：確認，離開看盤的頁面時馬上送
  await createGroup(page, '暫時');
  await (await groupItem(page, '暫時')).getByRole('button', { name: '刪除群組' }).click();
  assert.match(await banner(page).textContent() ?? '', /刪除群組「暫時」？這個群組是空的。/);
  await banner(page).getByRole('button', { name: '刪除' }).click();
  await page.evaluate(() => { location.hash = '#/settings'; });
  await until(() => serverList(page), (l) => !l.some((g) => g.name === '暫時'), '伺服器刪掉「暫時」', 5_000);
  await page.evaluate(() => { location.hash = '#/'; });

  const expected = await serverList(page);
  assert.deepEqual(expected, [{ name: '長線', items: ['SIM:A012', 'SIM:A010', 'SIM:A011'] }, { name: '自選股', items: symbols(5).map((s) => `SIM:${s}`) }]);
  await page.reload();
  await page.waitForSelector('[data-panel="watchlist"] .wl-tabs [role=tab]:not(.wl-tab-auto)');
  assert.deepEqual(await shown(page), expected, '重新整理之後');
  await until(() => tabNames(b.page), (t) => same(t, ['長線', '自選股']), '另一台的群組');
  assert.deepEqual(await shown(b.page), expected, '另一台');
});

test('B1-3-5 刪除要確認、寫出名稱與檔數；10 秒內按復原，伺服器沒收到、群組都在', async () => {
  const { page } = a;
  await edit(page, true);
  await (await groupItem(page, '自選股')).getByRole('button', { name: '刪除群組' }).click();
  assert.match(await banner(page).textContent() ?? '', /刪除群組「自選股」？裡面的 5 檔會一起刪掉。/);
  await banner(page).getByRole('button', { name: '取消' }).click();
  assert.equal(await banner(page).isHidden(), true);
  assert.deepEqual(await tabNames(page), ['長線', '自選股']);

  await (await groupItem(page, '自選股')).getByRole('button', { name: '刪除群組' }).click();
  await banner(page).getByRole('button', { name: '刪除' }).click();
  await until(() => tabNames(page), (t) => same(t, ['長線']), '群組先藏起來');
  await page.waitForTimeout(3_000);
  await banner(page).getByRole('button', { name: '復原' }).click();
  await until(() => tabNames(page), (t) => same(t, ['長線', '自選股']), '復原之後又出現');
  await page.waitForTimeout(8_000); // 原本的 10 秒過了
  assert.ok((await serverList(page)).some((g) => g.name === '自選股' && g.items.length === 5), '伺服器沒有刪');
  assert.ok((await tabNames(b.page)).includes('自選股'), '另一台也還在');
});

test('B1-3-5 過了 10 秒才送出、復原按鈕不見；切到背景時馬上送出', async () => {
  const { page } = a;
  await createGroup(page, '十秒');
  await (await groupItem(page, '十秒')).getByRole('button', { name: '刪除群組' }).click();
  await banner(page).getByRole('button', { name: '刪除' }).click();
  const confirmedAt = Date.now();
  await page.waitForTimeout(8_000);
  assert.ok((await serverList(page)).some((g) => g.name === '十秒'), '8 秒時還沒送');
  await until(() => serverList(page), (l) => !l.some((g) => g.name === '十秒'), '10 秒後送出', 5_000);
  assert.ok(Date.now() - confirmedAt >= 10_000);
  await until(() => banner(page).isHidden(), (h) => h, '復原的提示收起來');

  await createGroup(page, '背景');
  await (await groupItem(page, '背景')).getByRole('button', { name: '刪除群組' }).click();
  await banner(page).getByRole('button', { name: '刪除' }).click();
  await setHidden(page, true);
  await until(() => serverList(page), (l) => !l.some((g) => g.name === '背景'), '切到背景時送出', 2_000);
  await setHidden(page, false);
});

test('B1-3-5 另一台在這 10 秒裡加了一檔：刪除被擋，群組與那一檔都在，畫面寫出現在的檔數、請再確認', async () => {
  const { page } = a;
  await createGroup(page, '共用');
  await addToWatchlist(page, ['A020']);
  await (await groupItem(page, '共用')).getByRole('button', { name: '刪除群組' }).click();
  assert.match(await banner(page).textContent() ?? '', /裡面的 1 檔/);
  await banner(page).getByRole('button', { name: '刪除' }).click();
  // 另一台加一檔到「共用」
  await until(() => tabNames(b.page), (t) => t.includes('共用'), '另一台看到「共用」');
  await wl(b.page).locator('.wl-tabs [role=tab]:not(.wl-tab-auto)', { hasText: '共用' }).click();
  await addToWatchlist(b.page, ['A021']);
  await setHidden(page, true); // 不等 10 秒
  await setHidden(page, false);
  await until(() => banner(page).textContent(), (t) => /「共用」剛被另一台裝置改過，現在有 2 檔。還要刪除嗎？/.test(t ?? ''), '請再確認');
  const list = await serverList(page);
  assert.deepEqual(list.find((g) => g.name === '共用')?.items, ['SIM:A020', 'SIM:A021']);
  assert.ok((await tabNames(page)).includes('共用'), '群組又出現');
  // 再確認一次就刪得掉
  await banner(page).getByRole('button', { name: '刪除' }).click();
  await setHidden(page, true);
  await setHidden(page, false);
  await until(() => serverList(page), (l) => !l.some((g) => g.name === '共用'), '再確認之後刪掉', 5_000);
});

test('B1-3-6 拿著舊的版本改名、拖曳排序：後到的被擋、收到最新的清單、畫面寫出來；另一台的改動沒有不見', async () => {
  const { page } = a;
  await until(() => tabNames(b.page), (t) => same(t, ['長線', '自選股']), '另一台跟上');
  await wl(b.page).locator('.wl-tabs [role=tab]:not(.wl-tab-auto)', { hasText: '長線' }).click();
  await edit(b.page, true);
  const bName = (await groupItem(b.page, '長線')).locator('input');
  await bName.focus(); // 開始改的時候是這一版
  bHearsChanges = false;
  await wl(page).locator('.wl-tabs [role=tab]:not(.wl-tab-auto)', { hasText: '長線' }).click();
  await addToWatchlist(page, ['A030']);
  await bName.fill('改壞的名稱');
  await bName.press('Enter');
  await until(() => note(b.page).textContent(), (t) => /已被另一台裝置更新/.test(t ?? ''), '改名被擋的提示');
  let list = await serverList(page);
  assert.equal(list[0]?.name, '長線', '名稱沒被蓋掉');
  assert.deepEqual(list[0]?.items, ['SIM:A012', 'SIM:A010', 'SIM:A011', 'SIM:A030']);
  await until(() => rowsOf(b.page), (r) => r.includes('SIM:A030'), '被擋的那台拿到最新的清單');
  assert.equal(await bName.inputValue(), '長線');

  // 拖曳排序：B 還是收不到變動，A 又加一檔；B 拿舊的版本拖
  await addToWatchlist(page, ['A031']);
  await edit(b.page, false);
  await mouseDrag(b.page, 'SIM:A011', 'SIM:A012');
  await until(() => note(b.page).textContent(), (t) => /已被另一台裝置更新/.test(t ?? ''), '排序被擋的提示');
  list = await serverList(page);
  assert.deepEqual(list[0]?.items, ['SIM:A012', 'SIM:A010', 'SIM:A011', 'SIM:A030', 'SIM:A031'], '伺服器的順序沒變、A031 還在');
  await until(() => rowsOf(b.page), (r) => same(r, list[0]?.items), '被擋的那台照最新的清單畫回去');
  bHearsChanges = true;
  held.length = 0;
});

test('編輯時的把手與移除鈕：把手拖曳排序、移除一檔', async () => {
  const { page } = a;
  await wl(page).locator('.wl-tabs [role=tab]:not(.wl-tab-auto)', { hasText: '長線' }).click();
  await edit(page, true);
  const handle = wl(page).locator('tr[data-instrument="SIM:A031"] .wl-handle');
  // 電腦版的自選股在左欄上半，編輯時清單只露出幾列：先捲到看得到再拖
  await handle.scrollIntoViewIfNeeded();
  const src = (await handle.boundingBox())!;
  const dst = (await wl(page).locator('tr[data-instrument="SIM:A012"]').boundingBox())!;
  await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
  await page.mouse.down();
  await page.mouse.move(src.x + src.width / 2, dst.y + 3, { steps: 8 });
  await page.mouse.up();
  await until(() => serverList(page), (l) => l[0]?.items[0] === 'SIM:A031', '把手拖到最上面');
  await wl(page).locator('tr[data-instrument="SIM:A030"] .wl-remove').click();
  // 移除一樣 10 秒內可以復原（自選股第 1 段）：切到背景讓它馬上送
  await until(() => rowsOf(page), (r) => !r.includes('SIM:A030'), '先藏起來');
  await setHidden(page, true);
  await until(() => serverList(page), (l) => !l[0]!.items.includes('SIM:A030'), '移除 A030');
  await setHidden(page, false);
  assert.deepEqual(await rowsOf(page), ['SIM:A031', 'SIM:A012', 'SIM:A010', 'SIM:A011']);
  await edit(page, false);
});

test('B1-3-6 改名帶的是開始改的時候那一版：改到一半另一台加了一檔（這台也收到了），送出去還是被擋', async () => {
  const { page } = a;
  await until(() => tabNames(b.page), (t) => same(t, ['長線', '自選股']), '另一台跟上');
  await edit(b.page, true);
  const bName = (await groupItem(b.page, '自選股')).locator('input');
  await bName.focus();
  await wl(page).locator('.wl-tabs [role=tab]:not(.wl-tab-auto)', { hasText: '自選股' }).click();
  await addToWatchlist(page, ['A032']);
  await until(async () => (await groupItem(b.page, '自選股')).locator('.wl-group-count').textContent(), (t) => t === '6 檔', '另一台收到變動');
  await bName.fill('趁亂改名');
  await bName.press('Enter');
  await until(() => note(b.page).textContent(), (t) => /已被另一台裝置更新/.test(t ?? ''), '改名被擋');
  assert.ok((await serverList(page)).some((g) => g.name === '自選股'));
  await edit(b.page, false);
});

test('滑鼠拖到表格外面放開（最後一列下面、別的面板上）：照放開的位置存好，不會卡住，之後還拖得動；點一下照常切換', async () => {
  const { page } = a;
  await createGroup(page, '短');
  await addToWatchlist(page, ['A040', 'A041', 'A042']);
  await edit(page, false);
  const box = async (id: string) => (await wl(page).locator(`tr[data-instrument="${id}"]`).boundingBox())!;
  // 拖 A040 到最後一列下面 60 px 放開
  let src = await box('SIM:A040');
  let last = await box('SIM:A042');
  await page.mouse.move(src.x + 20, src.y + src.height / 2);
  await page.mouse.down();
  await page.mouse.move(src.x + 20, last.y + last.height + 60, { steps: 10 });
  await page.mouse.up();
  await until(() => serverList(page), (l) => same(l.find((g) => g.name === '短')?.items, ['SIM:A041', 'SIM:A042', 'SIM:A040']), '拖到最後面');
  assert.equal(await wl(page).locator('tr.dragging').count(), 0, '沒有卡在拖曳中');
  // 不按鍵把滑鼠移回清單：不會跟著跑
  await page.mouse.move(src.x + 20, src.y + 5, { steps: 5 });
  assert.deepEqual(await rowsOf(page), ['SIM:A041', 'SIM:A042', 'SIM:A040']);
  // 再拖一次，放在 K 線圖上
  src = await box('SIM:A042');
  const chart = (await page.locator('[data-panel="kline"][data-link="A"]').boundingBox())!;
  await page.mouse.move(src.x + 20, src.y + src.height / 2);
  await page.mouse.down();
  await page.mouse.move(src.x + 20, src.y - 40, { steps: 6 });
  // 放開的位置：K 線圖上、高度在第一列的中線上面（拖的那一列放到第一個）
  const firstRow = (await wl(page).locator('tbody tr').first().boundingBox())!;
  const dropY = firstRow.y + 2;
  assert.ok(dropY > chart.y && dropY < chart.y + chart.height && chart.x + 100 < chart.x + chart.width, 'K 線圖要在第一列的旁邊');
  await page.mouse.move(chart.x + 100, dropY, { steps: 6 });
  await page.mouse.up();
  await until(() => serverList(page), (l) => same(l.find((g) => g.name === '短')?.items, ['SIM:A042', 'SIM:A041', 'SIM:A040']), '放在別的面板上也照放開前的位置');
  assert.equal(await wl(page).locator('tr.dragging').count(), 0);
  // 點一下照常切換個股
  await wl(page).locator('tr[data-instrument="SIM:A041"]').click();
  await page.waitForFunction(() => /SIM:A041 /.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
});

test('按下去沒拖、移到表頭放開：之後滑鼠經過清單不會自己開始拖，順序不變', async () => {
  const { page } = a;
  const before = await rowsOf(page);
  const first = (await wl(page).locator('tbody tr').first().boundingBox())!;
  await page.mouse.move(first.x + 20, first.y + 2);
  await page.mouse.down();
  await page.mouse.move(first.x + 20, first.y - 2, { steps: 2 });
  await page.mouse.up();
  const third = (await wl(page).locator('tbody tr').nth(2).boundingBox())!;
  await page.mouse.move(third.x + 20, third.y + third.height / 2, { steps: 6 });
  await page.mouse.click(third.x + 20, third.y + third.height / 2);
  await page.waitForTimeout(500);
  assert.deepEqual(await rowsOf(page), before);
  assert.deepEqual((await serverList(page)).find((g) => g.name === '短')?.items, before);
  // 拖到一半，滑鼠的鍵在瀏覽器外面放開（收不到放開的事件）：下一次移動看到鍵已經放開，就當成放開
  await page.evaluate(() => window.addEventListener('pointerdown', (e) => { (window as unknown as { pid: number }).pid = e.pointerId; }, { once: true, capture: true }));
  await page.mouse.move(first.x + 20, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(first.x + 20, third.y + third.height / 2 + 4, { steps: 6 });
  assert.equal(await wl(page).locator('tr.dragging').count(), 1, '拖曳開始了');
  await page.evaluate((y) => window.dispatchEvent(new PointerEvent('pointermove', { pointerId: (window as unknown as { pid: number }).pid, pointerType: 'mouse', buttons: 0, clientY: y, bubbles: true })), third.y + third.height / 2 + 4);
  assert.equal(await wl(page).locator('tr.dragging').count(), 0, '當成放開了');
  const moved = await rowsOf(page);
  assert.notDeepEqual(moved, before);
  await until(() => serverList(page), (l) => same(l.find((g) => g.name === '短')?.items, moved), '照放開的位置存好');
  await page.mouse.up();
});

test('長清單捲到下面拖曳、移除：捲動的位置不變（不會跳回選取的那一列）', async () => {
  const { page } = a;
  await createGroup(page, '長清單');
  await addToWatchlist(page, symbols(30));
  await edit(page, false);
  await wl(page).locator('tr[data-instrument="SIM:A001"]').click();
  const scroller = wl(page).locator('.wl-scroll');
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const top = await scroller.evaluate((el) => el.scrollTop);
  assert.ok(top > 100, `要捲得動（${top}）`);
  await mouseDrag(page, 'SIM:A030', 'SIM:A029');
  await until(() => serverList(page), (l) => l.find((g) => g.name === '長清單')?.items.at(-2) === 'SIM:A030', '伺服器的順序');
  await page.waitForTimeout(300);
  // 清單上面「已加入 N 檔」那一行收起來時捲動區變高、最下面能捲到的位置跟著變小（左欄的自選股比較矮時看得到，電腦版第 1 段）：比的是捲得到的位置
  const after = await scroller.evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
  assert.ok(Math.abs(after.top - Math.min(top, after.max)) <= 2, `拖完沒被捲走（${JSON.stringify({ top, after })}）`);
  await edit(page, true);
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const top2 = await scroller.evaluate((el) => el.scrollTop);
  await wl(page).locator('tr[data-instrument="SIM:A028"] .wl-remove').click();
  await setHidden(page, true);
  await until(() => serverList(page), (l) => !l.find((g) => g.name === '長清單')!.items.includes('SIM:A028'), '移除');
  await setHidden(page, false);
  await page.waitForTimeout(300);
  const after2 = await scroller.evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
  assert.ok(Math.abs(after2.top - Math.min(top2, after2.max)) <= 40, `移除之後沒被捲回上面（${JSON.stringify({ top2, after2 })}）`);
  await edit(page, false);
});

test('B1-3-5 刪除送出去之後沒等到回應（像是切到背景、連線斷了）：重拿清單，伺服器刪掉了就當成刪掉，不寫「沒有刪掉」', async () => {
  const p = b.page;
  await until(() => tabNames(p), (t) => t.includes('短'), '另一台看到「短」');
  await edit(p, true);
  await (await groupItem(p, '短')).getByRole('button', { name: '刪除群組' }).click();
  await banner(p).getByRole('button', { name: '刪除' }).click();
  bHearsReplies = false;
  await setHidden(p, true);
  await setHidden(p, false);
  await until(() => serverList(p), (l) => !l.some((g) => g.name === '短'), '伺服器刪掉', 5_000);
  await p.waitForTimeout(11_000); // 等指令的 10 秒逾時
  bHearsReplies = true;
  held.length = 0;
  await until(() => banner(p).isHidden(), (h) => h, '提示收起來');
  assert.ok(!(await tabNames(p)).includes('短'), '群組沒有又出現');
  assert.doesNotMatch(await note(p).textContent() ?? '', /沒有刪掉/);
  await edit(p, false);
});

test('等著刪除的時候排序別的群組，再按復原：群組回到原本的位置', async () => {
  const { page } = a;
  await until(() => tabNames(page), (t) => same(t, ['長線', '自選股', '長清單']), '三個群組');
  await edit(page, true);
  await (await groupItem(page, '長線')).getByRole('button', { name: '刪除群組' }).click();
  await banner(page).getByRole('button', { name: '刪除' }).click();
  await until(() => tabNames(page), (t) => same(t, ['自選股', '長清單']), '藏起來');
  await (await groupItem(page, '長清單')).getByRole('button', { name: '往前移' }).click();
  await until(() => tabNames(page), (t) => same(t, ['長清單', '自選股']), '排好');
  // 鍵盤按的話焦點留在清單裡（不是掉到最外面）
  await (await groupItem(page, '長清單')).getByRole('button', { name: '往後移' }).focus();
  await page.keyboard.press('Enter');
  await until(() => tabNames(page), (t) => same(t, ['自選股', '長清單']), '鍵盤排好');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.wl-group') !== null), true, '焦點還在群組清單裡');
  await banner(page).getByRole('button', { name: '復原' }).click();
  await until(() => tabNames(page), (t) => same(t, ['長線', '自選股', '長清單']), '復原之後在原本的位置');
  await edit(page, false);
});

test('一個刪除還在等 10 秒時問刪別的群組：按取消，前一個還能復原；按刪除，前一個馬上送出', async () => {
  const { page } = a;
  await createGroup(page, '甲');
  await createGroup(page, '乙');
  await (await groupItem(page, '甲')).getByRole('button', { name: '刪除群組' }).click();
  await banner(page).getByRole('button', { name: '刪除' }).click();
  const confirmedAt = Date.now();
  await until(() => tabNames(page), (t) => !t.includes('甲'), '甲藏起來');
  // 問刪乙：寫出甲就不能復原了；按取消，甲的復原回來，伺服器還有甲
  await (await groupItem(page, '乙')).getByRole('button', { name: '刪除群組' }).click();
  assert.match((await banner(page).textContent()) ?? '', /「甲」就不能復原了/);
  await banner(page).getByRole('button', { name: '取消' }).click();
  await banner(page).getByRole('button', { name: '復原' }).waitFor();
  assert.ok((await serverList(page)).some((g) => g.name === '甲'), '取消之後甲還沒送');
  // 再問一次、按刪除：甲馬上送出（不等原本的 10 秒），乙等著、可以復原
  await (await groupItem(page, '乙')).getByRole('button', { name: '刪除群組' }).click();
  await banner(page).getByRole('button', { name: '刪除' }).click();
  await until(() => serverList(page), (l) => !l.some((g) => g.name === '甲'), '甲送出去了', 3_000);
  assert.ok(Date.now() - confirmedAt < 9_000, '是按刪除乙時送的，不是 10 秒到了');
  assert.ok((await serverList(page)).some((g) => g.name === '乙'), '乙還在等');
  await banner(page).getByRole('button', { name: '復原' }).click();
  await until(() => tabNames(page), (t) => t.includes('乙'), '乙復原了');
  await page.waitForTimeout(500);
  assert.ok((await serverList(page)).some((g) => g.name === '乙'));
  await edit(page, false);
});

test('手機（觸控）：編輯時用把手拖曳排序；不在把手上的手指拖動是捲動，不會排序', async () => {
  const phone = await pairedPage(browser, server, { ...devices['iPhone 13'] });
  try {
    const p = phone.page;
    await p.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A031"]', { timeout: 15_000 });
    const cdp = await phone.context.newCDPSession(p);
    const touchDrag = async (x: number, fromY: number, toY: number) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: fromY }] });
      for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: fromY + ((toY - fromY) * i) / 10 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    const before = (await serverList(p))[0]!.items;
    // 不在編輯：手指在列上拖，順序不變
    const row = (await p.locator('tr[data-instrument="SIM:A011"]').boundingBox())!;
    const top = (await p.locator('tr[data-instrument="SIM:A031"]').boundingBox())!;
    await touchDrag(row.x + 40, row.y + row.height / 2, top.y + 3);
    await p.waitForTimeout(500);
    assert.deepEqual((await serverList(p))[0]!.items, before);
    // 編輯：拿把手把 A011 拖到最上面
    // 手機的編輯從底部快捷列的「搜尋／編輯」進去
    await p.locator('.tabbar [data-tab="search"]').tap();
    const handle = (await p.locator('tr[data-instrument="SIM:A011"] .wl-handle').boundingBox())!;
    const first = (await p.locator('tr[data-instrument="SIM:A031"]').boundingBox())!;
    await touchDrag(handle.x + handle.width / 2, handle.y + handle.height / 2, first.y + 3);
    await until(() => serverList(p), (l) => l[0]?.items[0] === 'SIM:A011', '把手拖到最上面');
    await p.locator('.phone-edit-done').tap();
    assert.deepEqual(phone.errors, []);
  } finally {
    await phone.context.close();
  }
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(a.errors, []);
  assert.deepEqual(b.errors, []);
});
