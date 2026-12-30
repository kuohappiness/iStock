// 網頁 App 的端對端測試：帳務第 3 段 3b（docs/tasks/accounting.md）的 AC-3-1、3-2、3-3、3-4、3-6（合計）、3-10，
// 與庫存群組、個股頁那一行、眼睛圖示。庫存是自編的（holdings-kit.ts），由測試經管理通道給伺服器。
// 模擬行情的代號（A001⋯）與股名都是虛構的。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { holdingTotal, holdingValue, ratioText } from '@istock/sdk';
import type { HoldingQuote, HoldingsState } from '@istock/sdk';
import { addDesktopPanel, addToWatchlist, at, DESKTOP, launchBrowser, pairedPage, startServer, symbols, tabLocator } from './harness.ts';
import type { E2EServer } from './harness.ts';
import { holdings, HOLDINGS_SERVER, position, sold } from './holdings-kit.ts';

interface Tab { context: BrowserContext; page: Page; errors: string[] }
let server: E2EServer;
let browser: Browser;
let desk: Tab;
let phone: Tab;
/** 瀏覽器主控台印過的字。 */
const printed: string[] = [];
const listen = (page: Page) => page.on('console', (m) => { printed.push(m.text()); });
/** 還沒有庫存時 localStorage 有哪些鍵。 */
let plainKeys: string[] = [];

const MASK = '••••';
/** 只在庫存裡、從來沒點開過的那一檔。 */
const HELD_ONLY = 'A021';
// 不會重複的數字：股數、均價（元）
const held = () => [
  position('A001', 7919, 501.37, 580), position('A002', 6841, 11.23, 12.4, { kind: 'margin', prevQuantity: null }), position(HELD_ONLY, 4373, 63.71, 170),
  position('A003', 5281, 20.19, 22, { blocked: 'corporateAction', dayBlocked: true }), position('9188', 3677, 35.29, 36, { instrument: null, blocked: 'venue' }),
];
const give = (state: HoldingsState | null) => server.admin('test.holdings', { state });

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** 找一個數字或代號：前後還有數字的是別的數字（例如時間），不算。沒有是 -1。 */
const where = (text: string, x: string) => text.search(new RegExp(`(?<!\\d)${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`));
/** 找到的地方前後寫了什麼（庫存是自編的，印出來沒關係）。 */
const near = (text: string, x: string) => JSON.stringify(text.slice(Math.max(0, where(text, x) - 80), where(text, x) + 80));
const deskGroup = (page: Page, name: string) => page.locator('[data-panel="watchlist"] .wl-tabs').getByRole('tab', { name, exact: true });
async function phoneGroup(page: Page, name: string): Promise<void> {
  await page.locator('.wl-grow-name').tap();
  await page.locator('dialog.wl-sheet button').filter({ hasText: name }).tap();
  await page.locator('dialog.wl-sheet').waitFor({ state: 'hidden' });
}
/** 畫面上找得到的每一個字：文字、每一個屬性（無障礙標籤、title、data-*、style）、輸入框的值、分頁的標題、畫在圖上的字。 */
const everything = (page: Page): Promise<string> => page.evaluate(() => {
  const out: string[] = [document.title, ...((window as unknown as { __drawn?: Set<string> }).__drawn ?? [])];
  const walk = (root: Document | ShadowRoot) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT') continue;
      for (const a of el.attributes) out.push(a.value);
      for (const n of el.childNodes) if (n.nodeType === 3) out.push(n.nodeValue ?? '');
      if ('value' in el) out.push(String((el as HTMLInputElement).value));
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);
  return out.join('\n');
});
/** 圖上的字記下來（每次掃描前清掉、等一下重畫）。 */
const recordCanvas = (page: Page) => page.addInitScript(() => {
  const w = window as unknown as { __drawn: Set<string> };
  w.__drawn = new Set();
  for (const name of ['fillText', 'strokeText'] as const) {
    const real = CanvasRenderingContext2D.prototype[name];
    CanvasRenderingContext2D.prototype[name] = function (this: CanvasRenderingContext2D, ...args: Parameters<typeof real>) { w.__drawn.add(String(args[0])); return real.apply(this, args); };
  }
});
const clearCanvas = (page: Page) => page.evaluate(() => { (window as unknown as { __drawn: Set<string> }).__drawn.clear(); });
const masked = (page: Page) => page.locator('.privacy-eye').first().getAttribute('aria-pressed');
const visibility = (page: Page, state: 'hidden' | 'visible') => page.evaluate((s) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
  document.dispatchEvent(new Event('visibilitychange'));
}, state);

// ---- AC-3-1 的接線：每個模組的程式送到瀏覽器前，在匯出的地方包一層，記下它拿到的 context 有沒有帳務 ----
const watchContexts = async (context: BrowserContext) => {
  // 順便留下報價（算期望值用），數有幾個人還在聽帳務（收掉的要不見）
  await context.addInitScript(() => {
    const g = globalThis as unknown as { __data: unknown; __listening: number; __watch: (c: { data: unknown; account?: { onChange(fn: () => void): () => void } }) => object };
    g.__listening = 0;
    g.__watch = (c) => {
      g.__data = c.data;
      const real = c.account;
      if (!real) return c;
      return Object.create(c, { account: { enumerable: true, value: { ...real, onChange(fn: () => void) { g.__listening++; const off = real.onChange(fn); return () => { g.__listening--; off(); }; } } } }) as object;
    };
  });
  await context.route(/\/assets\/mod-[\w-]+\.js$/, async (route) => {
    const res = await route.fetch();
    const code = await res.text();
    const tail = /export\{([^}]*)\};?\s*$/.exec(code);
    const names = tail ? [...tail[1]!.matchAll(/([\w$]+) as (panels|widgets|groups|layers)/g)] : [];
    const wrap = names.map(([, local, kind]) => `for(const k of Object.keys(${local})){const f=${local}[k];${local}[k]=(c)=>{(globalThis.__got??=[]).push(${JSON.stringify(kind)}+':'+k+'='+('account' in c));return f(globalThis.__watch(c))}}`).join('');
    await route.fulfill({ response: res, body: tail ? `${code.slice(0, tail.index)};${wrap}${tail[0]}` : code });
  });
};
const listening = (page: Page) => page.evaluate(() => (globalThis as unknown as { __listening: number }).__listening);
const got = (page: Page): Promise<string[]> => page.evaluate(() => [...new Set((globalThis as unknown as { __got?: string[] }).__got ?? [])]);

interface Manifest { id: string; permissions?: string[]; provides: Partial<Record<'panels' | 'widgets' | 'groups' | 'layers', { id: string }[]>> }
const MODULES = fileURLToPath(new URL('../../../modules/', import.meta.url));
const manifests = readdirSync(MODULES).filter((d) => existsSync(`${MODULES}${d}/manifest.json`)).map((d) => JSON.parse(readFileSync(`${MODULES}${d}/manifest.json`, 'utf8')) as Manifest);

before(async () => {
  server = await startServer({ instruments: 30, startAt: '10:00', main: HOLDINGS_SERVER });
  browser = await launchBrowser();
  desk = await pairedPage(browser, server, DESKTOP);
  listen(desk.page);
  await addToWatchlist(desk.page, symbols(3));
});
after(async () => {
  await phone?.context.close();
  await desk?.context.close();
  await browser?.close();
  await server?.dispose();
});

