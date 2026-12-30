// 網頁 App 的端對端測試：美股第 3 段的搜尋與加進自選股（docs/tasks/us-stocks.md）。伺服器多一個自編的美股市場
// （apps/server/tests/support/us-server.ts），整份清單在伺服器；查商品資料故意慢 1.5 秒，看得到「先加進去、名稱晚一點才到」。
// 代號搜尋、自選股的輸入框、貼一串代號三個入口；台股的不等伺服器，已經列出來的不動。
// 測試照順序跑。跑法：pnpm build:web && node --test apps/web/e2e/us-search.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { deskDone, deskEdit, launchBrowser, pairedPage, startServer } from './harness.ts';
import type { E2EServer } from './harness.ts';

const DELAY = '1500';
const SPY_ID = 'US:SPY';
let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];
/** 問過伺服器的（q 或 codes）；hold 不是 undefined 時先卡著不回；down 是連不上。 */
const asked: string[] = [];
let hold: Promise<void> | undefined;
let down = false;

async function watchSearch(p: Page): Promise<void> {
  await p.route('**/api/search?*', async (route) => {
    asked.push(new URL(route.request().url()).searchParams.toString());
    await hold;
    if (down) await route.abort(); else await route.continue();
  });
}
/** 卡住伺服器的回答，回傳放行的函式。 */
function holdSearch(): () => void {
  let release!: () => void;
  hold = new Promise<void>((r) => { release = r; });
  return () => { hold = undefined; release(); };
}

type Found = { instrument: string; symbol: string };
const TW_A001: Found = { instrument: 'SIM:A001', symbol: 'A001' }, AAPL: Found = { instrument: 'US:AAPL', symbol: 'AAPL' };
/** 下一次問 q 的時候回這幾檔。只認 q 一樣的：前一次打的字晚問出去，不會把這一份用掉。 */
const answerOnce = (q: string, found: Found[]) => page.route(
  (url) => url.pathname === '/api/search' && url.searchParams.get('q') === q,
  async (route) => { await hold; await route.fulfill({ json: { instruments: found.map((i) => ({ ...i, name: i.symbol, kind: 'stock', priceDecimals: 4, tickRule: 'us-stock' })) } }); }, { times: 1 });

