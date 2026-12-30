// 網頁 App 的端對端測試：美股第 3 段的畫面（docs/tasks/us-stocks.md）。伺服器是自編的美股行情（apps/server/tests/support/us-server.ts，
// 時段照真的美股市場規則、價格是公式算的），2026 年 12 月是冬天：台北 10:00 夜盤、17:00 盤前、22:30 正規盤、隔天 05:00 盤後、09:00 收完。
// 從正規盤快收盤開始，時鐘一路往前：盤後、休市、換日後的夜盤、盤前、正規盤開盤。看自選股、標題列與手機個股頁的兩種價格、
// 今日走勢的四段、買賣價一檔、K 線的價格軸與時間軸、十字線、畫線的時間標籤、量尺的天數、提醒的文字。
// 測試照順序跑。跑法：pnpm build:web && node --test apps/web/e2e/us-hours.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { closeOf, NVDA, referenceOf } from '../../server/tests/support/us-feed.ts';
import { addToWatchlist, afterLayout, at, chooseMode, deskDone, deskEdit, launchBrowser, pairedPage, showTab, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

// 美東的 12-01（二）與 12-02（三）；台北的 12-02 早上 05:00 是 12-01 的收盤
const D1 = '2026-12-01', D2 = '2026-12-02';
const TW = `SIM:${symbols(1)[0]}`;
const THIN = 'US:THIN';
let server: E2EServer;
let browser: Browser;
let desk: { context: BrowserContext; page: Page; errors: string[] };
let phone: { context: BrowserContext; page: Page; errors: string[] };

/** 畫布上寫過的字（圖表的軸、十字線、畫線都畫在畫布上）：texts() 拿到上次清掉之後寫的。 */
const spyCanvas = (page: Page) => page.addInitScript(() => {
  const w = window as unknown as { drawn: Set<string> };
  w.drawn = new Set();
  const fill = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (this: CanvasRenderingContext2D, text: string, ...rest: [number, number, number?]) { w.drawn.add(text); fill.call(this, text, ...rest); };
});
const clear = (page: Page) => page.evaluate(() => { (window as unknown as { drawn: Set<string> }).drawn.clear(); });
const texts = (page: Page) => page.evaluate(() => [...(window as unknown as { drawn: Set<string> }).drawn]);

before(async () => {
  server = await startServer({ instruments: 20, day: D2, startAt: '04:59:20', main: fileURLToPath(new URL('../../server/tests/support/us-server.ts', import.meta.url)) });
  browser = await launchBrowser();
  desk = await pairedPage(browser, server, { viewport: { width: 1536, height: 864 }, serviceWorkers: 'block', colorScheme: 'dark' });
  await spyCanvas(desk.page);
  await desk.page.reload();
  await desk.page.locator('[data-panel="watchlist"] .wl-add input').first().waitFor({ state: 'attached' });
  await addToWatchlist(desk.page, symbols(2));
  const wl = desk.page.locator('[data-panel="watchlist"][data-link="A"]').first();
  await deskEdit(desk.page, wl);
  await wl.locator('.wl-add input').fill('NVDA');
  await wl.locator('.wl-add input').press('Enter');
  await row(desk.page).waitFor({ timeout: 15_000 });
  await wl.locator('.wl-add input').fill('THIN');
  await wl.locator('.wl-add input').press('Enter');
  await row(desk.page, THIN).waitFor({ timeout: 15_000 });
  await deskDone(wl);
  await row(desk.page).locator('.wl-name').click();
  phone = await pairedPage(browser, server, { ...devices['iPhone 13'], viewport: { width: 390, height: 844 }, serviceWorkers: 'block', colorScheme: 'dark' });
  await row(phone.page).waitFor({ timeout: 15_000 });
  await row(phone.page).tap();
});
after(async () => {
  await phone?.context.close();
  await desk?.context.close();
  await browser?.close();
  await server?.dispose();
});

const row = (p: Page, id: string = NVDA) => p.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"]`).first();
const cents = (price: number) => (price / 10_000).toFixed(2);
const pct = (price: number, base: number) => { const x = ((price - base) / base) * 100; return `${x > 0 ? '+' : ''}${x.toFixed(2)}%`; };
/** 自選股那一列寫的盤外標籤：電腦在成交價左邊，手機在成交價下面。 */
const label = (p: Page) => p.evaluate((id) => {
  const tr = document.querySelector(`[data-panel="watchlist"] tr[data-instrument="${id}"]`)!;
  return (tr.querySelector('.wl-hours')?.textContent || tr.querySelector<HTMLElement>('[data-snap]')?.dataset.snap) ?? '';
}, NVDA);
/** 標籤照時鐘換，最多慢半分鐘。 */
const labelIs = async (text: string) => {
  for (const p of [desk.page, phone.page]) {
    await p.waitForFunction(([id, t]) => {
      const tr = document.querySelector(`[data-panel="watchlist"] tr[data-instrument="${id}"]`);
      return ((tr?.querySelector('.wl-hours')?.textContent || tr?.querySelector<HTMLElement>('[data-snap]')?.dataset.snap) ?? '') === t;
    }, [NVDA, text], { timeout: 45_000 });
  }
};
/** 大字的價格與盤外那一行：電腦在 K 線標題列，手機在個股頁。同一次讀完，兩次讀的中間價格會變。 */
const prices = (p: Page) => p.evaluate(() => {
  const box = document.querySelector('.phone-stock [data-panel="quote"]') ?? document.querySelector('[data-panel="kline"] .kl-title')!;
  const side = box.querySelector<HTMLElement>('.qt-outside, .kl-outside') ?? document.querySelector<HTMLElement>('.kl-outside');
  const list = document.querySelector('[data-panel="watchlist"] tr[data-instrument="US:NVDA"]')!;
  const text = (e: Element | null) => e?.textContent ?? '';
  const seen = (e: HTMLElement) => [...e.children].map((c) => text(c)).filter(Boolean);
  return {
    main: [text(box.querySelector('[data-testid="quote-last"], [data-testid="kline-last"]')), text(box.querySelector('.qt-pct, .kl-pct'))],
    outside: !side?.getClientRects().length ? undefined : seen(side),
    list: [text(list.querySelector('.wl-price') ?? list.querySelector('.wl-c-last')), text(list.querySelector('.wl-c-pct'))],
  };
});
const jump = (time: string, day = D2) => server.admin('sim.clock', { action: 'jump', ts: at(time, day) });

test('「還沒有這個週期的 K 線」寫在圖上，不壓到標題列與週期列', async () => {
  const tab = (name: string) => phone.page.locator('.phone-stock .pp-tab', { hasText: name }).first().tap();
  await tab('技術');
  await phone.page.locator('.kl-chart').first().waitFor();
  for (const { page } of [desk, phone]) {
    const gap = await page.locator('.kl').first().evaluate((kl) => {
      const status = kl.querySelector<HTMLElement>('.kl-status')!;
      const before = status.textContent;
      status.textContent = '還沒有這個週期的 K 線';
      const range = document.createRange(); range.selectNodeContents(status);
      const text = range.getBoundingClientRect(), bar = kl.querySelector('.kl-bar')!.getBoundingClientRect(), chart = kl.querySelector('.kl-chart')!.getBoundingClientRect();
      status.textContent = before;
      return { height: chart.height, below: text.top - Math.max(bar.bottom, chart.top), inside: chart.bottom - text.bottom };
    });
    assert.ok(gap.height > 0 && gap.below > 0 && gap.inside > 0, JSON.stringify(gap));
  }
  await tab('走勢');
});

test('正規盤：只有一個價格，自選股不寫標籤；股名是英文名、旁邊是代號；買賣價只有一列', async () => {
  await labelIs('');
  for (const { page } of [desk, phone]) {
    await page.waitForFunction(() => /\d/.test(document.querySelector('[data-testid="quote-last"], [data-testid="kline-last"]')?.textContent ?? ''));
    const p = await prices(page);
    assert.equal(p.outside, undefined);
    assert.match(p.main[0]!, /^\d{3}\.\d\d$/, '1 美元以上寫兩位');
    assert.deepEqual(p.list, p.main, '自選股和大字是同一個價格');
  }
  assert.deepEqual([await desk.page.locator('.kl-name').first().textContent(), await desk.page.locator('.kl-code').first().textContent()], ['Sample Chip', 'NVDA']);
  assert.deepEqual([await phone.page.locator('.phone-stock .qt-name').textContent(), await phone.page.locator('.phone-stock .qt-symbol').textContent()], ['Sample Chip', 'NVDA']);
  // 自選股：粗的是英文名，代號寫在下面；電腦版的名稱滑鼠停著看得到整個，台股的列沒有多一行
  const listed = (page: Page, name: string, code: string) => row(page).evaluate((tr, [n, c]) => [tr.querySelector(n!)?.textContent, tr.querySelector(c!)?.textContent?.replace('試撮', '')], [name, code]);
  assert.deepEqual([await listed(phone.page, '.wl-name', '.wl-code'), await listed(desk.page, '.wl-name-text', '.wl-side')], [['Sample Chip', 'NVDA'], ['Sample Chip', 'NVDA']]);
  assert.equal(await row(desk.page).locator('.wl-name-text').getAttribute('title'), 'Sample Chip');
  const [name, code, us, tw] = await Promise.all([row(desk.page).locator('.wl-name-text'), row(desk.page).locator('.wl-side'), row(desk.page), row(desk.page, TW)].map(async (e) => (await e.boundingBox())!));
  assert.ok(code!.y >= name!.y + name!.height - 2, '代號在名稱下面那一行');
  assert.ok(us!.height >= 40 && us!.height < 43, `兩行的列高 ${us!.height}`);
  assert.ok(us!.height > tw!.height && await row(desk.page, TW).locator('.wl-sub').count() === 0, '台股的列和以前一樣高');
  await showTab(desk.page, '五檔');
  await desk.page.waitForFunction(() => /\d\.\d\d/.test(document.querySelector('[data-panel="book"]')?.textContent ?? ''));
  const shown = () => desk.page.locator('[data-panel="book"] .bk-row').evaluateAll((list) => list.filter((e) => e.getClientRects().length).length);
  assert.equal(await shown(), 1, '不留五檔的空位');
  assert.equal(await desk.page.locator('[data-panel="book"] .bk-totals').first().isVisible(), false);
  // 台股照舊五列
  await row(desk.page, TW).locator('.wl-name').click();
  await desk.page.waitForFunction(() => !document.querySelector('[data-panel="book"]')?.querySelector('.bk-one') && !document.querySelector('.bk-one'));
  assert.equal(await shown(), 5);
  assert.deepEqual([await desk.page.locator('.kl-name').first().textContent(), await desk.page.locator('.kl-outside').count()], ['模擬一號', 0]);
  await row(desk.page).locator('.wl-name').click();
  await showTab(desk.page, '今日走勢');
});

test('收盤：標盤後；大字停在正規盤的收盤與當天的漲跌，盤外那一行與自選股寫最新的價格、和收盤比', async () => {
  await labelIs('盤後');
  // 盤後走一段：價格離開收盤價
  await jump('06:40:00');
  const close = closeOf(NVDA, D1), reference = referenceOf(NVDA, D1);
  for (const { page } of [desk, phone]) {
    await page.waitForFunction((t) => { const e = document.querySelector('[data-panel="watchlist"] tr[data-instrument="US:NVDA"]'); return e && !e.textContent!.includes(t); }, cents(close));
    await page.waitForTimeout(300);
    const p = await prices(page);
    const last = Math.round(Number(p.list[0]) * 10_000);
    assert.deepEqual(p.main, [cents(close), pct(close, reference)]);
    assert.notEqual(last, close);
    assert.deepEqual(p.list, [cents(last), pct(last, close)], '自選股和剛收的正規盤比');
    assert.deepEqual([p.outside![0], p.outside![1], p.outside!.at(-1)], ['盤後', cents(last), pct(last, close)]);
  }
  // 設提醒的視窗：代號與英文短名各寫一次
  await row(desk.page).click({ button: 'right' });
  await desk.page.locator('.wl-menu .wl-menu-alert').click();
  await desk.page.locator('dialog.alert-editor').waitFor({ state: 'visible' });
  assert.equal(await desk.page.locator('dialog.alert-editor').getAttribute('aria-label'), '設提醒：NVDA Sample Chip');
  await desk.page.keyboard.press('Escape');
});

/** 今日走勢：四段的名字、看得到的整點、正規盤底色的左右邊、線的最後一點。 */
const today = (p: Page) => p.evaluate(() => {
  const svg = [...document.querySelectorAll('[data-panel="intraday"] .ic-svg')].find((e) => e.getClientRects().length)!;
  const all = (sel: string) => [...svg.querySelectorAll(sel)];
  const band = svg.querySelector('.ic-regular')!;
  const x = Number(band.getAttribute('x'));
  return {
    names: all('.ic-session:not(.off)').map((e) => e.textContent), main: all('.ic-session-main').map((e) => e.textContent), hours: all('.ic-axis:not(.off)').map((e) => e.textContent),
    band: band.classList.contains('off') ? undefined : [x, x + Number(band.getAttribute('width'))], breaks: all('.ic-break').map((e) => Number(e.getAttribute('x1'))),
    last: Number((svg.querySelector('.ic-line.up')?.getAttribute('points') ?? '').split(' ').at(-1)?.split(',')[0]),
    boxes: all('.ic-axis:not(.off)').map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.right]; }),
  };
});