test('沒有帳務的伺服器：沒有庫存群組、沒有眼睛圖示、設定頁也沒有；有了就出現', async () => {
  const { page } = desk;
  await deskGroup(page, '最近看過').waitFor();
  assert.deepEqual([await deskGroup(page, '庫存').count(), await page.locator('.privacy-eye').count()], [0, 0]);
  await page.locator('.settings-open').click();
  assert.equal(await page.getByTestId('privacy-auto').count(), 0);
  plainKeys = await page.evaluate(() => Object.keys(localStorage));
  await give(holdings(held()));
  await page.getByTestId('privacy-auto').waitFor();
  await page.locator('.brand').click();
  await deskGroup(page, '庫存').waitFor();
  // 眼睛在頂端一行、齒輪的左邊；預設不遮，自動遮上關著
  assert.equal(await page.evaluate(() => document.querySelector('.settings-open')!.previousElementSibling!.querySelector('.privacy-eye') !== null), true);
  assert.equal(await masked(page), 'false');
  await page.locator('.settings-open').click();
  assert.equal(await page.getByTestId('privacy-auto').isChecked(), false);
  await page.locator('.brand').click();
  assert.deepEqual(desk.errors, []);
});

test('庫存面板：股名、股數、現價、均價、未實現；算不出來的寫原因；合計是每一列加起來', async () => {
  const { page } = desk;
  await server.pause();
  await deskGroup(page, '庫存').click();
  const panel = page.locator('[data-panel="holdings"]');
  await panel.locator('.hd-row').nth(5).waitFor();
  const rows = () => panel.locator('.hd-body .hd-row').evaluateAll((list) => list.map((r) => ({
    name: r.querySelector('.hd-name')!.textContent, tag: r.querySelector('.hd-tags')!.textContent, quantity: r.querySelector('.hd-c-name .num')!.textContent,
    price: r.querySelector('.hd-c-price .hd-1')!.textContent!, average: r.querySelector('.hd-c-price .hd-2')!.textContent!, gain: r.querySelector('.hd-c-gain .hd-1')!.textContent!, note: r.querySelector('.hd-c-note')!.textContent,
  })));
  const list = await until(rows, (v) => v.length === 5 && v.every((r) => r.note !== '' || /^[+-]/.test(r.gain)), '五列都算好');
  assert.deepEqual(list.map((r) => [r.name, r.tag, r.quantity, r.average, r.note]), [
    ['虛構A001', '', '7,919', '501.37', ''], [`虛構${HELD_ONLY}`, '', '4,373', '63.71', ''], ['虛構A003', '', '5,281', '', '除權息等調整過價格\n按「更新」重查才算得準'],
    ['虛構A002', '融資', '6,841', '11.23', ''], ['虛構9188', '', '3,677', '', '找不到是哪個市場\n沒算進合計'],
  ]);
  const num = (s: string) => Number(s.replaceAll(',', ''));
  // 未實現照規格 3.6：券商那次的，加上現價和那次現價的差 × 股數
  for (const [i, code, q, avg] of [[0, 'A001', 7919, 501.37], [1, HELD_ONLY, 4373, 63.71], [3, 'A002', 6841, 11.23]] as const) {
    assert.ok(Math.abs(num(list[i]!.gain) - (num(list[i]!.price) - avg) * q) <= 1, `${code} 的未實現`);
  }
  const total = await panel.locator('.hd-big').first().textContent();
  assert.equal(num(total!), list.reduce((n, r) => n + (r.gain ? num(r.gain) : 0), 0));
  assert.equal(await panel.locator('.hd-notes').textContent(), '2 檔沒算進去');
  assert.equal(await panel.locator('.hd-refresh').textContent(), '更新即時庫存張數(昨天 20:00)');
  assert.equal(await panel.locator('.hd-weights > i').count(), 3);
  // 市值在最上面；「今天」怎麼算平常只佔一行，點了才展開
  assert.match(await panel.locator('.hd-head > :first-child').innerText(), /^市值\s+[\d,]+$/);
  const how = panel.locator('.hd-how');
  assert.ok((await how.boundingBox())!.height < 24, '說明收著時只有一行');
  await how.getByText('「今天」怎麼算').click();
  assert.match(await how.innerText(), /當天賣掉又買回的分不出來，會算進去/);
  await how.getByText('「今天」怎麼算').click();
  assert.deepEqual(desk.errors, []);
});

test('AC-3-6 價格跳動時，每一列與合計一起變', async () => {
  const { page } = desk;
  const read = () => page.locator('[data-panel="holdings"]').evaluate((p) => ({ total: p.querySelector('.hd-big')!.textContent!, today: p.querySelectorAll('.hd-big')[1]!.textContent!, rows: [...p.querySelectorAll('.hd-body .hd-c-gain .hd-1')].map((e) => e.textContent!).filter(Boolean) }));
  const num = (s: string) => Number(s.replaceAll(',', ''));
  const before = await read();
  await server.resume();
  const now = await until(read, (v) => v.total !== before.total && v.today !== before.today, '合計變了', 20_000);
  assert.equal(num(now.total), now.rows.reduce((n, x) => n + num(x), 0));
});

test('點一列換 K 線；K 線標題下面多一行持有多少，沒有持股的那一檔沒有；鍵盤 ↑↓ 照畫面的順序換', async () => {
  const { page } = desk;
  const symbol = () => page.locator('[data-panel="kline"] .kl-chart').getAttribute('aria-label');
  const line = page.locator('[data-panel="kline"] .kl-holding');
  const panel = page.locator('[data-panel="holdings"]');
  await page.locator('[data-panel="holdings"] .hd-row[data-instrument="SIM:A002"]').click();
  await until(symbol, (v) => !!v?.includes('A002'), 'K 線換成 A002');
  await until(() => line.innerText(), (v) => /^昨:—\s*現:6,841股\s*融資\s*\(昨天 20:00\)\s*更新\s*均價:11\.23\s*未實現:[+-][\d,]+\s*[+-][\d.]+%$/.test(v.replace(/\n/g, ' ')), '昨日與目前那一行');
  assert.match((await line.locator('.hd-one-part[title]').getAttribute('title'))!, /^不含今天的交易/, '滑鼠停上去說明');
  // 和下面的圖同一個底色，不是另一塊
  const [row, chart] = await page.evaluate(() => { const probe = document.body.appendChild(document.createElement('i')); probe.style.background = 'var(--chart-bg)'; const c = getComputedStyle(probe).backgroundColor; probe.remove(); return [getComputedStyle(document.querySelector('[data-panel="kline"] .kl-note')!).backgroundColor, c]; });
  assert.equal(row, chart);
  assert.equal(await page.locator('[data-panel="holdings"] .hd-row.selected').getAttribute('data-instrument'), 'SIM:A002');
  await page.locator('[data-panel="holdings"] .hd-table').press('ArrowDown');
  await until(symbol, (v) => !!v?.includes('A001'), '最後一檔再往下回到第一檔');
  // 算不出來的那一檔寫原因，不寫損益
  await page.locator('[data-panel="holdings"] .hd-row[data-instrument="SIM:A003"]').click();
  await until(() => line.innerText(), (v) => v.includes('5,281') && v.includes('除權息等調整過價格') && !v.includes('未實現'), 'A003 寫原因');
  // 同一檔有好幾列：股數加總、寫幾筆、損益加起來；↑↓ 一次換一檔，不卡在同一檔
  await give(holdings([...held(), position('A002', 2000, 10, 12.4)]));
  await panel.locator('.hd-body .hd-row').nth(5).waitFor();
  await panel.locator('.hd-row[data-instrument="SIM:A003"]').click();
  await panel.locator('.hd-table').press('ArrowDown');
  await until(symbol, (v) => !!v?.includes('A002'), '往下是 A002');
  await until(async () => {
    const [text, gains] = await page.evaluate(() => [(document.querySelector('[data-panel="kline"] .kl-holding') as HTMLElement).innerText.replace(/\s+/g, ' '), [...document.querySelectorAll('.hd-row[data-instrument="SIM:A002"] .hd-c-gain .hd-1')].map((e) => Number(e.textContent!.replaceAll(',', '')))] as const);
    const sum = gains.reduce((n, x) => n + x, 0);
    return { text, sum, ok: gains.length === 2 && text.startsWith(`昨:— 現:8,841股 2 筆 (昨天 20:00) 更新 未實現:${sum > 0 ? '+' : ''}${sum.toLocaleString('en-US')} `) };
  }, (v) => v.ok, '寫股數加總、2 筆與加起來的損益');
  await panel.locator('.hd-table').press('ArrowDown');
  await until(symbol, (v) => !!v?.includes('A001'), '再往下是第一檔');
  await panel.locator('.hd-table').press('ArrowUp');
  await until(symbol, (v) => !!v?.includes('A002'), '往上是 A002');
  await panel.locator('.hd-table').press('ArrowUp');
  await until(symbol, (v) => !!v?.includes('A003'), '再往上是 A003');
  await give(holdings(held()));
  await page.keyboard.press('Control+k');
  await page.locator('dialog.palette .pl-input').fill('A009');
  await page.waitForFunction(() => document.querySelector('dialog.palette [role=option][aria-selected=true]')?.getAttribute('data-instrument') === 'SIM:A009');
  await page.locator('dialog.palette .pl-input').press('Enter');
  await until(symbol, (v) => !!v?.includes('A009'), 'K 線換成 A009');
  await until(() => line.isVisible(), (v) => !v, '沒有持股的不佔位置');
  assert.deepEqual(desk.errors, []);
});

