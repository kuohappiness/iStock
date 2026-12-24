// 網頁 App 的端對端測試：台指期第 4 段（畫面，docs/tasks/taifex-futures.md）。伺服器多一檔自編的台指期 TAIFEX:TXFR1
// （apps/server/tests/support/futures-server.ts，時段照真的期貨市場規則、價格是公式算的）。
// 電腦：搜尋加入自選股；今日走勢 15:00 畫到隔天 13:45，夜盤與日盤中間有分隔；過了午夜接著畫、日盤接在分隔右邊；
// 接在 K 線旁邊時時間不擠在一起；15:00 換日清掉重畫。手機：股名下方寫漲跌點數，個股頁的走勢、五檔。
// 測試照順序跑，時鐘一路往前。跑法：pnpm build:web && node --test apps/web/e2e/futures.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { formatPrice, marketDays } from '@istock/sdk';
import { FUTURE, minuteBars, referenceOf, ROLL_SPREAD } from '../../server/tests/support/futures-feed.ts';
import { addToWatchlist, afterLayout, at, chooseMode, deskEdit, launchBrowser, pairedPage, startServer, symbols, tabLocator } from './harness.ts';
import type { E2EServer } from './harness.ts';

const NEXT = '2026-12-02';
let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

/** 開一台從 day 的 startAt 開始的伺服器，配對、把台指期加進自選股、點開。 */
async function begin(day: string, startAt: string): Promise<void> {
  await finish();
  server = await startServer({ instruments: 20, day, startAt, main: fileURLToPath(new URL('../../server/tests/support/futures-server.ts', import.meta.url)) });
  ({ context, page, errors } = await pairedPage(browser, server, { viewport: { width: 1536, height: 864 }, serviceWorkers: 'block', colorScheme: 'dark' }));
  await addToWatchlist(page, symbols(2));
  const wl = page.locator('[data-panel="watchlist"][data-link="A"]').first();
  await deskEdit(page, wl);
  await wl.locator('.wl-add input').fill('TXFR1');
  await wl.locator('.wl-add input').press('Enter');
  await row().waitFor({ timeout: 15_000 });
  await wl.locator('.wl-edit').click();
  await row().locator('.wl-name').click();
}
async function finish(): Promise<void> {
  await context?.close();
  await server?.dispose();
}
before(async () => { browser = await launchBrowser(); });
after(async () => {
  await finish();
  await browser?.close();
});

const row = (p = page) => p.locator(`[data-panel="watchlist"] tr[data-instrument="${FUTURE}"]`);
/** 今日走勢：線有幾點、第一點與最後一點的橫座標、分隔線在哪、寫出來的整點與兩段的名字、總量。 */
const chart = (p = page) => p.evaluate(() => {
  const svg = document.querySelector('[data-panel="intraday"] .ic-svg')!;
  const xs = (svg.querySelector('.ic-line.up')?.getAttribute('points') ?? '').split(' ').filter(Boolean).map((t) => Number(t.split(',')[0]));
  const text = (sel: string) => [...svg.querySelectorAll(sel)].map((e) => e.textContent ?? '');
  return {
    blank: svg.classList.contains('blank'), count: xs.length, first: xs[0], last: xs.at(-1), split: Number(svg.querySelector('.ic-break')?.getAttribute('x1')),
    hours: text('.ic-axis:not(.off)'), names: text('.ic-session'), total: text('.ic-total')[0],
  };
});
const chartHas = (count: number, p = page) => p.waitForFunction((n) => (document.querySelector('[data-panel="intraday"] .ic-line.up')?.getAttribute('points') ?? '').split(' ').filter(Boolean).length >= n, count, { timeout: 20_000 });

test('電腦：加入自選股；報價是整數點、和參考價比；今日走勢從 15:00 開始，標出夜盤、日盤，量寫口', async () => {
  await begin('2026-12-01', '23:59:30');
  assert.match(await row().locator('.wl-name').textContent() ?? '', /^台指期/);
  await chartHas(539);
  const c = await chart();
  assert.deepEqual(c.names, ['夜盤', '日盤']);
  assert.equal(c.hours[0], '15');
  assert.ok(c.hours.includes('09'), `日盤的第一個整點一定寫：${c.hours.join()}`);
  assert.match(c.total!, /^總量 [\d,]+ 口$/);
  assert.ok(c.last! < c.split, '還在夜盤：線在分隔左邊');
  // 沒有漲停、跌停可以寫：上下兩格不填色
  assert.equal(await page.locator('[data-panel="intraday"] .ic-axis-box-up').evaluate((e) => getComputedStyle(e).fill), 'none');
  assert.equal(await page.locator('[data-panel="intraday"] .ic-axis-price-ref').textContent(), String(referenceOf(NEXT)));
  const up = Number(await page.locator('[data-panel="intraday"] .ic-axis-price-up').textContent());
  assert.ok(up > referenceOf(NEXT) && up < referenceOf(NEXT) * 1.05, `上下照今天的高低放，不是 ±10%：${up}`);
  const last = Number(await row().locator('.wl-c-last').textContent());
  assert.ok(Number.isInteger(last) && last > 20_000, `整數點：${last}`);
});