test('今日走勢：四段照台北時間從 10 點排到隔天 9 點，正規盤的底色不同，時間的字不擠在一起', async () => {
  for (const { page } of [desk, phone]) {
    await page.waitForFunction(() => (document.querySelector('[data-panel="intraday"] .ic-line.up')?.getAttribute('points') ?? '').length > 100);
    const t = await today(page);
    assert.deepEqual([t.names, t.main], [['夜盤', '盤前', '正規盤', '盤後'], ['正規盤']]);
    assert.equal(t.breaks.length, 3);
    assert.deepEqual(t.band, [t.breaks[1], t.breaks[2]]);
    assert.ok(t.last > t.breaks[2]!, '盤後接在最右邊那一段');
    assert.equal(t.hours[0], '10');
    assert.ok(t.hours.includes('17') && t.hours.includes('23') && t.hours.includes('05'), t.hours.join());
    t.boxes.forEach((b, i) => { if (i) assert.ok(b[0]! - t.boxes[i - 1]![1]! > 6, `${t.hours[i - 1]} 和 ${t.hours[i]} 只隔 ${b[0]! - t.boxes[i - 1]![1]!}`); });
  }
  // 換成台股：沒有底色，一天照舊
  await row(desk.page, TW).locator('.wl-name').click();
  await desk.page.waitForFunction(() => document.querySelector('[data-panel="intraday"] .ic-regular')?.classList.contains('off'));
  const tw = await today(desk.page);
  assert.deepEqual([tw.names, tw.breaks, tw.hours[0]], [[], [], '09']);
  await row(desk.page).locator('.wl-name').click();
});

