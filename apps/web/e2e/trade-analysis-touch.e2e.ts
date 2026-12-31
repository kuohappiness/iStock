// 網頁 App 的端對端測試：交易分析第 6 段（docs/tasks/trade-analysis.md）：手機與 iPad。數字對不對在另外兩份，這裡看排法、手指與遮住金額。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, Page } from 'playwright';
import { launchBrowser, startServer } from './harness.ts';
import type { E2EServer } from './harness.ts';
import { tradeRows } from '../../../modules/trade-analysis/src/core.ts';
import { FakeAnalysis } from './analysis-kit.ts';
import { amountsIn, button, enter, eye, MASK, openTab, signed, total } from './analysis-page.ts';
import type { Tab } from './analysis-page.ts';
import { holdings, HOLDINGS_SERVER, position } from './holdings-kit.ts';
import { everything, near, until, where } from './scan.ts';

let server: E2EServer;
let browser: Browser;
let phone: Tab;
const OPEN: Tab[] = [];
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const IPAD = { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true };
const open = async (screen: typeof PHONE, fake?: FakeAnalysis): Promise<Tab> => {
  const tab = await openTab(browser, server, fake, screen);
  OPEN.push(tab);
  await enter(tab.page);
  await tab.page.locator('.ta-hero').waitFor();
  return tab;
};
const SECTIONS = { 獲利: 4, 風險: 3, 勝率: 3, 習慣: 5, 成本: 3 } as const;
const scroll = (page: Page, top: number) => page.locator('.ta').evaluate((e, y) => { e.scrollTop = y; }, top);
const at = (page: Page) => page.locator('.ta').evaluate((e) => Math.round(e.scrollTop));
const quiet = (page: Page) => until(() => page.locator('.ta').innerText(), (t) => !t.includes('正在拿資料'), '拿好資料');
const tap = (page: Page, name: string) => button(page, name).tap();
/** 等畫面畫過幾次：捲動、換大小之後，瀏覽器要到下一次畫才通知頁面。 */
const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => { let n = 4; const next = () => (n-- ? requestAnimationFrame(next) : done()); next(); }));
/** 從頭捲到底，每一張圖都畫出來。 */
async function down(page: Page): Promise<void> {
  for (let y = 0; ; y += 600) {
    await scroll(page, y);
    await frames(page);
    await quiet(page);
    if (await page.locator('.ta').evaluate((e) => e.scrollTop + e.clientHeight >= e.scrollHeight - 1)) break;
  }
  await until(() => page.locator('.ta-section:not(:has(.ta-view))').count(), (n) => n === 0, '每一張都畫了');
}
/** 跑到畫面外、圖上的字跑到圖外面的：左右捲才看得到，或根本看不到。 */
const outside = (page: Page): Promise<string[]> => page.locator('.ta').evaluate((root) => {
  const wide = root.getBoundingClientRect();
  const out = root.scrollWidth > root.clientWidth ? [`整頁 ${root.scrollWidth} > ${root.clientWidth}`] : [];
  for (const e of root.querySelectorAll('.ta-body *')) {
    const box = e.getBoundingClientRect();
    const frame = e.tagName === 'text' ? e.closest('svg')!.getBoundingClientRect() : wide;
    if (box.width > 0 && (box.left < frame.left - 1 || box.right > frame.right + 1)) out.push(`${e.tagName} ${e.getAttribute('class')} 「${(e.textContent ?? '').slice(0, 24)}」 ${Math.round(box.left)}～${Math.round(box.right)}`);
    // 自己裝不下、被切掉的
    if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === 'hidden') out.push(`切掉 ${e.getAttribute('class')} 「${(e.textContent ?? '').slice(0, 24)}」`);
  }
  return out;
});
/** 五頁與長期持有，每一頁都捲到底。 */
async function walk(page: Page, each: (name: string) => Promise<void>): Promise<void> {
  for (const [tab, count] of Object.entries(SECTIONS)) {
    await tap(page, tab);
    await down(page);
    assert.equal(await page.locator('.ta-section').count(), count, tab);
    await each(tab);
  }
  // 換範圍的在最上面，捲下去之後那個位置寫總損益
  await scroll(page, 0);
  await tap(page, '長期持有');
  await down(page);
  await each('長期持有');
  await scroll(page, 0);
  await tap(page, '全部');
  await quiet(page);
}