test('過了午夜：同一個交易日，走勢接著畫、前一晚的不清掉', async () => {
  const before = await chart();
  // 照真的時鐘走過午夜
  await page.waitForFunction((n) => (document.querySelector('[data-panel="intraday"] .ic-line.up')?.getAttribute('points') ?? '').split(' ').length > n + 1, before.count, { timeout: 120_000 });
  const midnight = await chart();
  assert.equal(midnight.first, before.first, '前一晚的還在');
  assert.ok(midnight.last! > before.last!);
  assert.ok(midnight.last! < midnight.split);
  assert.deepEqual(errors, []);
});

test('日盤開盤：接在分隔右邊，夜盤的還在', async () => {
  await begin(NEXT, '08:44:35');
  await chartHas(840);
  const early = await chart();
  assert.ok(early.last! < early.split, '日盤還沒開');
  await page.waitForFunction(() => { const s = document.querySelector('[data-panel="intraday"] .ic-svg')!; const x = Number((s.querySelector('.ic-line.up')?.getAttribute('points') ?? '').split(' ').at(-1)?.split(',')[0]); return x >= Number(s.querySelector('.ic-break')?.getAttribute('x1')); }, undefined, { timeout: 60_000 });
  const morning = await chart();
  assert.ok(morning.count > 840 && morning.first === early.first);
});

test('頂端：台股休市、正在看的台指期開著，寫「日盤」不寫「休市」；換成股票寫「休市」', async () => {
  // 模擬行情沒有台股休市、期貨開著的時候（週五的夜盤到週六早上）：第二台裝置的連線中間插一則「台股休市」
  const other = await pairedPage(browser, server, { viewport: { width: 1536, height: 864 }, serviceWorkers: 'block' });
  try {
    await other.page.routeWebSocket('**/ws', (ws) => {
      const upstream = ws.connectToServer();
      upstream.onMessage((m) => ws.send(typeof m === 'string' && JSON.parse(m).type === 'hello' ? JSON.stringify({ ...JSON.parse(m), market: 'closed' }) : m));
      ws.onMessage((m) => upstream.send(m));
    });
    await other.page.reload();
    const says = (text: string) => other.page.waitForFunction((t) => document.querySelector('.pt-text')?.textContent === t, text, { timeout: 15_000 });
    await row(other.page).locator('.wl-name').click();
    await says('日盤');
    await other.page.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${symbols(1)[0]}"] .wl-name`).click();
    await says('休市');
  } finally { await other.context.close(); }
});

test('換月：日 K 以前的月份照價差調平、最新的月份是真價；換月那一根畫細線，指到時寫調了多少；沒有價差的那一次寫沒調', async () => {
  const kline = page.locator('[data-panel="kline"][data-link="A"]').first();
  await page.mouse.move(5, 5);
  await chooseMode(kline, '1d+adj');
  const rolls = '[data-panel="kline"] .kl-chart[data-rolls]';
  await page.locator(rolls).first().waitFor({ timeout: 15_000 });
  const start = (day: string) => at('00:00', day);
  assert.equal(await page.locator(rolls).first().getAttribute('data-rolls'), `${start('2026-10-22')}: ${start('2026-11-19')}:${ROLL_SPREAD}`);
  const box = (await kline.locator('.kl-chart').boundingBox())!;
  const close = (day: string) => minuteBars(day).at(-1)!.close;
  /** 從右往左移，一根一根讀：日期 → 收盤與換月那一欄。 */
  const read = new Map<number, { close: number; roll: string | null }>();
  for (let x = box.x + box.width - 80; x > box.x + 4; x -= 3) {
    await page.mouse.move(x, box.y + box.height / 3);
    await afterLayout(page);
    const got = await kline.evaluate((e) => ({ start: Number(e.querySelector('[data-start]')?.getAttribute('data-start')), close: Number(e.querySelectorAll('.kl-info-value')[3]?.textContent), roll: e.querySelector('.kl-info-roll')?.textContent ?? null }));
    read.set(got.start, { close: got.close, roll: got.roll });
    if (got.start < start('2026-10-21')) break;
  }
  const expected: [string, number, string | null][] = [
    ['2026-10-21', ROLL_SPREAD, null], ['2026-10-22', ROLL_SPREAD, '缺價差，沒調'], ['2026-11-18', ROLL_SPREAD, null], ['2026-11-19', 0, `+${ROLL_SPREAD} 點`], ['2026-11-20', 0, null],
  ];
  for (const [day, offset, roll] of expected) assert.deepEqual(read.get(start(day)), { close: close(day) + offset, roll }, day);
  await page.mouse.move(5, 5);
  assert.deepEqual(errors, []);
});