test('K 線：價格軸與左上角寫兩位；5 分 K 的時間軸、十字線寫台北時間，盤外的也畫', async () => {
  const { page } = desk;
  const kline = page.locator('[data-panel="kline"][data-link="A"]').first();
  await clear(page);
  await chooseMode(kline, '5m');
  await page.waitForFunction(() => { const c = document.querySelector<HTMLElement>('[data-panel="kline"] .kl-chart'); return c?.dataset.shownMode === '5m' && c.dataset.instrument === 'US:NVDA' && Number(c.dataset.bars) > 200; }, undefined, { timeout: 20_000 });
  await afterLayout(page);
  const axis = await texts(page);
  assert.ok(axis.some((t) => /^\d{3}\.\d\d$/.test(t)), axis.join());
  assert.deepEqual(axis.filter((t) => /\.\d{3,}/.test(t)), [], '沒有四位小數');
  assert.match(await kline.locator('.kl-legend-item').first().textContent() ?? '', /^MA20 \d{3}\.\d\d$/);
  // 從最右邊往左指，一直到昨天：每一根的時間是台北時間，畫布上十字線的標籤也是
  const box = (await kline.locator('.kl-chart').boundingBox())!;
  const starts = new Set<string>();
  for (let x = box.x + box.width - 90; x > box.x + box.width * 0.3; x -= 40) {
    await clear(page);
    await page.mouse.move(x, box.y + box.height / 3);
    await afterLayout(page);
    await page.waitForTimeout(60);
    const start = Number(await kline.locator('[data-start]').first().getAttribute('data-start'));
    if (!start) continue;
    const taipei = new Date(start / 1000 + 8 * 3_600_000).toISOString();
    const text = `${taipei.slice(5, 7)}/${taipei.slice(8, 10)} ${taipei.slice(11, 16)}`;
    assert.ok((await texts(page)).includes(text), `${text}：${(await texts(page)).join()}`);
    starts.add(taipei.slice(11, 13));
  }
  assert.ok(starts.has('06') && starts.has('04') && starts.has('23'), `盤後、正規盤都有：${[...starts].join()}`);
  await page.mouse.move(5, 5);
});