before(async () => {
  process.env.US_DETAILS_DELAY = DELAY;
  server = await startServer({ instruments: 30, startAt: '13:00', main: fileURLToPath(new URL('../../server/tests/support/us-server.ts', import.meta.url)) });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, { viewport: { width: 1536, height: 864 }, serviceWorkers: 'block' }));
  page.setDefaultTimeout(10_000);
  await watchSearch(page);
});
after(async () => {
  delete process.env.US_DETAILS_DELAY;
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const palette = () => page.locator('dialog.palette');
const rows = (selector: string) => page.locator(selector).evaluateAll((list) => list.map((li) => (li as HTMLElement).dataset.instrument ?? (li as HTMLElement).dataset.id));
const found = () => rows('dialog.palette [role=option]');
const waitFound = (id: string) => page.locator(`dialog.palette [data-instrument="${id}"]`).waitFor();
const wl = () => page.locator('[data-panel="watchlist"][data-link="A"]').first();
const row = (id: string, p = page) => p.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"]`);
const caption = (text: string) => page.waitForFunction((t) => document.querySelector('.pl-caption')?.textContent === t, text);
const note = (selector: string, text: string) => page.waitForFunction(([s, t]) => document.querySelector(s!)?.textContent === t, [selector, text]);

test('一個群組都沒有時第一次加：自動建一組，只寫新增幾檔', async () => {
  await deskEdit(page, wl());
  await wl().locator('.wl-add input').fill('A001 A002');
  await wl().locator('.wl-add input').press('Enter');
  await row('SIM:A002').waitFor();
  await note('[data-panel="watchlist"] .wl-note', '已新增 2 檔');
  await wl().locator('.wl-add input').fill('');
  await deskDone(wl());
});

test('代號搜尋：打的代號一樣的排第一、標「美股」，名稱還沒查到的不重複寫代號；台股的不等伺服器', async () => {
  assert.deepEqual(asked, [], '加兩檔認得的，不問伺服器');
  await page.keyboard.press('Control+k');
  const release = holdSearch();
  await page.keyboard.type('spy');
  await caption('搜尋中…');
  release();
  await waitFound('US:SPY');
  assert.equal((await found())[0], 'US:SPY');
  const first = page.locator('dialog.palette [role=option]').first();
  assert.deepEqual([await first.locator('.pl-symbol').textContent(), await first.locator('.pl-name').textContent(), await first.locator('.pl-kind').textContent()], ['SPY', '', '美股']);
  assert.deepEqual(asked, ['q=SPY'], '一個字一個字打，停下來才問一次');
});

test('伺服器晚回：台股的先列出來，美股的接在後面；選著的、已經列出來的都不動', async () => {
  const release = holdSearch();
  await page.locator('.pl-input').fill('A00');
  assert.equal((await found()).length, 9, '不等伺服器');
  release();
  // 伺服器回一檔已經列出來的、一檔沒有的
  const answers = holdSearch();
  await answerOnce('A0', [TW_A001, AAPL]);
  await page.locator('.pl-input').fill('A0');
  const before = await found();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const top = () => page.locator('.pl-list').evaluate((el) => el.scrollTop);
  await page.locator('.pl-list').evaluate((el) => { el.scrollTop = 120; });
  const scrolled = await top();
  assert.ok(scrolled > 0);
  answers();
  await waitFound('US:AAPL');
  assert.equal(await top(), scrolled, '捲到哪裡就停在哪裡');
  assert.deepEqual(await found(), [...before, 'US:AAPL'], '重複的不列兩次');
  assert.equal(await page.locator('dialog.palette [aria-selected=true]').getAttribute('data-instrument'), before[2]);
});

test('打完馬上按 Enter：等伺服器回來才切過去，不會說找不到；今日走勢與報價跟著換', async () => {
  const release = holdSearch();
  await page.locator('.pl-input').fill('nvda');
  await page.keyboard.press('Enter');
  assert.equal(await palette().evaluate((d) => (d as HTMLDialogElement).open), true);
  release();
  await palette().waitFor({ state: 'hidden' });
  await page.waitForFunction(() => /US:NVDA /.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
  // 等的時候改了字：前一次的 Enter 不算
  await page.keyboard.press('Control+k');
  assert.deepEqual((await found())[0], 'US:NVDA', '最近選過的列得出來');
  const again = holdSearch();
  await page.locator('.pl-input').fill('spy');
  await page.keyboard.press('Enter');
  await page.locator('.pl-input').fill('A003');
  again();
  await page.waitForTimeout(400);
  assert.equal(await palette().evaluate((d) => (d as HTMLDialogElement).open), true);
  // 裝置上找得到的不等：伺服器還卡著就切過去
  const slow = holdSearch();
  await page.locator('.pl-input').fill('A004');
  await page.keyboard.press('Enter');
  await palette().waitFor({ state: 'hidden' });
  slow();
  await page.keyboard.press('Control+k');
});

test('選了一檔馬上再打開、馬上打字：上一次關閉的收尾晚到，也不會把正在問伺服器的取消掉', async () => {
  // 瀏覽器把 dialog 的 close 事件排到下一個畫面才送；畫面忙的時候，重新打開、打好字了它才到。這裡在同一個工作裡做完，每次都會碰到
  await page.locator('.pl-input').fill('A004');
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('.pl-input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, cancelable: true }));
    input.value = 'spy';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await waitFound('US:SPY');
  assert.equal(await page.locator('.pl-input').inputValue(), 'spy');
  // 按了 Enter 還在等，就關掉再打開：上一次的不算了，選群組的選單馬上能用
  const release = holdSearch();
  await page.locator('.pl-input').fill('nvda');
  await page.keyboard.press('Enter');
  const group = page.locator('.pl-group select');
  assert.equal(await group.isDisabled(), true);
  await page.evaluate(() => { for (let i = 0; i < 2; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, cancelable: true })); });
  assert.equal(await group.isDisabled(), false);
  release();
  await page.waitForTimeout(200);
  assert.deepEqual([await palette().evaluate((d) => (d as HTMLDialogElement).open), await page.locator('.pl-input').inputValue()], [true, '']);
});

test('從代號搜尋加進自選股：先加進去，名稱與價格自己補上', async () => {
  await page.locator('.pl-input').fill('spy');
  await waitFound('US:SPY');
  await page.keyboard.press('Shift+Enter');
  await note('.pl-note', '已把 SPY 加進「自選股」');
  await row(SPY_ID).waitFor();
  // 名稱還沒到先寫代號，到了換成英文名、代號在滑鼠停著的說明裡
  assert.match(await row(SPY_ID).locator('.wl-name-text').textContent() ?? '', /^(SPY|Sample 500 ETF)$/);
  await page.waitForFunction((id) => { const r = document.querySelector(`tr[data-instrument="${id}"]`); const n = r?.querySelector<HTMLElement>('.wl-name-text'); return n?.textContent === 'Sample 500 ETF' && n.title === 'Sample 500 ETF SPY' && /^\d{3}\.\d\d/.test(r?.querySelector('.wl-c-last')?.textContent ?? ''); }, SPY_ID, { timeout: 15_000 });
  await page.keyboard.press('Escape');
});

test('自選股的輸入框：候選接在後面、標「美股」，Enter 加進去；整個代號打完馬上按 Enter 也加得進去', async () => {
  await deskEdit(page, wl());
  const input = wl().locator('.wl-add input');
  await input.fill('qq');
  await wl().locator('.wl-suggest [data-id="US:QQQ"]').waitFor();
  assert.deepEqual(await wl().locator('.wl-suggest [data-id="US:QQQ"] span').allTextContents(), ['QQQ', '', '美股']);
  await input.press('Enter');
  await row('US:QQQ').waitFor();
  await note('[data-panel="watchlist"] .wl-note', '已新增 QQQ');
  await input.fill('BRK.B');
  await input.press('Enter');
  await row('US:BRK.B').waitFor();
  await input.fill('ZZZZ');
  await input.press('Enter');
  await note('[data-panel="watchlist"] .wl-note', '找不到這個代號');
  // 補進來時前面的不重畫；收起候選、清空之後才回來的不算
  const once = (q: string) => answerOnce(q, [TW_A001, AAPL]);
  const late = wl().locator('.wl-suggest [data-id="US:AAPL"]');
  await once('A0');
  const letGo = holdSearch();
  await input.fill('A0');
  const first = await wl().locator('.wl-suggest li').first().elementHandle();
  const count = await wl().locator('.wl-suggest li').count();
  await input.press('ArrowDown');
  await wl().locator('.wl-suggest').evaluate((el) => { el.scrollTop = 60; });
  letGo();
  await late.waitFor();
  assert.equal(await first!.evaluate((li) => li.isConnected), true);
  assert.deepEqual([await wl().locator('.wl-suggest li').count(), await wl().locator('.wl-suggest').evaluate((el) => el.scrollTop), await wl().locator('.wl-suggest [aria-selected=true]').getAttribute('data-id')], [count + 1, 60, 'SIM:A002'], '不重複列，選著的、捲到哪裡都不動');
  for (const leave of [() => input.press('Escape'), () => input.fill('')]) {
    const release = holdSearch();
    await once('A00');
    const sent = page.waitForRequest('**/api/search?*');
    await input.fill('A00');
    await sent;
    await leave();
    release();
    await page.waitForTimeout(200);
    assert.equal(await wl().locator('.wl-suggest').isHidden(), true);
    await input.fill('');
  }
});

test('打的代號一樣的那一檔晚到：Enter 選它，不選名稱或代號裡剛好有那幾個字的別檔；列不動，自己換過反白的不動', async () => {
  // 自選股的輸入框：手上有名稱含 F 的（Sample Fruit），打 F 是要 F
  const input = wl().locator('.wl-add input');
  await input.fill('AAPL');
  await input.press('Enter');
  await page.waitForFunction(() => /Sample Fruit/.test(document.querySelector('[data-panel="watchlist"] tr[data-instrument="US:AAPL"]')?.textContent ?? ''));
  await input.fill('F');
  assert.ok((await rows('.wl-suggest li')).includes('US:AAPL'));
  await input.press('Enter');
  await row('US:F').waitFor();
  await note('[data-panel="watchlist"] .wl-note', '已新增 F');
  // 代號搜尋：假裝有一檔美股叫 A
  const once = () => answerOnce('A', [{ instrument: 'US:A', symbol: 'A' }]);
  const selected = () => page.locator('dialog.palette [aria-selected=true]').getAttribute('data-instrument');
  const text = '代號一樣的是 A（美股），按 Enter 就是它';
  await page.keyboard.press('Control+k');
  await once();
  const release = holdSearch();
  await page.locator('.pl-input').fill('A');
  const before = await found();
  assert.ok(before.length > 5);
  release();
  await note('.pl-note', text);
  assert.deepEqual([await found(), await selected(), await page.locator('.pl-list').evaluate((el) => el.scrollTop)], [[...before, 'US:A'], 'US:A', 0]);
  await page.locator('.pl-input').fill('A00');
  assert.equal(await page.locator('.pl-note').textContent(), '');
  // 加進自選股之後再打字：「已把 A 加進…」留著
  await once();
  await page.locator('.pl-input').fill('A');
  await note('.pl-note', text);
  await page.keyboard.press('Shift+Enter');
  await note('.pl-note', '已把 A 加進「自選股」');
  await page.locator('.pl-input').fill('A00');
  await page.waitForTimeout(50);
  assert.equal(await page.locator('.pl-note').textContent(), '已把 A 加進「自選股」');
  // 自己換過反白：晚到的不動它
  await once();
  await page.locator('.pl-input').fill('A');
  await page.keyboard.press('ArrowDown');
  await waitFound('US:A');
  assert.deepEqual([await selected(), await page.locator('.pl-note').textContent()], [before[1], '已把 A 加進「自選股」'], '也不寫「代號一樣的是…」');
  // 自己換過反白再按 Enter：不等伺服器（指令列、候選清單都是）
  const never = holdSearch();
  await page.locator('.pl-input').fill('A');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await palette().waitFor({ state: 'hidden' });
  await input.fill('A');
  await input.press('ArrowDown');
  const picked = await wl().locator('.wl-suggest [aria-selected=true] .wl-suggest-code').textContent();
  await input.press('Enter');
  await page.waitForFunction((code) => document.querySelector('[data-panel="watchlist"] .wl-note')?.textContent?.includes(code!), picked);
  // 等的時候改了字：前一次的 Enter 不算，不會加到新列出來的第一筆
  await input.fill('A');
  await input.press('Enter');
  await input.fill('A02');
  await page.waitForTimeout(300);
  assert.equal(await wl().locator('.wl-note').textContent(), '');
  never();
  await input.fill('');
  await page.keyboard.press('Control+k');
  // 清單還沒補完就按 Enter
  await once();
  await page.locator('.pl-input').fill('a');
  await page.keyboard.press('Enter');
  await palette().waitFor({ state: 'hidden' });
  await page.waitForFunction(() => /US:A /.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''));
  // 候選清單也一樣
  await once();
  await input.fill('A');
  await note('[data-panel="watchlist"] .wl-note', text);
  assert.equal(await wl().locator('.wl-suggest [aria-selected=true]').getAttribute('data-id'), 'US:A');
  await once();
  await input.fill('A ');
  await input.press('ArrowDown');
  await wl().locator('.wl-suggest [data-id="US:A"]').waitFor();
  assert.notEqual(await wl().locator('.wl-suggest [aria-selected=true]').getAttribute('data-id'), 'US:A');
  // 滑鼠指著別檔也是自己選的；本來就排第一的不另外寫
  await once();
  await input.fill('A');
  await wl().locator('.wl-suggest li').nth(1).hover();
  await wl().locator('.wl-suggest [data-id="US:A"]').waitFor();
  assert.notEqual(await wl().locator('.wl-suggest [aria-selected=true]').getAttribute('data-id'), 'US:A');
  const first = page.waitForResponse('**/api/search?*');
  await input.fill('A001');
  await first;
  await page.waitForTimeout(50);
  assert.equal(await wl().locator('.wl-note').textContent(), '');
  // 等的時候點了群組：不加，寫出來
  const held = holdSearch();
  await input.fill('A');
  await input.press('Enter');
  await wl().locator('.wl-tabs [aria-selected=true]').click();
  await note('[data-panel="watchlist"] .wl-note', '還沒有加，再按一次 Enter');
  held();
  await input.fill('');
});

test('貼一串代號：台股、美股混著也認得；還在找時寫「正在找」，馬上按 Enter 等找完才加', async () => {
  const input = wl().locator('.wl-add input');
  const release = holdSearch();
  await input.fill('A004 SAA SPY nope SOU');
  const preview = wl().locator('.wl-paste');
  assert.equal(await preview.textContent(), '認得 1 檔・正在找 SAA、nope、SOU・已經在群組裡 1 檔');
  await input.press('Enter');
  release();
  for (const id of ['SIM:A004', 'US:SAA', 'US:SOU']) await row(id).waitFor();
  await page.waitForFunction(() => (document.querySelector('[data-panel="watchlist"] .wl-add input') as HTMLInputElement).value === 'nope');
  assert.equal(asked.at(-1), 'codes=SAA%2CNOPE%2CSOU');
  await input.fill('SPY SBH nah');
  await page.waitForFunction(() => document.querySelector('[data-panel="watchlist"] .wl-paste')?.textContent === '認得 1 檔・不認得 nah・已經在群組裡 1 檔');
  // 等的時候改了字、換了群組：前一次的 Enter 不算，按鈕照樣能按
  const again = holdSearch();
  await input.fill('SEC SPY');
  await input.press('Enter');
  assert.equal(await wl().locator('.wl-add button').first().isDisabled(), true, '等的時候不能再按一次');
  await input.fill('SFJ SPY');
  again();
  await page.waitForFunction(() => document.querySelector('[data-panel="watchlist"] .wl-paste')?.textContent === '認得 1 檔・已經在群組裡 1 檔');
  assert.equal(await row('US:SEC').count(), 0);
  assert.equal(await wl().locator('.wl-note').textContent(), '', '前一次的 Enter 什麼都沒寫');
  await input.press('Enter');
  await row('US:SFJ').waitFor();
  await wl().locator('.wl-new-group input').fill('另一組');
  await wl().locator('.wl-new-group input').press('Enter');
  await wl().locator('.wl-tabs [aria-selected=true]', { hasText: '另一組' }).waitFor();
  const third = holdSearch();
  await input.fill('SGQ SPY');
  await input.press('Enter');
  await wl().locator('.wl-tabs [role=tab]', { hasText: '自選股' }).click();
  third();
  await note('[data-panel="watchlist"] .wl-note', '已新增 2 檔 到「另一組」');
  assert.equal(await row('US:SGQ').count(), 0, '加進按下去時看的那一組');
  // 一個代號也一樣；等的時候又打了別的字，留著
  await wl().locator('.wl-tabs [role=tab]', { hasText: '另一組' }).click();
  await row('US:SGQ').waitFor();
  const fourth = holdSearch();
  await input.fill('SKS');
  await input.press('Enter');
  await wl().locator('.wl-tabs [role=tab]', { hasText: '自選股' }).click();
  await input.fill('A0');
  fourth();
  await note('[data-panel="watchlist"] .wl-note', '已新增 SKS 到「另一組」');
  assert.deepEqual([await input.inputValue(), await row('US:SKS').count()], ['A0', 0]);
  await input.fill('');
  // 代號搜尋也能貼一串
  await page.keyboard.press('Control+k');
  await page.locator('.pl-input').fill('A005 SNN');
  await caption('認得 2 檔・按 Enter 一次加進下面的群組');
  assert.equal(asked.at(-1), 'codes=SNN', '一串代號不另外當成名稱找');
  await page.keyboard.press('Enter');
  await row('US:SNN').waitFor();
  // 等的時候關掉：不加
  const closed = holdSearch();
  await page.locator('.pl-input').fill('A009 SPY SLZ');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  closed();
  await page.waitForTimeout(400);
  assert.equal(await row('SIM:A009').count(), 0);
  await page.keyboard.press('Control+k');
  const last = holdSearch();
  assert.equal(await page.locator('dialog.palette select').isEnabled(), true);
  await page.locator('.pl-input').fill('A009 SPY SHX');
  await caption('認得 1 檔・正在找 SHX・已經在群組裡 1 檔・按 Enter 一次加進下面的群組');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('dialog.palette select').isEnabled(), false, '等的時候不能換群組');
  last();
  await row('US:SHX').waitFor();
  assert.equal(await page.locator('dialog.palette select').isEnabled(), true);
});