test('今天的日 K 和參考價比；5 分 K：接在 K 線旁邊時，整點的字不擠在一起', async () => {
  const kline = page.locator('[data-panel="kline"][data-link="A"]').first();
  await page.mouse.move(5, 5);
  await chooseMode(kline, '1d+adj');
  const info = kline.locator('.kl-info-change');
  await page.waitForFunction(() => /\d/.test(document.querySelector('[data-panel="kline"] .kl-info-change')?.textContent ?? ''), undefined, { timeout: 15_000 });
  // 一次讀完：日盤開著，兩次讀的中間價格會變
  const shown = await kline.evaluate((e) => ({ close: Number(e.querySelectorAll('.kl-info-value')[3]!.textContent), change: Number(e.querySelector('.kl-info-change')!.textContent) }));
  assert.equal(shown.change, Math.abs(shown.close - referenceOf(NEXT)), '日 K 的漲跌和參考價比，不是前一根的收盤');
  // 以前的日子手上沒有那天的參考價：照舊和前一根的收盤比
  const box = (await kline.locator('.kl-chart').boundingBox())!;
  const todayStart = await kline.locator('[data-start]').first().getAttribute('data-start');
  // 從價格軸上開始往左移，碰到的第一根以前的就是前一天
  for (let x = box.x + box.width - 30; x > box.x + box.width / 2; x -= 2) {
    await page.mouse.move(x, box.y + box.height / 3);
    await afterLayout(page);
    const at = await kline.locator('[data-start]').first().getAttribute('data-start');
    if (at && Number(at) < Number(todayStart)) break;
  }
  const dayClose = (day: string) => minuteBars(day).at(-1)!.close;
  const previous = marketDays('TAIFEX').previous(NEXT), before = marketDays('TAIFEX').previous(previous);
  assert.equal(Number(await kline.locator('.kl-info-value').nth(3).textContent()), dayClose(previous), '指著前一天那一根');
  assert.equal(Number(await info.textContent()), Math.abs(dayClose(previous) - dayClose(before)));
  await page.mouse.move(5, 5);
  await chooseMode(kline, '5m');
  // 編輯版面：把今日走勢的標籤拖到今天那根 K 棒右邊
  await page.locator('.layout-lock').click();
  await afterLayout(page);
  const tab = (await tabLocator(page, '今日走勢').boundingBox())!;
  const kl = (await kline.locator('.kl-chart').boundingBox())!;
  await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
  await page.mouse.down();
  await page.mouse.move(tab.x + tab.width / 2 + 20, tab.y + tab.height / 2 + 20, { steps: 5 });
  await page.mouse.move(kl.x + kl.width - 140, kl.y + kl.height / 2, { steps: 12 });
  await page.waitForTimeout(150);
  await page.mouse.up();
  await page.locator('.layout-lock').click();
  await page.locator('.kl-today .ic-svg:not(.blank)').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(400);
  const seen = await page.locator('.kl-today .ic-axis:not(.off)').evaluateAll((es) => es.map((e) => { const r = e.getBoundingClientRect(); return { text: e.textContent!, left: r.left, right: r.right }; }));
  assert.equal(seen[0]!.text, '15:00');
  assert.ok(seen.some((s) => s.text === '09:00'));
  seen.forEach((s, i) => { if (i) assert.ok(s.left > seen[i - 1]!.right, `${seen[i - 1]!.text} 和 ${s.text} 疊在一起`); });
  assert.equal(await page.locator('.kl-today .ic-ref').textContent(), `參考價 ${referenceOf(NEXT)}`);
  assert.equal((await chart()).count > 840, true, '夜盤和日盤都在');
});