before(async () => {
  server = await startServer({ instruments: 20, startAt: '10:00', main: HOLDINGS_SERVER });
  await server.admin('test.holdings', { state: holdings([position('A001', 7919, 501.37, 580)]) });
  browser = await launchBrowser();
  phone = await open(PHONE);
});
after(async () => {
  for (const t of OPEN) await t.context.close();
  await browser?.close();
  await server?.dispose();
});

test('AC-T-18 手機：五頁與長期持有從頭捲到底，沒有東西跑到畫面外；最小的手機、全部期間也一樣', async () => {
  const { page, errors } = phone;
  assert.equal(await page.locator('.tabbar [data-tab^="page-"]').count(), 0, '入口還沒開');
  assert.equal(await page.locator('.ta-body').getByRole('group', { name: '圖' }).count(), 0, '不用切換圖');
  const small = () => page.locator('.ta select').evaluateAll((list) => list.filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16).map((e) => e.getAttribute('aria-label')));
  await walk(page, async (name) => { assert.deepEqual(await outside(page), [], name); assert.deepEqual(await small(), [], 'iPhone 點了小於 16px 的選單會放大整頁'); });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('.ta-period').first().selectOption('all');
  await walk(page, async (name) => { assert.deepEqual(await outside(page), [], `${name}，360 寬、全部期間`); });
  await page.setViewportSize(PHONE.viewport);
  await page.locator('.ta-period').first().selectOption({ index: 0 });
  await quiet(page);
  assert.deepEqual(errors, []);
});

test('入口打開以前：手機從設定頁最下面點進去，寫明是試用的；快捷列停在「設定」，回得來；沒有帳務就不列', async () => {
  const { page, errors } = phone;
  await page.locator('.tabbar [data-tab="settings"]').tap();
  const line = page.locator('.settings [data-trial="trade-analysis"]');
  assert.equal(await line.innerText(), '交易分析　試用中，數字還沒核對過');
  // 伺服器沒有帳務：那一行不見，其他的還在
  await server.admin('test.holdings', { state: null });
  await until(() => line.count(), (n) => n === 0, '沒有帳務就不列');
  assert.equal(await page.locator('.settings-more a').count(), 2);
  await server.admin('test.holdings', { state: holdings([position('A001', 7919, 501.37, 580)]) });
  await line.waitFor();
  await line.locator('a').tap();
  await page.locator('.ta-hero').waitFor();
  assert.equal(await page.locator('.tabbar [aria-current]').getAttribute('data-tab'), 'settings');
  await page.locator('.tabbar [data-tab="settings"]').tap();
  await line.waitFor();
  await enter(page);
  await page.locator('.ta-hero').waitFor();
  assert.deepEqual(errors, []);
});

test('AC-T-18 iPad：直放往下排、沒有東西跑到畫面外；轉成橫放一次一張，和電腦一樣', async () => {
  const { page, errors } = await open(IPAD);
  for (const width of [820, 744]) {
    await page.setViewportSize({ width, height: 1133 });
    await walk(page, async (name) => { assert.deepEqual(await outside(page), [], `${name}，${width} 寬`); });
  }
  await tap(page, '風險');
  await page.setViewportSize({ width: 1180, height: 820 });
  await until(() => page.locator('.ta-section').count(), (n) => n === 0, '換成橫放');
  assert.deepEqual(await page.getByRole('group', { name: '圖' }).locator('button').allInnerTexts(), ['回撤', '滾動波動率', '持股集中度']);
  assert.equal(await page.locator('.ta-view').count(), 1);
  // 1920 是一般的電腦螢幕：內容有最寬的限制，圖不能照整個視窗畫
  for (const [width, tab] of [1180, 1920].flatMap((w) => Object.keys(SECTIONS).map((t) => [w, t] as const))) {
    await page.setViewportSize({ width, height: 820 });
    await frames(page);
    await tap(page, tab);
    for (const name of await page.getByRole('group', { name: '圖' }).locator('button').allInnerTexts()) {
      await page.getByRole('group', { name: '圖' }).getByRole('button', { name, exact: true }).tap();
      await quiet(page);
      assert.deepEqual(await outside(page), [], `橫放：${name}，${width} 寬`);
    }
  }
  await tap(page, '風險');
  // 寬度沒變、只變矮變高（分割畫面）也要換
  await page.setViewportSize({ width: 1000, height: 700 });
  await frames(page);
  await quiet(page);
  assert.equal(await page.locator('.ta-section').count(), 0);
  await page.setViewportSize({ width: 1000, height: 1300 });
  await until(() => page.locator('.ta-section').count(), (n) => n === 3, '換回直放');
  // 橫放的分割畫面：窄，但是高度也不夠
  for (const [width, shape] of [[1194, 'wide'], [795, 'tall'], [595, 'phone'], [375, 'phone'], [795, 'tall']] as const) {
    await page.setViewportSize({ width, height: 790 });
    await frames(page);
    await until(() => page.locator('.ta').getAttribute('data-shape'), (s) => s === shape, `${width} 寬的排法`);
    await quiet(page);
    assert.deepEqual(await outside(page), [], `${width}×790`);
  }
  assert.deepEqual(errors, []);
});