test('AC-3-11 K 線那一行的「更新」：按了送到伺服器；查詢中、沒查成、不能查各有樣子；查到今天的就不見', async () => {
  const { page } = desk;
  const line = page.locator('[data-panel="kline"] .kl-holding');
  const button = line.locator('.hd-refresh');
  const asked = () => server.admin('test.holdings-asked') as Promise<string[]>;
  await page.locator('[data-panel="holdings"] .hd-row[data-instrument="SIM:A001"]').click();
  await line.getByText('7,919').first().waitFor();
  const before = (await asked()).length;
  await button.click();
  await until(asked, (v) => v.slice(before).join() === 'refresh', '伺服器收到「更新」');
  const base = holdings(held());
  const shown = async (refresh: HoldingsState['refresh'], text: string) => { await give({ ...base, refresh }); await until(() => line.locator('.hd-one-again').innerText(), (v) => v.replace(/\s+/g, ' ').trim() === text, text); };
  await shown({ state: 'running', last: null, blocked: null }, '查詢中');
  assert.equal(await button.isEnabled(), false);
  await shown({ state: 'idle', last: { at: at('10:01'), ok: false, reason: 'timeout' }, blocked: null }, '券商沒有回應 再試一次');
  await shown({ state: 'idle', last: null, blocked: { reason: 'market' } }, '未含今天');
  assert.equal(await button.isVisible(), false);
  assert.equal(await line.locator('.hd-one-part[title]').getAttribute('title'), '不含今天的交易；行情連上以後才能更新');
  await give(traded());
  await until(() => line.locator('.hd-one-again').isVisible(), (v) => !v, '已經是今天的');
  await give(base);
  await button.waitFor();
  assert.deepEqual(desk.errors, []);
});

/** 兩檔都是今天 10:32 查的：A001 今天加碼，A002 今天賣光。 */
const traded = () => holdings([position('A001', 9241, 501.37, 580, { prevQuantity: 7919 })], { accounts: [{ accountRef: 'fake-S1', at: at('10:32'), emptyAt: null, unreadableAt: null }], closed: [sold('A002', 6841)] });