test('連不上伺服器：台股照樣找得到，寫出美股沒有找', async () => {
  down = true;
  await page.locator('.pl-input').fill('A006');
  await note('.pl-note', '連不上伺服器，沒有找美股');
  assert.deepEqual(await found(), ['SIM:A006']);
  await page.locator('.pl-input').fill('Sam');
  assert.ok((await found()).length > 0);
  await page.keyboard.press('Enter');
  await note('.pl-note', '連不上伺服器，沒有找美股');
  await page.waitForTimeout(100);
  assert.equal(await palette().evaluate((d) => (d as HTMLDialogElement).open), true, '沒問到：不拿手上的第一筆代替');
  await page.locator('.pl-input').fill('A006 A007 SDV');
  await caption('認得 2 檔・不認得 SDV・按 Enter 一次加進下面的群組');
  await page.keyboard.press('Enter');
  await note('.pl-note', '已把 2 檔加進「自選股」；連不上伺服器，沒有找美股');
  await page.keyboard.press('Escape');
  const input = wl().locator('.wl-add input');
  await input.fill('SDV');
  await note('[data-panel="watchlist"] .wl-note', '連不上伺服器，沒有找美股');
  await input.press('Enter');
  await note('[data-panel="watchlist"] .wl-note', '連不上伺服器，沒有找美股');
  await input.fill('Sam');
  assert.ok((await rows('.wl-suggest li')).length > 0);
  await input.press('Enter');
  await note('[data-panel="watchlist"] .wl-note', '連不上伺服器，沒有找美股');
  assert.equal(await input.inputValue(), 'Sam', '沒問到：不拿手上的第一筆代替');
  await input.fill('A008 SDV SDW');
  await input.press('Enter');
  await note('[data-panel="watchlist"] .wl-note', '已新增 1 檔；連不上伺服器，沒有找美股');
  await input.press('Enter');
  await note('[data-panel="watchlist"] .wl-note', '連不上伺服器，沒有找美股');
  down = false;
  await input.fill('SIE SJL');
  await input.press('Enter');
  await note('[data-panel="watchlist"] .wl-note', '已新增 2 檔');
  // 代號搜尋：接得上之後再打字，上次的那一句就收掉；關掉之後才失敗的不寫
  down = true;
  await page.keyboard.press('Control+k');
  await page.locator('.pl-input').fill('A006');
  await note('.pl-note', '連不上伺服器，沒有找美股');
  await page.locator('.pl-input').fill('A00');
  await note('.pl-note', '');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.pl-note').textContent(), '');
  await page.keyboard.press('Escape');
  down = false;
  assert.deepEqual(errors, []);
});