test('看得到的才先問伺服器：打開時不把整頁的圖都問一輪', async () => {
  const { page, fake } = await open(PHONE);
  await tap(page, '勝率');
  await quiet(page);
  assert.equal(fake.asked.filter((q) => q.kind === 'stopLoss').length, 0, '停損試算在下面，還沒捲到');
  await down(page);
  assert.equal(fake.asked.filter((q) => q.kind === 'stopLoss').length, 18);
});

test('手機：總損益捲上去後縮成一行，分頁與眼睛留著；換一頁從那一頁的開頭看起', async () => {
  const { page, fake } = phone;
  await scroll(page, 0);
  const small = page.locator('.ta-small');
  assert.equal(await small.isVisible(), false);
  await tap(page, '獲利');
  await down(page);
  assert.equal(await small.isVisible(), true);
  const year = fake.state.through!.slice(0, 4);
  assert.match(await small.innerText(), new RegExp(`^${signed(fake.analysis.report({ selection: 'all', from: `${year}-01-01`, to: `${year}-12-31` }).totals.pnl).replace(/[+]/g, '\\+')}\\s*全部$`));
  const top = (which: string) => page.locator(which).first().evaluate((e) => Math.round(e.getBoundingClientRect().top - document.querySelector('.ta')!.getBoundingClientRect().top));
  assert.deepEqual([await top('.ta-top'), await top('.ta-nav')], [0, 44]);
  // 眼睛在同一行的右上角，不蓋到期間
  const apart = async () => {
    const [period, corner] = [(await page.locator('.ta-top .ta-period').boundingBox())!, (await eye(page).boundingBox())!];
    assert.ok(period.x + period.width <= corner.x + 1 && corner.x + corner.width <= 390 && corner.width >= 44, JSON.stringify([period, corner]));
  };
  await apart();
  await tap(page, '風險');
  await quiet(page);
  const facts = await page.locator('.ta-facts').evaluate((e) => e.getBoundingClientRect().top - document.querySelector('.ta-nav')!.getBoundingClientRect().bottom);
  assert.ok(facts >= 0 && facts < 30, `五格就在分頁下面（${facts}）`);
  assert.equal(await small.isVisible(), true);
  await scroll(page, 0);
  await until(() => small.isVisible(), (v) => !v, '捲回最上面換回來');
  await apart();
});