test('手機：股名下方寫漲跌點數、不寫代號；個股頁的走勢有夜盤與日盤，五檔是整數點', async () => {
  const phone = await pairedPage(browser, server, { ...devices['iPhone 13'], viewport: { width: 390, height: 844 }, serviceWorkers: 'block', colorScheme: 'dark' });
  const p = phone.page;
  try {
    await row(p).waitFor({ timeout: 15_000 });
    await p.waitForFunction((id) => /^[▲▼]?\d+$/.test(document.querySelector(`tr[data-instrument="${id}"] .wl-points`)?.firstChild?.textContent ?? ''), FUTURE, { timeout: 20_000 });
    const shown = await row(p).evaluate((tr) => ({ points: tr.querySelector('.wl-points')!.firstChild!.textContent!, up: tr.querySelector('.wl-points')!.classList.contains('up'), last: Number(tr.querySelector('.wl-price')!.textContent) }));
    const diff = shown.last - referenceOf(NEXT);
    assert.equal(shown.points, `${diff > 0 ? '▲' : diff < 0 ? '▼' : ''}${formatPrice(Math.abs(diff), 0)}`);
    assert.equal(shown.up, diff > 0);
    // 簡圖：夜盤加日盤都在
    await p.waitForFunction((id) => (document.querySelector(`tr[data-instrument="${id}"] .wl-sp-line`)?.getAttribute('points') ?? '').split(' ').length > 840, FUTURE, { timeout: 20_000 });
    await row(p).tap();
    await chartHas(840, p);
    const c = await chart(p);
    assert.deepEqual(c.names, ['夜盤', '日盤']);
    assert.deepEqual(c.hours, ['15', '17', '19', '21', '23', '01', '03', '09', '11', '13']);
    // 量柱併成每個像素一根以下
    assert.ok(await p.locator('[data-panel="intraday"] .ic-vol').count() < 320);
    await p.locator('.phone-stock').getByText('五檔', { exact: true }).first().tap();
    await p.waitForFunction(() => /\d{5}/.test(document.querySelector('[data-panel="book"]')?.textContent ?? ''), undefined, { timeout: 15_000 });
    assert.doesNotMatch(await p.locator('[data-panel="book"]').textContent() ?? '', /\d\.\d/, '沒有小數');
    // 日 K 長按今天那一根：和參考價比。夜盤第一筆就開在參考價（不是前一天的收盤），所以「開」不上色
    assert.notEqual(minuteBars(marketDays('TAIFEX').previous(NEXT)).at(-1)!.close, referenceOf(NEXT));
    await p.locator('.phone-stock .pp-upper .pp-tab', { hasText: /^技術$/ }).tap();
    const chartBox = p.locator('.phone-stock [data-panel="kline"] .kl-chart');
    await p.waitForFunction(() => { const c = document.querySelector<HTMLElement>('.phone-stock [data-panel="kline"] .kl-chart'); return Number(c?.dataset.bars) > 10 && c?.dataset.shownMode?.startsWith('1d'); }, undefined, { timeout: 15_000 });
    const box = (await chartBox.boundingBox())!;
    const pressBox = p.locator('.phone-stock [data-testid="kline-press"]');
    const cdp = await phone.context.newCDPSession(p);
    const finger = (type: 'touchStart' | 'touchMove' | 'touchEnd', x?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y: box.y + box.height / 2 }] });
    let x = box.x + box.width - 100;
    await finger('touchStart', x);
    await pressBox.waitFor({ state: 'visible' });
    // 往右拖到最新那一根
    for (; x < box.x + box.width - 30 && await pressBox.locator('dd').first().textContent() !== '12/02'; x += 2) { await finger('touchMove', x); await afterLayout(p); }
    await finger('touchEnd');
    const open = pressBox.locator('dd').nth(1);
    assert.equal(await open.textContent(), String(referenceOf(NEXT)));
    assert.equal(await open.getAttribute('data-dir'), 'flat');
    assert.deepEqual(phone.errors, []);
  } finally { await phone.context.close(); }
});

test('15:00 換日：前一天的走勢清掉，從新的夜盤重畫，參考價換成新的', async () => {
  await server.admin('sim.clock', { action: 'jump', ts: at('14:59:55', NEXT) });
  const fresh = marketDays('TAIFEX').next(NEXT);
  await page.waitForFunction((ref) => document.querySelector('.kl-today .ic-ref')?.textContent === `參考價 ${ref}`, referenceOf(fresh), { timeout: 45_000 });
  await page.waitForFunction(() => { const n = (document.querySelector('[data-panel="intraday"] .ic-line.up')?.getAttribute('points') ?? '').split(' ').filter(Boolean).length; return n >= 1 && n < 5; }, undefined, { timeout: 30_000 });
  assert.ok(Math.abs(Number(await row().locator('.wl-c-last').textContent()) - minuteBars(fresh)[0]!.open) < 40);
  assert.deepEqual(errors, []);
});