test('手機：編輯時的輸入框也找得到美股', async () => {
  const phone = await pairedPage(browser, server, { ...devices['iPhone 15'], serviceWorkers: 'block' });
  try {
    await phone.page.locator('.wl-grow-edit').click();
    const input = phone.page.locator('.wl-add input').first();
    await input.fill('SC');
    const option = phone.page.locator('.wl-suggest li').first();
    await option.waitFor();
    const id = (await option.getAttribute('data-id'))!;
    assert.match(id, /^US:SC/);
    await option.click();
    await row(id, phone.page).waitFor({ timeout: 15_000 });
    // 還沒查到商品資料、沒有報價時就看得到代號；名稱到了換成英文名，代號移到下面
    assert.notEqual(await row(id, phone.page).locator('.wl-name').textContent(), '');
    await phone.page.waitForFunction((x) => { const r = document.querySelector(`tr[data-instrument="${x}"]`); const name = r?.querySelector('.wl-name')?.textContent; return name && name !== x.slice(3) && r?.querySelector('.wl-code')?.firstChild?.textContent === x.slice(3); }, id);
    // 看清單時名稱那一格不超出欄位：太長時看得到「…」，不是切掉半個字
    await phone.page.locator('.wl-grow-done').click();
    const cell = await row(id, phone.page).evaluate((tr) => [tr.querySelector('.wl-names')!, tr.querySelector('td.wl-c-name')!].map((e) => e.getBoundingClientRect().right));
    assert.ok(cell[0]! > 0 && cell[0]! <= cell[1]!, cell.join());
    assert.deepEqual(phone.errors, []);
  } finally { await phone.context.close(); }
});