test('在一張圖裡點，別張不重畫；拉停損的時候伺服器回了別的，拉桿不會斷掉', async () => {
  const { page, fake } = phone;
  await tap(page, '獲利');
  await down(page);
  const mark = () => page.locator('.ta-section').evaluateAll((list) => list.forEach((e) => { (e as HTMLElement & { old?: true }).old = true; }));
  const kept = () => page.locator('.ta-section').evaluateAll((list) => list.filter((e) => (e as HTMLElement & { old?: true }).old).map((e) => (e as HTMLElement).dataset.section));
  await mark();
  await page.locator('.ta-month').nth(3).tap();
  await quiet(page);
  assert.deepEqual(await kept(), ['cumulative', 'contributions', 'trades']);
  await tap(page, '勝率');
  await down(page);
  const slider = page.locator('.ta-slider');
  await slider.scrollIntoViewIfNeeded();
  await slider.evaluate((e) => { (e as HTMLElement & { old?: true }).old = true; });
  await mark();
  // 留著的那幾塊不能拿下來再放回去：手指拉到一半會斷掉
  await page.locator('.ta-body').evaluate((body) => {
    const taken: string[] = [];
    (window as unknown as { taken: string[] }).taken = taken;
    new MutationObserver((list) => { for (const m of list) for (const n of m.removedNodes) if (n instanceof HTMLElement && n.dataset.section) taken.push(n.dataset.section); }).observe(body, { childList: true });
  });
  // 只有「正在重算」變了：最上面那幾塊換掉，圖都不動
  fake.send({ ...fake.state, computing: true });
  await until(() => page.locator('div.ta-line').innerText(), (t) => t.includes('正在重算'), '寫出正在重算');
  assert.deepEqual(await kept(), ['scatter', 'trips', 'stop']);
  assert.equal(await slider.evaluate((e) => (e as HTMLElement & { old?: true }).old), true);
  assert.deepEqual(await page.evaluate(() => (window as unknown as { taken: string[] }).taken), []);
  fake.send();
  // 圓鈕的中心對得到那一條直線
  for (const n of [3, 12, 20]) {
    await slider.fill(String(n));
    assert.match(await page.locator('[data-view="stop"]').innerText(), new RegExp(`賠超過 ${n}% 就賣`));
    const line = (await page.locator('.ta-rule').boundingBox())!;
    const box = (await slider.boundingBox())!;
    assert.ok(Math.abs(box.x + 13 + (box.width - 26) * (n - 3) / 17 - line.x) < 2, `${n}%：拉桿 ${JSON.stringify(box)}、直線 ${line.x}`);
  }
});

test('手機：名稱點一下，說明從底下出現，點旁邊收起來、不會按到後面的；按鈕是拿來按的', async () => {
  const { page } = phone;
  await tap(page, '風險');
  await scroll(page, 0);
  await page.locator('.ta-facts dfn').first().tap();
  const card = page.locator('.ta-tip');
  await until(() => card.isVisible(), (v) => v, '說明出現');
  assert.match(await card.innerText(), /^最大回撤/);
  const box = (await card.boundingBox())!;
  assert.deepEqual([box.x, box.width, Math.round(box.y + box.height)], [0, 390, 844]);
  // 看到一半伺服器回了別的：說明還在；重算好換了新的一份，才收起來
  phone.fake.send({ ...phone.fake.state, computing: true });
  await until(() => page.locator('div.ta-line').innerText(), (t) => t.includes('正在重算'), '寫出正在重算');
  assert.equal(await card.isVisible(), true);
  phone.fake.send();
  await until(() => page.locator('div.ta-line').innerText(), (t) => !t.includes('正在重算'), '算好');
  assert.equal(await card.isVisible(), true);
  // 蓋著的時候點「勝率」那個位置：只收起說明，不換頁
  const tab = (await button(page, '勝率').boundingBox())!;
  await page.touchscreen.tap(tab.x + 20, tab.y + 20);
  await until(() => card.isVisible(), (v) => !v, '說明收起來');
  assert.equal(await button(page, '風險').getAttribute('aria-current'), 'page');
  await tap(page, '交易');
  await until(() => page.locator('.ta-metric dfn').first().innerText(), (t) => t === '勝率', '換成交易');
  assert.equal(await card.isVisible(), false, '換範圍不跳說明');
  await tap(page, '交易');
  await until(() => card.isVisible(), (v) => v, '已經選著的再點一下才說明');
  await page.touchscreen.tap(200, 300);
  await tap(page, '全部');
  await quiet(page);
});

test('手機：圖上點一下留著那一天的數字，點別的地方收起來', async () => {
  const { page } = phone;
  await tap(page, '獲利');
  await scroll(page, 0);
  await quiet(page);
  const chart = (await page.locator('.ta-chart').first().boundingBox())!;
  await page.touchscreen.tap(chart.x + 150, chart.y + 80);
  const point = page.locator('.ta-point');
  await until(() => point.isVisible(), (v) => v, '提示');
  assert.match(await point.innerText(), /\d{4}\/\d+\/\d+[\s\S]*大盤[\s\S]*我/);
  const box = (await point.boundingBox())!;
  assert.ok(box.y + box.height < chart.y + 80, '寫在手指上面，不會被擋住');
  await page.locator('.ta-total').tap();
  await until(() => point.isVisible(), (v) => !v, '收起來');
  assert.equal(await page.locator('.ta-cross').first().getAttribute('visibility'), 'hidden');
});