test('畫線：趨勢線的時間標籤寫台北時間；量尺寫兩位小數，天數照台北的日期', async () => {
  const { page } = desk;
  const kline = page.locator('[data-panel="kline"][data-link="A"]').first();
  const box = (await kline.locator('.kl-chart canvas').first().boundingBox())!;
  const tool = (name: string) => page.evaluate((n) => { document.querySelector<HTMLButtonElement>(`[data-panel="kline"] .dr-tool[data-tool="${n}"]`)!.click(); }, name);
  /** 指著的那一根，台北的月、日、時、分。 */
  const point = async (x: number, y: number) => {
    await page.mouse.move(x, y, { steps: 3 });
    await afterLayout(page);
    return new Date(Number(await kline.locator('[data-start]').first().getAttribute('data-start')) / 1000 + 8 * 3_600_000).toISOString();
  };
  await kline.locator('.dr-tools').waitFor({ state: 'attached' });
  const [x1, x2, y1, y2] = [box.x + box.width * 0.45, box.x + box.width * 0.8, box.y + box.height * 0.5, box.y + box.height * 0.3];
  const a = await point(x1, y1), b = await point(x2, y2);
  /** 這一根（5 分鐘）裡的時間，寫成 12-01 21:26。 */
  const within = (iso: string) => (t: string) => { const m = Date.parse(`2026-${t.replace(' ', 'T')}:00Z`) - Date.parse(`${iso.slice(0, 16)}:00Z`); return /^\d\d-\d\d \d\d:\d\d$/.test(t) && m >= 0 && m < 300_000; };
  await tool('trend');
  await page.locator('[data-panel="kline"] .dr-tool[data-tool="trend"].active').waitFor({ state: 'attached' });
  await page.mouse.click(x1, y1);
  await page.mouse.move(x2, y2, { steps: 4 });
  await clear(page);
  await page.mouse.click(x2, y2);
  await kline.locator('.dr-bar:not([hidden])').waitFor();
  await afterLayout(page);
  const tags = await texts(page);
  assert.ok(tags.some(within(a)) && tags.some(within(b)), `${a}、${b}：${tags.join()}`);
  await page.keyboard.press('Delete');
  // 量尺：同樣兩點
  await tool('measure');
  await page.locator('[data-panel="kline"] .dr-tool[data-tool="measure"].active').waitFor({ state: 'attached' });
  await page.mouse.click(x1, y1);
  await page.mouse.move(x2, y2, { steps: 4 });
  await clear(page);
  await page.mouse.click(x2, y2);
  await page.waitForTimeout(200);
  const ruler = await texts(page);
  assert.ok(ruler.some((t) => /^\+\d+\.\d\d · \+\d+\.\d\d%$/.test(t)), ruler.join());
  const days = (Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 86_400_000;
  assert.ok(ruler.some((t) => t.endsWith(` 根 · ${days} 天`)), `${days} 天：${ruler.join()}`);
  await page.mouse.move(5, 5);
  await page.keyboard.press('Escape');
});

test('收完之後標休市，盤後的價格與漲跌留著', async () => {
  // 過了晚到的成交還收的那幾分鐘，伺服器才把這一天的 1 分 K 合成日 K（夜盤時的漲跌要用）
  await jump('09:08:00');
  await labelIs('休市');
  const close = closeOf(NVDA, D1);
  for (const { page } of [desk, phone]) {
    const p = await prices(page);
    assert.deepEqual([p.main[0], p.outside![0], p.outside!.at(-1)], [cents(close), '盤後', '休市']);
    assert.equal(p.list[1], pct(Number(p.list[0]) * 10_000, close));
  }
  // 換到盤後完全沒有成交的：只寫休市，不留著上一檔的漲跌；換回來又寫得出來
  await row(desk.page, THIN).locator('.wl-name').click();
  await desk.page.waitForFunction((t) => document.querySelector('[data-testid="kline-last"]')?.textContent === t, cents(closeOf(THIN, D1)));
  assert.deepEqual((await prices(desk.page)).outside, ['休市']);
  // 沒有多年的日 K（第 4 段）：日 K 的圖寫原因，換到有的那一檔就不見
  const kline = desk.page.locator('[data-panel="kline"][data-link="A"]').first();
  await chooseMode(kline, '1d');
  await kline.locator('.kl-daily-note', { hasText: 'Tiingo 沒有這個代號' }).waitFor();
  if (process.env.SHOT) await desk.page.screenshot({ path: process.env.SHOT });
  await row(desk.page).locator('.wl-name').click();
  await desk.page.waitForFunction((t) => document.querySelector('[data-testid="kline-last"]')?.textContent === t, cents(close));
  assert.equal((await prices(desk.page)).outside![0], '盤後');
  await kline.locator('.kl-daily-note').waitFor({ state: 'hidden' });
  await chooseMode(kline, '5m');
});

test('夜盤：換了一天，大字還是剛才那個正規盤的收盤與當天的漲跌，盤外那一行和它比', async () => {
  await jump('10:30:00');
  await labelIs('夜盤');
  const close = closeOf(NVDA, D1);
  assert.equal(close, referenceOf(NVDA, D2));
  for (const { page } of [desk, phone]) {
    await page.waitForFunction((t) => [...document.querySelectorAll('[data-testid="quote-last"], [data-testid="kline-last"]')].some((e) => e.textContent === t), cents(close));
    await page.waitForFunction(() => /夜盤/.test(document.querySelector('.phone-stock .qt-outside, .kl-outside')?.textContent ?? ''));
    // 前一個正規盤的漲跌要最近兩根日 K，晚一點到
    await page.waitForFunction((t) => [...document.querySelectorAll('.phone-stock .qt-change .qt-pct, .kl-title > .kl-pct')].some((e) => e.textContent === t), pct(close, referenceOf(NVDA, D1)), { timeout: 15_000 });
    const p = await prices(page);
    assert.deepEqual([p.outside![0], p.outside![1], p.outside!.at(-1)], ['夜盤', p.list[0], p.list[1]]);
    assert.equal(p.list[1], pct(Number(p.list[0]) * 10_000, close));
  }
  const t = await today(desk.page);
  assert.ok(t.last < t.breaks[0]!, '前一天的走勢清掉，從夜盤重畫');
});

test('盤前、正規盤開盤：標籤跟著換，開盤後大字換成今天正規盤的，盤外那一行收起來', async () => {
  await jump('20:00:00');
  await labelIs('盤前');
  // 總量寫在右邊、柱子還沒畫到的地方；面板窄時（iPad 橫放的大小）也不壓到柱子
  await jump('21:50:00');
  const size = desk.page.viewportSize()!;
  await desk.page.setViewportSize({ width: 1180, height: 820 });
  await desk.page.waitForTimeout(1500); // 等圖照新的寬度重畫，不然看到的是拉寬時的位置
  await desk.page.waitForFunction(() => {
    const svg = [...document.querySelectorAll('[data-panel="intraday"] .ic-svg')].find((e) => e.getClientRects().length)!;
    const bars = [...svg.querySelectorAll('.ic-vol')].map((e) => e.getBoundingClientRect().right), total = svg.querySelector('.ic-total')!;
    const right = Math.max(...bars);
    return right > svg.querySelector('.ic-break')!.getBoundingClientRect().right + 20 && total.textContent!.includes('股') && total.getBoundingClientRect().left > right;
  }, undefined, { timeout: 10_000 });
  await desk.page.setViewportSize(size);
  await jump('22:29:50');
  await labelIs('');
  for (const { page } of [desk, phone]) {
    await page.waitForFunction(() => !document.querySelector('.phone-stock .qt-outside, .kl-outside'), undefined, { timeout: 45_000 });
    const p = await prices(page);
    assert.deepEqual(p.list, p.main);
    assert.equal(p.main[1], pct(Number(p.main[0]) * 10_000, referenceOf(NVDA, D2)));
  }
  assert.deepEqual([desk.errors, phone.errors], [[], []]);
});