test('AC-3-11 今天查到的：寫幾點查的；今天賣光的留著「現:0股」，庫存清單沒有它；遮著時看不出今天有沒有買賣', async () => {
  const { page } = desk;
  const line = () => page.locator('[data-panel="kline"] .kl-holding').innerText().then((v) => v.replace(/\s+/g, ' ').trim());
  const stock = async (code: string) => { await deskGroup(page, '自選股').click(); await page.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${code}"] .wl-name`).click(); };
  await give(traded());
  await stock('A001');
  await until(line, (v) => /^昨:7,919股 現:9,241股 \(10:32\) 均價:501\.37 未實現:[+-][\d,]+ [+-][\d.]+%$/.test(v), '加碼');
  await stock('A002');
  await until(line, (v) => v === '昨:6,841股 現:0股 (10:32)', '賣光');
  // 另一個帳戶從沒查成過：股數可能少算，寫出來
  await give({ ...traded(), accounts: [...traded().accounts, { accountRef: 'fake-S2', at: null, emptyAt: null, unreadableAt: null }] });
  await until(line, (v) => v === '昨:6,841股 現:0股 (10:32，有帳戶未更新) 更新', '有帳戶未更新');
  await give(traded());
  await page.locator('.privacy-eye').click();
  await until(line, (v) => v === `昨:${MASK}股 現:${MASK}股 (10:32)`, '遮著');
  await stock('A001');
  await until(line, (v) => v.startsWith(`昨:${MASK}股 現:${MASK}股 (10:32) 均價:${MASK} 未實現:${MASK} `), '遮著');
  const text = await everything(page);
  for (const x of ['1,322', '1322', '9,241', '9241', '7,919', '6,841']) assert.ok(where(text, x) < 0, `遮著時找得到 ${x}`);
  await page.locator('.privacy-eye').click();
  await deskGroup(page, '庫存').click();
  await until(() => page.locator('[data-panel="holdings"] .hd-body .hd-row').count(), (n) => n === 1, '庫存只有一列');
  assert.equal(await page.locator('[data-panel="holdings"] .hd-notes').textContent(), '');
  // 換成沒有它的那一份：那一行就不見
  await stock('A002');
  await give({ ...traded(), closed: [] });
  await until(() => page.locator('[data-panel="kline"] .kl-holding').isVisible(), (v) => !v, '不佔位置');
  await give(holdings(held()));
  await deskGroup(page, '庫存').click();
  assert.deepEqual(desk.errors, []);
});

test('「更新」：按了送到伺服器；查詢中、排著、沒查成、按不動各有樣子，上一次的數字都還在', async () => {
  const { page } = desk;
  const panel = page.locator('[data-panel="holdings"]');
  const button = panel.locator('.hd-refresh');
  const asked = () => server.admin('test.holdings-asked') as Promise<string[]>;
  const before = (await asked()).length;
  await button.click();
  await until(asked, (v) => v.slice(before).join() === 'refresh', '伺服器收到「更新」');
  const base = holdings(held());
  const shown = async (refresh: HoldingsState['refresh'], text: string) => {
    await give({ ...base, refresh });
    await until(() => panel.locator('.hd-line').innerText(), (v) => v.includes(text), text);
    assert.equal(await panel.locator('.hd-body .hd-row').count(), 5);
    return [await button.innerText(), await button.isEnabled()];
  };
  assert.deepEqual(await shown({ state: 'running', last: null, blocked: null }, '正在向券商重查，先看昨天 20:00 的'), ['查詢中', false]);
  assert.deepEqual(await shown({ state: 'queued', last: null, blocked: null }, '正在收集'), ['取消', true]);
  await button.click();
  await until(asked, (v) => v.slice(before).join() === 'refresh,cancel', '伺服器收到取消');
  assert.deepEqual(await shown({ state: 'idle', last: { at: at('10:01'), ok: false, reason: 'timeout' }, blocked: null }, '券商沒有回應，還是昨天 20:00 的庫存'), ['再試一次', true]);
  assert.deepEqual(await shown({ state: 'idle', last: null, blocked: { reason: 'market' } }, '行情連上以後才能更新'), ['更新即時庫存張數(昨天 20:00)', false]);
  // 不只一個帳戶：上面寫最舊的，下面各寫各的
  await give({ ...base, accounts: [...base.accounts, { accountRef: 'fake-S2', at: at('09:40'), emptyAt: null, unreadableAt: null }] });
  await until(() => panel.locator('.hd-foot').innerText(), (v) => v.includes('S1：昨天 20:00 的') && v.includes('S2：今天 09:40 的'), '各帳戶的時間');
  const titles = async (state: HoldingsState) => { await give(state); return panel.locator('.hd-message strong'); };
  await (await titles(holdings([]))).getByText('現在沒有庫存').waitFor();
  await (await titles(holdings([], { accounts: [], problem: 'database' }))).getByText('伺服器打不開帳務資料').waitFor();
  await (await titles(holdings([], { accounts: [] }))).getByText('還沒有庫存的資料').waitFor();
  await give(base);
  await panel.locator('.hd-body .hd-row').nth(4).waitFor();
  // 本來算得出來、後來不能算的那一列（同一列、不重建）：藏起來的格子裡不留舊的數字
  const row = panel.locator('.hd-row[data-instrument="SIM:A001"]');
  await until(() => row.locator('.hd-c-gain').textContent(), (v) => /\d/.test(v ?? ''), 'A001 有損益');
  await give(holdings(held().map((p) => (p.symbol === 'A001' ? { ...p, blocked: 'corporateAction' as const } : p))));
  await row.getByText('除權息等調整過價格').waitFor();
  assert.deepEqual(await row.locator('.hd-c-price, .hd-c-gain').allTextContents(), ['', '']);
  await give(base);
});

test('AC-3-10 遮上之後價格跳動、換了新資料、換群組再回來都還遮著；進背景的當下就遮，回來也遮著', async () => {
  const { page } = desk;
  const panel = page.locator('[data-panel="holdings"]');
  // 按眼睛遮上的，重新整理還是遮著
  await page.locator('.privacy-eye').click();
  await page.reload();
  await page.locator('.privacy-eye').waitFor();
  assert.equal(await masked(page), 'true');
  await deskGroup(page, '庫存').click();
  // 以下在設定頁打開自動遮上
  await page.locator('.settings-open').click();
  await page.getByTestId('privacy-auto').check();
  await page.locator('.brand').click();
  await page.locator('.privacy-eye').click();
  await panel.getByText('7,919').waitFor();
  // 進背景：同一個事件裡就遮上（不等下一個畫面，背景不會再畫）；回前景時每一個畫面都沒有露出來
  const atOnce = await page.evaluate(() => {
    const text = () => document.querySelector('[data-panel="holdings"]')?.textContent ?? '';
    const w = window as unknown as { __leaks: string[]; __stop: boolean };
    const before = text();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    const hidden = text();
    w.__leaks = [];
    w.__stop = false;
    const look = () => { if (/7,919|501\.37/.test(text())) w.__leaks.push(text()); if (!w.__stop) requestAnimationFrame(look); };
    look();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    return { before: before.includes('7,919'), hidden: hidden.includes('7,919') };
  });
  assert.deepEqual(atOnce, { before: true, hidden: false });
  assert.equal(await masked(page), 'true');
  // 價格跳動（未實現的百分比變了）、新的資料、換群組
  const ratio = () => panel.locator('.hd-sub').first().textContent();
  const was = await ratio();
  await until(ratio, (v) => v !== was, '價格跳動', 20_000);
  const again = held();
  again[0] = position('A001', 8123, 502.77, 580);
  await give(holdings(again, { accounts: [{ accountRef: 'fake-S1', at: at('10:05'), emptyAt: null, unreadableAt: null }] }));
  await panel.getByText('更新即時庫存張數(10:05)').waitFor();
  await deskGroup(page, '自選股').click();
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"] .wl-name').click();
  await page.locator('[data-panel="kline"] .kl-holding').getByText('昨:').waitFor();
  await deskGroup(page, '庫存').click();
  await panel.locator('.hd-body .hd-row').nth(4).waitFor();
  const text = await everything(page);
  for (const x of ['8,123', '8123', '502.77', '7,919', '501.37']) assert.ok(!text.includes(x), `遮著時找得到 ${x}`);
  assert.deepEqual(await page.evaluate(() => { const w = window as unknown as { __leaks: string[]; __stop: boolean }; w.__stop = true; return w.__leaks; }), []);
  await give(holdings(held()));
  // 瀏覽器把頁面收起來、從暫存拿回來時也遮
  for (const type of ['pagehide', 'pageshow']) {
    await page.locator('.privacy-eye').click();
    assert.equal(await masked(page), 'false');
    await page.evaluate((t) => window.dispatchEvent(new PageTransitionEvent(t, { persisted: true })), type);
    assert.equal(await masked(page), 'true', type);
  }
  // 開兩個分頁：一個遮上，另一個也遮上
  await page.locator('.privacy-eye').click();
  const second = await desk.context.newPage();
  await second.goto('/');
  await second.locator('.privacy-eye').waitFor();
  assert.equal(await masked(page), 'false', '新開的分頁自己遮著，不影響這一頁');
  await second.locator('.privacy-eye').click();
  await second.locator('.privacy-eye').click();
  await until(() => masked(page), (v) => v === 'true', '另一個分頁遮上，這裡也遮上');
  // 設定頁的「自動遮上」也跟著另一個分頁
  for (const p of [page, second]) await p.locator('.settings-open').click();
  await second.getByTestId('privacy-auto').uncheck();
  await until(() => page.getByTestId('privacy-auto').isChecked(), (v) => !v, '另一個分頁關掉，這裡的勾也拿掉');
  await second.getByTestId('privacy-auto').check();
  await until(() => page.getByTestId('privacy-auto').isChecked(), (v) => v, '另一個分頁打開，這裡也勾起來');
  await page.locator('.brand').click();
  await second.close();
  // 遮著時關掉自動遮上，重新整理還是遮著
  await page.locator('.settings-open').click();
  await page.getByTestId('privacy-auto').uncheck();
  await page.reload();
  await page.locator('.privacy-eye').waitFor();
  assert.equal(await masked(page), 'true');
  await page.locator('.settings-open').click();
  await page.getByTestId('privacy-auto').check();
  // 設定頁關掉自動遮上：進出背景都不動
  await page.getByTestId('privacy-auto').uncheck();
  await page.locator('.brand').click();
  await page.locator('.privacy-eye').click();
  await visibility(page, 'hidden');
  await visibility(page, 'visible');
  assert.equal(await masked(page), 'false');
  // 重新整理：照上次的樣子；再打開自動遮上，重新整理後先遮著
  await page.reload();
  await page.locator('.privacy-eye').waitFor();
  assert.equal(await masked(page), 'false');
  await page.locator('.settings-open').click();
  await page.getByTestId('privacy-auto').check();
  await page.locator('.brand').click();
  await page.reload();
  await page.locator('.privacy-eye').waitFor();
  assert.equal(await masked(page), 'true');
  assert.deepEqual(desk.errors, []);
});

test('手機：左右滑過得去的「庫存」群組，眼睛在右上角、沒有編輯；點一列看個股頁，漲跌右邊寫持有多少', async () => {
  phone = await pairedPage(browser, server, { ...devices['iPhone 13'] });
  listen(phone.page);
  const { page } = phone;
  await page.locator('.phone-list tr[data-instrument="SIM:A001"]').waitFor();
  await phoneGroup(page, '庫存');
  const eye = page.locator('.wl-grow .privacy-eye');
  await eye.waitFor();
  assert.equal(await page.locator('.wl-grow-edit').isVisible(), false);
  // 群組清單上不寫有幾檔
  await page.locator('.wl-grow-name').tap();
  const option = page.locator('dialog.wl-sheet button').filter({ hasText: '庫存' });
  assert.equal(await option.locator('.wl-sheet-count').textContent(), '');
  assert.equal(await option.locator('.wl-sheet-summary').textContent(), '');
  await option.tap();
  const row = page.locator('[data-panel="holdings"] .hd-row[data-instrument="SIM:A001"]');
  await row.getByText('7,919').waitFor();
  await eye.tap();
  assert.equal(await row.locator('.hd-c-name .num').textContent(), MASK);
  await eye.tap();
  await row.getByText('7,919').waitFor();
  await row.tap();
  const line = page.locator('.phone-quote .qt-holding');
  await until(() => line.innerText(), (v) => /^昨:7,919股\s+現:7,919股\s+更新\s+[+-][\d,]+\s+[+-][\d.]+%$/.test(v.trim()), '個股頁那一行');
  const asked = () => server.admin('test.holdings-asked') as Promise<string[]>;
  const before = (await asked()).length;
  await line.locator('.hd-refresh').tap();
  await until(asked, (v) => v.slice(before).join() === 'refresh', '按那一行的「更新」');
  await give(traded());
  await until(() => line.innerText(), (v) => /^昨:7,919股\s+現:9,241股\s+[+-][\d,]+\s+[+-][\d.]+%$/.test(v.trim()), '今天查過的');
  // 今天查過、沒有變動的兩個都寫；賣光的只有股數
  await give({ ...traded(), positions: [position('A001', 7919, 501.37, 580)] });
  await until(() => line.innerText(), (v) => /^昨:7,919股\s+現:7,919股\s+[+-]/.test(v.trim()), '沒有變動');
  await give({ ...traded(), positions: [], closed: [sold('A001', 7919)] });
  await until(() => line.innerText(), (v) => /^昨:7,919股\s+現:0股$/.test(v.trim()), '賣光');
  // 遮著、只有一個帳戶查過今天的：有沒有加碼都長得一樣
  await page.evaluate(() => { (document.querySelector('.privacy-eye') as HTMLElement).click(); });
  const half = { accounts: [{ accountRef: 'fake-S1', at: at('10:32'), emptyAt: null, unreadableAt: null }, { accountRef: 'fake-S2', at: at('20:00', '2026-11-30'), emptyAt: null, unreadableAt: null }] };
  const hiddenLine = async (quantity: number) => {
    await give(holdings([position('A001', quantity, 501.37, 580, { prevQuantity: 7919 })], half));
    await page.waitForTimeout(300);
    return (await line.innerText()).replace(/[+-][\d.]+%/, '').trim();
  };
  assert.match(await hiddenLine(7919), /^昨:••••股\s+現:••••股\s+S1\s+有帳戶未更新/);
  assert.equal(await hiddenLine(9241), await hiddenLine(7919));
  await page.evaluate(() => { (document.querySelector('.privacy-eye') as HTMLElement).click(); });
  await give(holdings(held()));
  // 換上一檔、下一檔照庫存面板的順序（自選股是 A001、A002、A003，上一檔會是 A003）
  await page.locator('.tab[data-tab="settings"]').tap();
  await page.locator('[data-testid="phone-switch-bar"]').check();
  await page.goBack();
  await until(() => page.locator('.phone-switch .ps-prev .ps-name').textContent(), (v) => !!v, '換檔列有上一檔');
  await page.locator('.phone-switch .ps-prev').tap();
  await until(() => line.innerText(), (v) => v.includes('6,841股'), '庫存裡 A001 的上一檔是 A002');
  // 別的群組照樣能編輯、沒有眼睛
  await page.locator('.tab[data-tab="list"]').tap();
  await phoneGroup(page, '自選股');
  await page.locator('.wl-grow-edit').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.wl-grow .privacy-eye').count(), 0);
  assert.deepEqual(phone.errors, []);
});

/** 會多出來、和庫存無關的：遮住金額的兩個開關、切換股票的效能紀錄、上面搜尋過的那一檔、手機打開的換檔列。內容一樣要掃。 */
const KEYS = ['istock.privacy.masked', 'istock.privacy.auto', 'istock.perf', 'istock.search.recent', 'istock.phone.switchbar'];

test('AC-3-2 滑過庫存的每一列之後，裝置上找不到股數、均價，也找不到沒點開過的那一檔', async () => {
  const { page } = desk;
  await deskGroup(page, '庫存').click();
  const rows = page.locator('[data-panel="holdings"] .hd-body .hd-row');
  await rows.nth(4).waitFor();
  const asked: string[] = [];
  page.on('request', (r) => { if (r.url().includes(HELD_ONLY)) asked.push(r.url()); });
  await page.locator('.brand').hover();
  for (let i = 0; i < 5; i++) { await rows.nth(i).hover(); await page.waitForTimeout(250); }
  assert.ok(asked.length > 0, '滑過就先抓它的 K 線（真的抓了，下面才測得到有沒有留下）');
  await visibility(page, 'hidden');
  await visibility(page, 'visible');
  await page.waitForTimeout(2500);
  const stored = (p: Page) => p.evaluate(async () => {
    const out: string[] = [];
    for (const [k, v] of Object.entries(localStorage)) out.push(k, v);
    for (const [k, v] of Object.entries(sessionStorage)) out.push(k, v);
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((ok, no) => { const r = indexedDB.open(name!); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      for (const store of db.objectStoreNames) {
        const s = db.transaction(store).objectStore(store);
        const all = (r: IDBRequest) => new Promise<unknown>((ok) => { r.onsuccess = () => ok(r.result); });
        const [keys, values] = await Promise.all([all(s.getAllKeys()), all(s.getAll())]);
        out.push(store, JSON.stringify(keys), JSON.stringify(values, (_k, v: unknown) => (v instanceof ArrayBuffer ? new TextDecoder('latin1').decode(v) : ArrayBuffer.isView(v) ? new TextDecoder('latin1').decode(v) : v)));
      }
      db.close();
    }
    for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) {
      out.push(request.url);
      if (!/\.(js|css|html|png|svg|ico|woff2?)$|\/$/.test(request.url)) out.push(await (await caches.match(request))!.text());
    }
    return out.join('\n');
  });
  for (const [name, p] of [['電腦', page], ['手機', phone.page]] as const) {
    const text = await stored(p);
    assert.ok(text.includes('A001'), `${name}：看過的那一檔找得到（掃描沒壞）`);
    const more = (await p.evaluate(() => Object.keys(localStorage))).filter((k) => !plainKeys.includes(k) && !KEYS.includes(k));
    assert.deepEqual(more, [], `${name}：有了庫存之後 localStorage 多出來的`);
    for (const x of [HELD_ONLY, '7919', '7,919', '4373', '501.37', '501370000', '63.71', '63710000', '"positions"', 'avgPrice', '虛構', '9188']) assert.ok(where(text, x) < 0, `${name}的儲存裡找得到 ${x}：${near(text, x)}`);
  }
});

test('AC-3-4 伺服器印出來的字、log 檔與瀏覽器的主控台裡沒有持有哪幾檔、股數與均價', async () => {
  const logs = (readdirSync(server.dir, { recursive: true }) as string[]).filter((f) => /\.(log|jsonl|txt)(\.\d+)?$|[\\/]?logs?[\\/]/.test(f));
  const text = [server.output(), ...logs.flatMap((f) => { try { return [readFileSync(`${server.dir}/${f}`, 'utf8')]; } catch { return []; } })].join('\n');
  assert.ok(text.length > 100, '讀得到 log');
  // 代號黏著別的字也算；數字前後還有數字的是時間之類的，不算
  assert.ok(!text.includes(HELD_ONLY), `log 裡找得到 ${HELD_ONLY}`);
  for (const x of ['7919', '4373', '501.37', '501370000']) assert.ok(where(text, x) < 0, `log 裡找得到 ${x}：${near(text, x)}`);
  // 主控台沒有時間那種長數字，黏在一起的也算
  for (const x of [HELD_ONLY, '虛構', '7919', '7,919', '4373', '501.37', '501370000']) assert.ok(!printed.join('\n').includes(x), `主控台裡找得到 ${x}`);
});

/** AC-3-3 掃過的：說明書有 account.read 的每一個模組的每一個面板、小元件、自動群組。多了一個就要在下面打開它、加進來。 */
const SCANNED = ['groups:holdings', 'panels:holdings', 'widgets:holding'];

test('AC-3-3 遮著時，每一個有帳務的面板與小元件都找不到股數、均價、市值與損益金額（電腦、手機）；AC-3-1 只有庫存那個模組拿得到帳務', async () => {
  const kinds = ['groups', 'panels', 'widgets', 'layers'] as const;
  const provided = (m: Manifest) => kinds.flatMap((k) => (m.provides[k] ?? []).map((x) => `${k}:${x.id}`));
  const readers = manifests.filter((m) => m.permissions?.includes('account.read'));
  assert.deepEqual(readers.flatMap(provided).sort(), SCANNED, '有 account.read 的模組多了東西：在這個測試裡打開它、掃過再加進 SCANNED');

  const opened = new Set<string>();
  await server.pause();
  for (const kind of ['desk', 'phone'] as const) {
    const context = await browser.newContext({ ...(kind === 'desk' ? { viewport: { width: 1600, height: 1000 } } : devices['iPhone 13']), baseURL: server.origin, serviceWorkers: 'block' });
    try {
      await watchContexts(context);
      const page = await context.newPage();
      listen(page);
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await recordCanvas(page);
      await page.goto('/');
      await page.fill('#pair-code', ((await server.admin('pair')) as { code: string }).code);
      await page.click('button[type=submit]');
      await page.waitForSelector('[data-panel="watchlist"]', { timeout: 15_000 });
      // 逐筆、頂端的加權預設不顯示：打開，讓每個模組的每一塊都建起來；金額預設不遮：先遮著
      await page.evaluate(() => { localStorage.setItem('istock.phone.trades', '1'); localStorage.setItem('istock.desktop.index', '1'); localStorage.setItem('istock.privacy.masked', '1'); });
      await page.reload();
      await page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]', { timeout: 15_000 });
      if (kind === 'desk') {
        await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"] .wl-name').click();
        for (const type of ['quote', 'alerts']) await addDesktopPanel(page, type);
        await deskGroup(page, '庫存').click();
      } else {
        await phoneGroup(page, '庫存');
        await page.locator('.hd-row[data-instrument="SIM:A001"]').tap();
        await until(() => page.locator('.phone-quote .qt-holding').innerText(), (v) => v.includes(MASK), '個股頁那一行');
        // K 線的分頁打開：畫在圖上的字也掃
        await page.locator('.pp-upper').getByRole('tab', { name: '技術' }).tap();
      }
      await until(() => page.locator('.hd-body .hd-row').count(), (n) => n === 5, '庫存五列');
      const eye = page.locator('.privacy-eye').first();
      const scan = async () => { await clearCanvas(page); await page.setViewportSize({ ...page.viewportSize()!, height: page.viewportSize()!.height - 1 }); await page.waitForTimeout(500); return everything(page); };
      const toggle = () => eye.evaluate((b) => { (b as HTMLElement).click(); });
      // 平常找得到的那些數字，就是遮住之後不能有的：從面板與那一行抄下來，再加上庫存裡的原始數字
      const hiddenText = await scan();
      assert.deepEqual(await page.locator('.hd-masked.up, .hd-masked.down').count(), 0, '圓點不上色');
      await toggle();
      const openText = await scan();
      // 畫面上的每一個數字都對：拿停住那一刻的報價，照 SDK 的算法算一次（算法自己的測試在 packages/model/tests/holdings.test.ts）
      const quotes = await page.evaluate((ids) => ids.map((id) => { const q = (globalThis as unknown as { __data: { quote(id: string): HoldingQuote } }).__data.quote(id); return { tradingDay: q.tradingDay, priceDecimals: q.priceDecimals, last: q.last, referencePrice: q.referencePrice }; }), ['SIM:A001', 'SIM:A002', 'SIM:A003', `SIM:${HELD_ONLY}`]);
      const quoteOf: Record<string, HoldingQuote> = { A001: quotes[0]!, A002: quotes[1]!, A003: quotes[2]!, [HELD_ONLY]: quotes[3]! };
      const values = held().map((p) => ({ position: p, value: holdingValue(p, quoteOf[p.symbol]) }));
      const sum = holdingTotal(values)!;
      const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${Math.abs(n).toLocaleString('en-US')}`;
      const color = (n: number) => (n > 0 ? 'up' : n < 0 ? 'down' : 'flat');
      const shown = await page.evaluate(() => {
        const cell = (e: Element | null) => [e!.textContent, ['up', 'down', 'flat'].find((c) => e!.classList.contains(c)) ?? ''];
        const [unrealized, today] = [...document.querySelectorAll('.hd-total')].map((b) => [cell(b.querySelector('.hd-big')), cell(b.querySelector('.hd-sub')), b.querySelector('.hd-warn')!.textContent]);
        return { unrealized, today, market: document.querySelector('.hd-market .num')!.textContent, rows: Object.fromEntries([...document.querySelectorAll('.hd-body .hd-row')].map((r) => [r.querySelector('.hd-name')!.textContent!.slice(2), ['.hd-c-price .hd-1', '.hd-c-gain .hd-1', '.hd-c-gain .hd-2'].map((s) => cell(r.querySelector(s)))])) };
      });
      assert.deepEqual(shown.unrealized, [[signed(sum.unrealized), color(sum.unrealized)], [ratioText(sum.ratio!), color(sum.ratio!)], '']);
      assert.deepEqual(shown.today, [[signed(sum.today!), color(sum.today!)], [ratioText(sum.todayRatio!), color(sum.todayRatio!)], '1 檔沒算']);
      assert.equal(shown.market, sum.market.toLocaleString('en-US'));
      const shares = values.filter((x) => !x.value.blocked).map((x) => ({ name: x.position.name, share: x.value.market! / sum.market })).sort((a, b) => b.share - a.share);
      assert.deepEqual(await page.locator('.hd-weights > i').evaluateAll((list) => list.map((e) => [(e as HTMLElement).title, (e as HTMLElement).style.flexGrow])), shares.map((x) => [`${x.name} ${(x.share * 100).toFixed(1)}%`, String(Math.max(1, Math.round(x.share * 1000)))]));
      for (const { position: p, value: v } of values) {
        if (v.blocked) continue;
        const q = quoteOf[p.symbol]!;
        assert.deepEqual(shown.rows[p.symbol], [[(v.price! / 10 ** q.priceDecimals).toFixed(2), color(v.price! - q.referencePrice!)], [signed(v.unrealized!), color(v.unrealized!)], [ratioText(v.ratio!), color(v.ratio!)]], p.symbol);
      }
      // 沒寫在畫面上、但一樣不能漏的：每一檔的市值、成本、今天，與合計的
      const inside = [...values.flatMap(({ value: v }) => [v.market, v.cost, v.today, v.unrealized]), sum.market, sum.cost, sum.today, sum.unrealized].filter((n) => n !== undefined).map((n) => Math.abs(n)).filter((n) => n >= 1000).flatMap((n) => [String(n), n.toLocaleString('en-US')]);
      for (const x of inside) assert.ok(where(hiddenText, x) < 0, `${kind}：遮著時找得到 ${x}：${near(hiddenText, x)}`);
      const amounts = await page.evaluate(() => [...document.querySelectorAll('.hd-big, .hd-c-name .num, .hd-c-price .hd-2, .hd-c-gain .hd-1, .hd-market .num, .hd-one-part .num:not(.hd-one-ratio)')].map((e) => e.textContent!).filter((t) => t.length >= 4));
      assert.ok(amounts.length >= 5 + 3 + 3 + 3 + 2, `平常寫出來的金額（${amounts.length} 個）`);
      const raw = held().flatMap((p) => [String(p.quantity), String(p.avgPrice), (p.avgPrice / 1e6).toFixed(2), String(p.unrealizedPnl)]);
      for (const x of amounts) assert.ok(openText.includes(x), `平常找得到 ${x}`);
      for (const x of new Set([...amounts.flatMap((a) => [a, a.replaceAll(',', ''), a.replace(/^[+-]/, ''), a.replace(/[+,-]/g, '')]), ...raw])) assert.ok(where(hiddenText, x) < 0, `${kind}：遮著時找得到 ${x}：${near(hiddenText, x)}`);
      assert.match(openText, /模擬/, '掃描讀得到股名');
      assert.notEqual(await page.evaluate(() => (window as unknown as { __drawn: Set<string> }).__drawn.size), 0, `${kind}：讀得到畫在圖上的字`);
      await toggle();
      const againText = await scan();
      for (const x of amounts.flatMap((a) => [a, a.replace(/[+,-]/g, '')])) assert.ok(where(againText, x) < 0, `${kind}：再遮上之後找得到 ${x}：${near(againText, x)}`);
      for (const x of inside) assert.ok(where(againText, x) < 0, `${kind}：再遮上之後找得到 ${x}`);
      // 遮著時看不出幾位數：股數與金額差一百萬倍，每一塊的位置、大小、樣式都一樣
      const shape = () => page.evaluate(() => [...document.querySelectorAll('[data-panel="holdings"], [data-panel="holdings"] *, .hd-one, .hd-one *')].map((e) => { const r = e.getBoundingClientRect(); return [e.getAttribute('class'), r.x, r.y, r.width, r.height, e.getAttribute('style')].join(' '); }));
      const small = await shape();
      assert.ok(small.length > 80);
      const times = 1_000_000;
      await give(holdings([...held(), position('A004', 1, 10, 10, { blocked: 'price' })].map((p) => ({ ...p, quantity: p.quantity * times, prevQuantity: p.prevQuantity === null ? null : p.prevQuantity * times, unrealizedPnl: p.unrealizedPnl! * times }))));
      await until(() => page.locator('.hd-body .hd-row').count(), (n) => n === 6, '換成大的那一份');
      await give(holdings(held().map((p) => ({ ...p, quantity: p.quantity * times, prevQuantity: p.prevQuantity === null ? null : p.prevQuantity * times, unrealizedPnl: p.unrealizedPnl! * times }))));
      await until(() => page.locator('.hd-body .hd-row').count(), (n) => n === 5, '換成大的那一份');
      assert.deepEqual(await shape(), small);
      await give(holdings(held()));
      if (kind === 'desk') {
        // 換到別的群組再回來：收掉的面板不再聽帳務
        const before = await listening(page);
        for (let i = 0; i < 3; i++) {
          await deskGroup(page, '自選股').click();
          await until(() => page.locator('[data-panel="holdings"]').count(), (n) => n === 0, '庫存收掉');
          await deskGroup(page, '庫存').click();
          await page.locator('.hd-body .hd-row').nth(4).waitFor();
        }
        assert.equal(await listening(page), before);
        // K 線關掉時，它裡面寫持有多少的那一行也不再聽
        await addDesktopPanel(page, 'kline');
        await until(() => listening(page), (n) => n === before + 1, '多一張 K 線多一個在聽的');
        await page.locator('.layout-lock').click();
        const offered = await page.locator('select[aria-label="新增面板"] option').allTextContents();
        assert.ok(offered.includes('K 線圖') && !offered.includes('庫存'), '「＋ 面板」不列庫存：它只在自選股的群組裡');
        const tab = tabLocator(page, 'K 線圖').last();
        await tab.click();
        await tab.locator('.dv-default-tab-action').click();
        await page.locator('.layout-lock').click();
        await until(() => listening(page), (n) => n === before, '關掉的不再聽');
      }
      for (const x of await got(page)) opened.add(x);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
  await server.resume();
  const all = manifests.flatMap(provided);
  assert.deepEqual([...opened].map((x) => x.split('=')[0]).filter((x, i, a) => a.indexOf(x) === i).sort(), all.sort(), '每個模組的每一塊都打開過');
  assert.deepEqual([...opened].filter((x) => x.endsWith('=true')).map((x) => x.split('=')[0]).sort(), SCANNED);
});

test('帳務清掉了：正在看庫存的畫面換回自選股，群組與眼睛不見，數字都不在', async () => {
  const { page } = desk;
  await give(null);
  await until(() => deskGroup(page, '庫存').count(), (n) => n === 0, '群組不見');
  await until(() => page.locator('.privacy-eye').count(), (n) => n === 0, '眼睛不見');
  assert.equal(await page.locator('[data-panel="holdings"]').count(), 0);
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-panel="kline"] .kl-holding').isVisible(), false);
  assert.deepEqual(desk.errors, []);
});

test('沒有即時名額的寫「快照」與幾點；斷線之後每一列、合計、K 線那一行都變灰，「更新」按不動，數字還在', async () => {
  const small = await startServer({ instruments: 30, startAt: '10:00', main: HOLDINGS_SERVER, extraArgs: ['--subscription-limit', '1'] });
  const context = await pairedPage(browser, small, DESKTOP);
  try {
    const { page } = context;
    await addToWatchlist(page, symbols(3));
    await small.admin('test.holdings', { state: holdings(held()) });
    await deskGroup(page, '庫存').click();
    const panel = page.locator('[data-panel="holdings"]');
    await panel.locator('.hd-row[data-instrument="SIM:A002"]').click();
    const snaps = () => panel.locator('.hd-c-price .hd-1').evaluateAll((list) => list.map((e) => (e as HTMLElement).dataset.snap ?? '').filter(Boolean));
    await until(snaps, (v) => v.length > 0 && v.every((x) => /^快照 \d\d:\d\d$/.test(x)), '有「快照」的列', 20_000);
    const grey = () => page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = 'var(--stale)';
      const stale = getComputedStyle(probe).color;
      probe.remove();
      return ['.hd-row[data-instrument="SIM:A001"] .hd-c-gain .hd-1', '.hd-total:nth-child(1) .hd-big', '.hd-total:nth-child(2) .hd-big', '.hd-market .num', '.kl-holding .hd-one-part:nth-child(5) .num'].map((s) => getComputedStyle(document.querySelector(s)!).color === stale);
    });
    assert.deepEqual(await grey(), [false, false, false, false, false]);
    await small.stop();
    await until(grey, (v) => v.every(Boolean), '斷線後變灰', 20_000);
    assert.equal(await panel.locator('.hd-refresh').isEnabled(), false);
    assert.match((await panel.locator('.hd-big').first().textContent())!, /\d/);
  } finally { await context.context.close(); await small.dispose(); }
});

test('檔數多、捲到最底時點「「今天」怎麼算」，展開的字整段看得到（電腦、手機）；左欄最窄時按鈕不撐寬面板', async () => {
  const many = symbols(14).map((s) => position(s, 1000, 10, 12));
  const old = { accounts: [{ accountRef: 'fake-S1', at: at('20:00', '2026-11-20'), emptyAt: null, unreadableAt: null }] };
  // 前面的測試清掉過帳務：先給，群組才在
  await give(holdings(many, old));
  for (const [kind, options] of [['desk', DESKTOP], ['phone', devices['iPhone 13']]] as const) {
    const one = await pairedPage(browser, server, { ...options });
    try {
      const { page } = one;
      if (kind === 'phone') { await page.locator('.phone-list').waitFor(); await phoneGroup(page, '庫存'); } else await deskGroup(page, '庫存').click();
      const panel = page.locator('[data-panel="holdings"]');
      await panel.locator('.hd-body .hd-row').nth(13).waitFor();
      await panel.locator('.hd-how > summary').click();
      const shown = () => panel.locator('.hd-how > div').evaluate((e) => {
        const r = e.getBoundingClientRect();
        return r.height > 0 && [r.top + 2, r.bottom - 2].every((y) => e.contains(document.elementFromPoint(r.left + 20, y)));
      });
      await until(shown, Boolean, `${kind}：說明看得到`);
      if (kind === 'phone') continue;
      await panel.evaluate((e) => { (e as HTMLElement).style.width = '200px'; });
      assert.equal(await panel.locator('.hd-refresh').textContent(), '更新即時庫存張數(11/20 20:00)');
      assert.deepEqual(await panel.locator('.hd').evaluate((e) => [e.scrollWidth - e.clientWidth, e.querySelector('.hd-line')!.scrollWidth - e.querySelector('.hd-line')!.clientWidth]), [0, 0]);
    } finally { await one.context.close(); }
  }
});

test('手機個股頁那一行：金額再長也不切掉（四位數股價、融資、兩個帳戶、七到九位數損益）；手機橫放時清單看得到、點得到', async () => {
  const long = (gain: number, quantity: number, asked = at('10:32'), last: HoldingsState['refresh']['last'] = null) => holdings([
    { ...position('A001', quantity, 501.37, 580, { kind: 'margin', prevQuantity: quantity - 1000 }), unrealizedPnl: gain }, position('A002', 1000, 10, 12, { accountRef: 'fake-S2' }), position('A003', 1000, 10, 12),
  ], { accounts: ['fake-S1', 'fake-S2'].map((accountRef) => ({ accountRef, at: asked, emptyAt: null, unreadableAt: null })), refresh: { state: 'idle', last, blocked: null } });
  const iphone = await pairedPage(browser, server, { ...devices['iPhone 13'] });
  try {
    const { page } = iphone;
    await page.locator('.phone-list tr[data-instrument="SIM:A001"]').waitFor();
    await give(long(-1_234_567, 5000));
    await phoneGroup(page, '庫存');
    await page.locator('.hd-row[data-instrument="SIM:A001"]').tap();
    // 個股頁點了之後才顯示；還藏著的時候 innerText 照樣讀得到字，量到的寬是 0
    await page.locator('.phone-quote .hd-one').waitFor();
    // 模擬的股價是三位數：把價格框撐到四位數那麼寬
    await page.locator('.phone-quote .qt-left').evaluate((e) => { (e as HTMLElement).style.minWidth = '176px'; });
    for (const [gain, quantity] of [[-1_234_567, 5000], [98_765_432, 123_456], [987_654_321, 1_234_567]] as const) {
     // 昨天查的多一顆「更新」、沒查成時更長：一樣不切掉、不蓋住
     const night = at('20:00', '2026-11-30');
     for (const [asked, count, last] of [[at('10:32'), 3, null], [night, 4, null], [night, 4, { at: at('10:01'), ok: false, reason: 'connections' }]] as const) {
      await give(long(gain, quantity, asked, last));
      await until(() => page.locator('.phone-quote .qt-holding').innerText(), (v) => v.includes(quantity.toLocaleString('en-US')), '換成新的股數');
      for (const width of [360, 375, 390]) {
        await page.setViewportSize({ width, height: 664 });
        const parts = await page.locator('.phone-quote .hd-one-row > *').evaluateAll((list) => list.filter((e) => (e as HTMLElement).offsetWidth > 0).map((e) => { const r = e.getBoundingClientRect(); return { text: e.textContent!, left: r.left, right: r.right, bottom: r.bottom }; }));
        assert.equal(parts.length, count, '昨日、現在、（更新）、損益與百分比');
        const side = await page.locator('.phone-quote .qt-pct').first().evaluate((x) => x.getBoundingClientRect().right); // 不蓋到左邊的漲跌幅
        for (const p of parts) assert.ok(p.left >= side && p.right <= width, `${width} 寬時「${p.text}」超出畫面：${p.left}～${p.right}`);
        const below = await page.locator('.pp-upper').first().evaluate((e) => e.getBoundingClientRect().top);
        assert.ok(parts.every((p) => p.bottom <= below + 1), '第二行沒有被下面蓋住');
      }
     }
    }
    assert.deepEqual(iphone.errors, []);
  } finally { await iphone.context.close(); }

  const { viewport: _v, ...touch } = devices['iPhone 13 landscape'];
  const wide = await pairedPage(browser, server, { ...touch, viewport: { width: 750, height: 342 } });
  try {
    const { page } = wide;
    await deskGroup(page, '庫存').tap();
    const row = page.locator('[data-panel="holdings"] .hd-row[data-instrument="SIM:A002"]');
    await row.tap({ timeout: 5000 });
    await until(() => row.getAttribute('class'), (v) => !!v?.includes('selected'), '點得到第二檔');
    const seen = await row.evaluate((e) => { const r = e.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return e.contains(top); });
    assert.equal(seen, true, '看得到');
  } finally { await wide.context.close(); }
  await give(holdings(held()));
});

test('開著過夜：過了午夜，庫存的「20:00」變成「昨天 20:00」（沒有庫存時沒有報價會叫它重畫）', async () => {
  const night = await startServer({ instruments: 5, startAt: '23:59:30', main: HOLDINGS_SERVER });
  const context = await browser.newContext({ ...DESKTOP, baseURL: night.origin, serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    // 一分鐘看一次的改成半秒一次，不用真的等
    await page.addInitScript(() => { const real = window.setInterval; window.setInterval = ((fn: () => void, ms: number) => real(fn, ms === 60_000 ? 500 : ms)) as typeof window.setInterval; });
    await page.goto('/');
    await page.fill('#pair-code', ((await night.admin('pair')) as { code: string }).code);
    await page.click('button[type=submit]');
    await addToWatchlist(page, symbols(1));
    await night.admin('test.holdings', { state: holdings([], { accounts: [{ accountRef: 'fake-S1', at: at('20:00'), emptyAt: null, unreadableAt: null }], closed: [sold('A001', 6841)] }) });
    await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"] .wl-name').click();
    await deskGroup(page, '庫存').click();
    const line = () => page.locator('[data-panel="kline"] .kl-holding').innerText().then((v) => v.replace(/\s+/g, ' ').trim());
    await until(line, (v) => v === '昨:6,841股 現:0股 (20:00)', '午夜以前的那一行');
    const when = () => page.locator('[data-panel="holdings"] .hd-refresh').textContent();
    await until(when, (v) => v === '更新即時庫存張數(20:00)', '午夜以前');
    await until(when, (v) => v === '更新即時庫存張數(昨天 20:00)', '過了午夜', 30_000);
    await until(line, (v) => v === '11/30:6,841股 現:0股 (昨天 20:00)', '過了午夜，那一行換成日期');
  } finally { await context.close(); await night.dispose(); }
});