test('手機的交易明細：點一段開整頁，有價格圖與每一筆；回來還在原來的地方；排序用選的', async () => {
  const { page, fake } = phone;
  const year = fake.state.through!.slice(0, 4);
  const report = fake.analysis.report({ selection: 'all', from: `${year}-01-01`, to: `${year}-12-31` });
  await tap(page, '獲利');
  await down(page);
  await page.locator('.ta-order select').selectOption('pnl|false');
  const order = async () => (await page.locator('.ta-deal').first().innerText()).split('\n');
  const best = [...report.episodes.list].sort((a, b) => b.pnl - a.pnl)[0]!;
  const top = tradeRows(fake.report({ kind: 'report', selection: 'all', from: `${year}-01-01`, to: `${year}-12-31` } as never)).reduce((a, b) => ((b.pnl ?? -Infinity) > (a.pnl ?? -Infinity) ? b : a));
  await until(order, (t) => t.includes(signed(top.pnl!)), '照損益排');
  await page.locator('[data-section="trades"]').getByRole('button', { name: '獲利', exact: true }).tap();
  const first = page.locator('.ta-deal').first();
  await until(() => first.innerText(), (t) => t.includes(signed(best.pnl)), '賺最多的在最前面');
  await first.scrollIntoViewIfNeeded();
  const from = await at(page);
  await first.tap();
  await page.locator('.ta-top-name').waitFor();
  await quiet(page);
  assert.equal(await at(page), 0, '從最上面看起');
  assert.equal(await total(page), signed(best.pnl));
  const four = await page.locator('.ta-hero .ta-facts > div').evaluateAll((list) => list.map((e) => [e.querySelector('span')!.textContent, e.querySelector('b')!.textContent]));
  const cash = (n: number) => Math.round(n).toLocaleString('en-US');
  assert.deepEqual(four, [['報酬率', `${best.rate > 0 ? '+' : '-'}${Math.abs(best.rate * 100).toFixed(1)}%`], ['持有', best.calendarDays ? `${best.calendarDays} 天` : '當天'], ['最多投入', cash(best.invested)], ['手續費與稅', cash(best.costs)]]);
  await page.locator('.ta-chart').first().waitFor();
  const d = fake.episode(best.id)!;
  assert.ok(d.trades.some((t) => t.other !== 0), '這一段有「其他」的費用：一筆寫成一塊');
  const cards = await page.locator('.ta-two .ta-card').allInnerTexts();
  assert.equal(cards.length, d.trades.length);
  cards.forEach((text, i) => {
    const t = d.trades[i]!;
    const said = text.replace(/\s+/g, ' ');
    for (const [name, n] of [['股數', t.quantity], ['手續費', t.fee], ['稅推算', t.tax], ['其他', t.other]] as const) assert.ok(said.replaceAll(' ', '').includes(`${name}${n ? cash(n) : '—'}`), `第 ${i + 1} 筆的${name} ${n}：${said}`);
  });
  assert.deepEqual(await outside(page), []);
  await page.getByRole('button', { name: '回到交易明細' }).tap();
  await page.locator('.ta-deals').waitFor();
  assert.ok(from > 0 && Math.abs(await at(page) - from) < 3, `回到 ${from}，現在 ${await at(page)}`);
});

test('手機的手續費折扣：打得開、裝得下，存好、回得來', async () => {
  const { page, fake } = phone;
  await scroll(page, 0);
  await tap(page, '手續費折扣');
  await tap(page, '再加一段折扣');
  assert.deepEqual(await outside(page), []);
  await page.locator('#ta-discount').fill('6.5');
  const count = fake.commands.length;
  await tap(page, '存');
  await until(async () => fake.commands.length, (n) => n === count + 1, '送出');
  // 存好就回到原來的地方
  await page.locator('.ta-hero').waitFor();
  await tap(page, '手續費折扣');
  await tap(page, '← 回到交易分析');
  await page.locator('.ta-hero').waitFor();
});

test('AC-T-13 手機遮住金額：每一頁、每一張圖、打開的一段、縮小的那一行都找不到金額', async () => {
  const { page, replies } = phone;
  const read = async (): Promise<string> => {
    const out: string[] = [];
    await walk(page, async () => { out.push(await everything(page, 'main.full-page', false)); });
    await tap(page, '獲利');
    await down(page);
    await page.locator('.ta-deal').first().tap();
    await page.locator('.ta-top-name').waitFor();
    await quiet(page);
    out.push(await everything(page, 'main.full-page', false));
    await page.getByRole('button', { name: '回到交易明細' }).tap();
    return out.join('\n');
  };
  const openText = await read();
  await eye(page).tap();
  await until(() => total(page), (v) => v === MASK, '總損益遮住');
  assert.equal(await page.locator('.ta-small strong').innerText().catch(() => ''), MASK);
  const hidden = await read();
  const amounts = amountsIn(replies);
  assert.ok(amounts.filter((x) => where(openText, x) >= 0).length > 100, '平常找得到');
  for (const x of amounts) assert.ok(where(hidden, x) < 0, `遮著時找得到 ${x}：${near(hidden, x)}`);
  await eye(page).tap();
  await until(() => total(page), (v) => v !== MASK, '打開');
});

test('手機的每月損益：月份直排、年份橫排，一次四年，最近的在右邊；更早的按下面那一行', async () => {
  const { page, fake } = await open(PHONE, new FakeAnalysis(1500));
  await quiet(page);
  await page.locator('[data-section="monthly"]').evaluate((e) => e.scrollIntoView());
  await quiet(page);
  const grid = () => page.locator('.ta-months').evaluate((e) => { const all = [...e.children].map((x) => x.textContent!); const years = all.slice(1).findIndex((t) => !/^\d{4}$/.test(t)); return { years: all.slice(1, years + 1), rows: Array.from({ length: 13 }, (_, i) => all.slice((i + 1) * (years + 1), (i + 2) * (years + 1))) }; });
  const last = Number(fake.state.through!.slice(0, 4));
  const first = Number(fake.state.since!.slice(0, 4));
  assert.ok(last - first >= 5, `要超過四年（${first}～${last}）`);
  const now = await grid();
  assert.deepEqual(now.years, [last - 3, last - 2, last - 1, last].map(String));
  assert.deepEqual(now.rows.map((r) => r[0]), [...Array.from({ length: 12 }, (_, i) => `${i + 1}月`), '全年']);
  const months = new Map(fake.analysis.report({ selection: 'all' }).months.map((m) => [m.month, m.pnl]));
  const wan = (n: number) => `${/[1-9]/.test(Math.abs(n / 1e4).toFixed(1)) ? (n < 0 ? '-' : '+') : ''}${Math.abs(n / 1e4).toFixed(1)}`;
  assert.equal(now.rows[2]![4], wan(months.get(`${last}-03`)!), '最右邊是今年三月');
  await tap(page, '‹ 更早的年份');
  assert.deepEqual((await grid()).years, Array.from({ length: last - 3 - first }, (_, i) => String(first + i)));
  assert.equal(await button(page, '‹ 更早的年份').count(), 0);
  await tap(page, '比較近的年份 ›');
  assert.deepEqual((await grid()).years, now.years);
});

test('整體字級調到 130%：手機與 iPad 直放一樣裝得下，圖上的字不會被切掉', async () => {
  for (const screen of [PHONE, IPAD, { ...IPAD, viewport: { width: 744, height: 1133 } }]) {
    const { page } = await open(screen);
    await page.evaluate(() => { const now = JSON.parse(localStorage.getItem('istock.appearance') ?? '{"ver":2}') as object; localStorage.setItem('istock.appearance', JSON.stringify({ ...now, scale: 1.3 })); });
    await page.reload();
    await page.locator('.ta-hero').waitFor();
    assert.equal(await page.locator('.ta').evaluate((e) => getComputedStyle(e).fontSize), '17px');
    await walk(page, async (name) => { assert.deepEqual(await outside(page), [], `${name}，${screen.viewport.width} 寬`); });
    if (screen === IPAD) {
      // 視窗剛好縮到九百出頭
      await page.setViewportSize({ width: 910, height: 740 });
      await frames(page);
      await tap(page, '獲利');
      await page.getByRole('group', { name: '圖' }).getByRole('button', { name: '交易明細', exact: true }).tap();
      await quiet(page);
      assert.deepEqual(await outside(page), [], '交易明細，910×740');
    }
    if (screen !== PHONE) continue;
    await tap(page, '獲利');
    await down(page);
    await page.locator('.ta-deal').first().tap();
    await page.locator('.ta-top-name').waitFor();
    await quiet(page);
    assert.deepEqual(await outside(page), [], '打開的一段');
  }
});

/** 每一張表：第一欄的名字 → 欄名 → 內容。直橫對調的、收成一塊一塊的都照原來的意思讀；收成一塊時右上角的那一欄沒寫欄名。 */
const tables = (page: Page) => page.locator('.ta').evaluate((root) => {
  const say = (e: Node | undefined) => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const out: Record<string, Record<string, string>> = {};
  const put = (where: string, row: string, head: string, text: string) => { (out[`${where}｜${row}`] ??= {})[head] = text; };
  for (const e of root.querySelectorAll('.ta-table:not(.ta-trades), .ta-cards')) {
    const where = e.closest<HTMLElement>('[data-section]')?.dataset.section ?? '長期持有';
    if (e.classList.contains('ta-cards')) {
      for (const card of e.querySelectorAll('.ta-card')) {
        const [name, last] = [...card.querySelector('.ta-card-top')!.childNodes];
        for (const x of card.querySelectorAll('.ta-card-more > span')) { const head = say(x.querySelector('small')!); put(where, say(name), head, say(x).slice(head.length).trim()); }
        put(where, say(name), '右上角', say(last));
      }
      continue;
    }
    const heads = [...e.querySelectorAll('thead th')].map((x) => say(x));
    for (const tr of e.querySelectorAll('tbody tr')) {
      const cells = [...tr.children].map((x) => say(x));
      cells.slice(1).forEach((text, i) => { if (e.classList.contains('ta-turned')) put(where, heads[i + 1]!, cells[0]!, text); else put(where, cells[0]!, heads[i + 1]!, text); });
    }
  }
  return out;
});

test('手機把表直橫對調、收成一塊一塊：每一個數字還是對到原來的名稱，和 iPad 一樣', async () => {
  const read = async (screen: typeof PHONE) => {
    const { page } = await open(screen);
    const out: Record<string, Record<string, string>> = {};
    await walk(page, async () => { Object.assign(out, await tables(page)); });
    return { page, out };
  };
  const [small, large] = [await read(PHONE), await read(IPAD)];
  assert.ok(await small.page.locator('.ta-section').count() > 0);
  const bad: string[] = [];
  let count = 0;
  for (const [row, cells] of Object.entries(large.out)) {
    const mine = small.out[row];
    // 這一頁手機的寫法本來就不一樣（天數的簡寫）
    if (row.startsWith('after｜')) continue;
    if (!mine) { if (!row.startsWith('holds｜')) bad.push(`手機沒有「${row}」`); continue; }
    const last = Object.keys(cells).at(-1)!;
    for (const [head, text] of Object.entries(cells)) { count++; const got = mine[head] ?? (head === last ? mine.右上角 : undefined); if (got !== text) bad.push(`${row}：${head} 是 ${text}，手機寫 ${got}`); }
  }
  assert.deepEqual(bad, []);
  assert.ok(count > 60, `比了 ${count} 個`);
  // 持有天數分布的表只有手機有：段數、合計損益和圖上的一樣
  const { list } = phone.fake.report({ kind: 'report', selection: 'all', from: `${phone.fake.state.through!.slice(0, 4)}-01-01`, to: `${phone.fake.state.through!.slice(0, 4)}-12-31` } as never).report.episodes;
  const holds = Object.entries(small.out).filter(([row]) => row.startsWith('holds｜')).map(([, x]) => x);
  assert.equal(holds.reduce((n, x) => n + Number(x.段數!.replace(' 段', '')), 0), list.length);
});

test('手機：有一塊沒有拿到，按「再試一次」就好；一打開就點圖，提示寫在手指上面', async () => {
  const { page, fake } = await open(PHONE);
  await quiet(page);
  const chart = (await page.locator('.ta-chart').first().boundingBox())!;
  await page.touchscreen.tap(chart.x + 150, chart.y + 90);
  await page.locator('.ta-point').waitFor();
  const box = (await page.locator('.ta-point').boundingBox())!;
  assert.ok(box.y + box.height < chart.y + 90, `提示 ${box.y}～${box.y + box.height}，手指 ${chart.y + 90}`);
  await tap(page, '勝率');
  await quiet(page);
  fake.failNext = { ok: false, code: 'busy' };
  await page.locator('[data-section="stop"]').evaluate((e) => e.scrollIntoView());
  await button(page, '再試一次').waitFor();
  await tap(page, '再試一次');
  await until(() => button(page, '再試一次').count(), (n) => n === 0, '重問就好了');
  await page.locator('.ta-slider').waitFor();
});
