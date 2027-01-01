// 網頁 App 的端對端測試：交易分析（docs/tasks/trade-analysis.md）的 AC-T-13～T-16。第 5 段三頁自己的在 trade-analysis-habits.e2e.ts。
// 伺服器的那一段（第 3 段）還沒有：報表由 analysis-kit.ts 用計算套件的虛構交易算出來，接在 /ws 中間回答。
// 入口在第 5 段做完以前不列（hidden），測試直接開網址。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import { addToWatchlist, launchBrowser, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';
import { CORE, FakeAnalysis, nameOf, QUIET } from './analysis-kit.ts';
import { amountsIn, button, enter, eye, go, leave, MASK, openTab, ready, signed, total } from './analysis-page.ts';
import type { Tab } from './analysis-page.ts';
import { holdings, HOLDINGS_SERVER, position } from './holdings-kit.ts';
import { everything, near, stored, until, where } from './scan.ts';

let server: E2EServer;
let browser: Browser;
let main: Tab;
const OPEN: Tab[] = [];

const PAGE = 'main.full-page';
const VIEWS = {
  獲利: ['累計報酬率', '每月損益', '各檔貢獻', '交易明細'], 風險: ['回撤', '滾動波動率', '持股集中度'],
  勝率: ['報酬散佈圖', '加減碼', '停損試算'], 習慣: ['進出場效率', '持股時間軸', '持有天數分布', '賣出後走勢', '向下攤平'], 成本: ['損益拆解', '每月費用', '週轉率'],
} as const;
const open = async (fake?: FakeAnalysis): Promise<Tab> => { const tab = await openTab(browser, server, fake); OPEN.push(tab); return tab; };

before(async () => {
  server = await startServer({ instruments: 20, startAt: '10:00', main: HOLDINGS_SERVER });
  await server.admin('test.holdings', { state: holdings([position('A001', 7919, 501.37, 580)]) });
  browser = await launchBrowser();
  main = await open();
  await addToWatchlist(main.page, symbols(3));
});
after(async () => {
  for (const t of OPEN) await t.context.close();
  await browser?.close();
  await server?.dispose();
});

test('頂端還沒有入口，設定頁也還沒有它的顏色；直接開網址看得到，總損益和套件算的一樣', async () => {
  const { page, fake } = main;
  assert.equal(await page.locator('.dt-pages').count(), 0);
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.waitForSelector('.look-color[data-token="--up"]');
  assert.equal(await page.locator('.look-color[data-token^="--analysis-"]').count(), 0, '還在試用，先不列');
  await enter(page);
  await ready(page);
  const year = fake.state.through!.slice(0, 4);
  const t = fake.analysis.report({ selection: 'all', from: `${year}-01-01`, to: `${year}-12-31` }).totals;
  assert.equal(await total(page), signed(t.pnl));
  const parts = await page.locator('.ta-parts').innerText();
  for (const n of [t.realized, t.unrealized, t.dividends]) assert.ok(parts.includes(signed(n)), `${signed(n)}：${parts}`);
});

test('每一張圖都打得開；長期持有整頁換掉；換期間、換範圍，數字跟著換', async () => {
  const { page, fake } = main;
  for (const [tab, views] of Object.entries(VIEWS)) for (const view of views) {
    await go(page, tab, view);
    assert.equal(await page.locator('.ta-view').count(), 1);
    assert.ok(await page.locator('.ta-view :is(svg.ta-chart, .ta-months, .ta-bars, .ta-trades)').count() > 0, view);
  }
  await go(page, '獲利', '累計報酬率');
  await page.locator('.ta-period').selectOption('all');
  await ready(page);
  await until(() => total(page), (v) => v === signed(fake.analysis.report({ selection: 'all' }).totals.pnl), '全部期間的總損益');
  await button(page, '交易').click();
  await until(() => total(page), (v) => v === signed(fake.analysis.report({ selection: 'trade' }).totals.pnl), '只算交易');
  assert.deepEqual(await page.locator('.ta-metric dfn').allInnerTexts(), ['勝率', '盈虧比', '獲利因子']);
  await button(page, '長期持有').click();
  await until(() => total(page), (v) => v === signed(fake.analysis.report({ selection: 'long' }).totals.pnl), '只算長期持有');
  await ready(page);
  assert.deepEqual(await page.locator('.ta-metric dfn').allInnerTexts(), ['XIRR', '同期投入大盤', '未實現損益']);
  assert.equal(await page.locator('.ta-tab').count(), 0);
  assert.match(await page.locator('.ta-long tbody').innerText(), new RegExp(nameOf(CORE)));
  await button(page, '全部').click();
  await page.locator('.ta-period').selectOption({ index: 0 });
  await ready(page);
});

test('長期持有的五格與表、每月組成、各檔貢獻、集中度：每一格都是套件算的那個數字', async () => {
  const { page, fake } = main;
  const { report: ask } = fake.analysis;
  const pct = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${Math.abs(n * 100).toFixed(1)}%`;
  const money = (n: number) => Math.round(n).toLocaleString('en-US');
  const year = fake.state.through!.slice(0, 4);
  await button(page, '長期持有').click();
  await ready(page);
  const long = ask({ selection: 'long' });
  const [row] = long.longTerm;
  assert.deepEqual(await page.locator('.ta-facts b').allInnerTexts(), [money(row!.cost), money(row!.value), money(row!.dividends), pct(row!.rate.value!), pct(row!.yieldOnCost.value!).slice(1)]);
  assert.deepEqual(await page.locator('.ta-metric b').evaluateAll((l) => l.map((e) => e.textContent).filter((t, i, a) => a.indexOf(t) === i)), [pct(long.returns.xirr.value!), pct(long.returns.marketXirr.value!), signed(row!.value - row!.cost)]);
  assert.deepEqual((await page.locator('.ta-long tbody td').allInnerTexts()).slice(1, 7), [money(row!.quantity), money(row!.value), signed(row!.value - row!.cost), money(row!.dividends), pct(row!.rate.value!), row!.averageCost.value!.toFixed(2)]);

  await go(page, '獲利', '每月損益');
  const month = ask({ selection: 'all', from: `${year}-10-01`, to: `${year}-10-31` });
  await page.locator(`[data-key="month-${year}-10"]`).click();
  await until(() => page.locator('.ta-view h2').first().innerText(), (t) => t.includes('10 月') && t.includes(signed(month.totals.pnl)), '十月');
  await ready(page);
  assert.deepEqual(await page.locator('.ta-view .ta-table tbody td:last-child').allInnerTexts(), [signed(month.totals.realized), signed(month.totals.unrealized), signed(month.totals.dividends), pct(month.returns.total.value!), pct(month.returns.market.value!)]);
  // 和券商 App 對帳用的那一行：券商給的每一筆，賣出那天在這個月的加起來；有扣掉股利的月份，和「已實現」不一樣
  const sold = (m: string) => fake.input.realized.filter((r) => r.closeDay.startsWith(m)).reduce((n, r) => n + r.pnl, 0);
  const broker = page.locator('.ta-view .ta-unit').filter({ hasText: '券商的已實現' });
  assert.equal(await broker.innerText(), `券商的已實現 ${signed(sold(`${year}-10`))}，和券商 App 對帳用`);
  const other = ask({ selection: 'all' }).months.map((m) => m.month).find((m) => { const t = ask({ selection: 'all', from: `${m}-01`, to: `${m}-31` }).totals; return Math.abs(t.realized - t.brokerRealized) >= 1; })!;
  await page.locator(`[data-key="month-${other}"]`).click();
  await until(() => broker.innerText(), (t) => t.includes(signed(sold(other))), `${other} 券商的已實現`);
  await page.locator(`[data-key="month-${year}-10"]`).click();
  // 只看交易或長期持有時不是整個帳戶，對不起來：不寫
  await button(page, '交易').click();
  await ready(page);
  assert.equal(await page.locator('.ta-view').getByText('未實現變動').count(), 1);
  assert.equal(await broker.count(), 0);
  await button(page, '全部').click();
  await ready(page);
  const months = ask({ selection: 'all' }).months.filter((m) => m.month.startsWith(year));
  assert.deepEqual((await page.locator(`[data-key^="month-${year}"]`).allInnerTexts()).map(Number), months.map((m) => Math.round(m.pnl / 1000) / 10));

  const all = ask({ selection: 'all', from: `${year}-01-01`, to: `${year}-12-31` });
  await go(page, '獲利', '各檔貢獻');
  assert.deepEqual(await page.locator('.ta-bar-row > :last-child').allInnerTexts(), all.contributions.map((c) => signed(c.pnl)));
  await go(page, '風險', '回撤');
  assert.equal(await page.locator('.ta-facts b').first().innerText(), pct(-all.drawdown.max.value!));
  await go(page, '風險', '滾動波動率');
  const rolling = ask({ selection: 'all' }).returns.rolling;
  assert.equal(await page.locator('.ta-view tbody tr').last().locator('td').nth(2).innerText(), `${(rolling.at(-1)! * 100).toFixed(1)}%`);
  // 今年第一天就有線：接得上前一年
  assert.match(await page.locator('.ta-chart path.ta-line').last().evaluate((e) => e.getAttribute('d')!), /^M56\.0 /);
  await go(page, '風險', '持股集中度');
  assert.deepEqual(await page.locator('.ta-bar-row > :last-child').allInnerTexts(), all.concentration.holdings.map((x) => `${(x.weight * 100).toFixed(0)}%`));

  await go(page, '獲利', '交易明細');
  const e = all.episodes.list.find((x) => !x.dayTrade && x.costs !== x.invested)!;
  await page.locator('.ta-sub').getByRole('button', { name: e.pnl > 0 ? '獲利' : '虧損', exact: true }).click();
  while (await page.getByRole('button', { name: /^再看/ }).count()) await page.getByRole('button', { name: /^再看/ }).click();
  const texts = await page.locator('.ta-trade').evaluateAll((list) => list.map((r) => [...r.querySelectorAll('td')].slice(4).map((d) => d.textContent)));
  assert.ok(texts.some((t) => t[0] === money(e.invested) && t[1] === money(e.costs) && t[2] === signed(e.pnl) && t[3] === pct(e.rate)), `${e.id} 那一列`);
  await page.locator('.ta-sub').getByRole('button', { name: '全部', exact: true }).click();
});

test('交易明細：點一列打開，看得到每一筆；點欄名換排序', async () => {
  const { page } = main;
  await go(page, '獲利', '交易明細');
  await button(page, '損益').click();
  const values = () => page.locator('.ta-trade td:nth-child(7)').evaluateAll((list) => list.map((e) => Number(e.textContent!.replaceAll(',', ''))));
  const down = await values();
  assert.deepEqual(down, [...down].sort((a, b) => b - a));
  assert.equal(await page.locator('.ta-trades th[aria-sort="descending"]').innerText(), '損益 ↓');
  await page.locator('.ta-trade').first().click();
  await page.locator('.ta-detail .ta-two').waitFor();
  assert.match(await page.locator('.ta-detail').innerText(), /買進[\s\S]*手續費|手續費[\s\S]*買進/);
  await page.locator('.ta-trade').first().click();
  assert.equal(await page.locator('.ta-detail').count(), 0);
});

test('AC-T-14 每一格指標、每一張圖的名稱都有說明：滑鼠停上去、鍵盤移到都出現；剛按過的分頁不擋圖', async () => {
  const { page } = main;
  const card = page.locator('.ta-tip');
  const seen = new Set<string>();
  const check = async () => {
    // 指標的名稱全部是有說明的那一種
    assert.equal(await page.locator('.ta-metric > :first-child:not(dfn[data-term]), .ta-facts > div > :first-child:not(dfn[data-term]), .ta-sub .ta-choices:first-child button:not([data-term])').count(), 0);
    for (const e of await page.locator('.ta-body [data-term]').all()) {
      const name = (await e.getAttribute('data-term'))!;
      if (seen.has(name) || !(await e.isVisible())) continue;
      seen.add(name);
      await page.locator('.brand').hover();
      await e.hover();
      await until(() => card.innerText(), (t) => t.startsWith(name) && t.length > name.length + 8, `「${name}」的說明`, 3000);
      const [box, view] = [(await card.boundingBox())!, page.viewportSize()!];
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= view.width && box.y + box.height <= view.height, `「${name}」的說明在畫面裡`);
    }
  };
  for (const [tab, views] of Object.entries(VIEWS)) for (const view of views) { await go(page, tab, view); await check(); }
  await button(page, '交易').click();
  await ready(page);
  await check();
  await button(page, '手續費折扣').click();
  await check();
  await button(page, '← 回到交易分析').click();
  await button(page, '長期持有').click();
  await ready(page);
  await check();
  for (const name of ['獲利因子', '勝率', '盈虧比', '夏普值', '最大回撤', 'Beta', 'XIRR', '估算', '各檔貢獻', '長期持有', '期望值', 'MFE 中位數', '週轉率', '停損試算', '中途加減碼', '折讓', '後來更高的', '手續費折扣']) assert.ok(seen.has(name), name);
  // 按了分頁，滑鼠還停在上面：說明不出來；移開再回來才有
  await go(page, '風險');
  await button(page, '滾動波動率').click();
  await page.waitForTimeout(900);
  assert.equal(await card.isVisible(), false);
  await page.locator('.brand').hover();
  await button(page, '滾動波動率').hover();
  await card.waitFor({ state: 'visible' });
  // 鍵盤：Tab 到名稱上出現，Esc 收起來
  await page.locator('.brand').hover();
  await until(() => card.isVisible(), (v) => !v, '移開收起來');
  await button(page, '手續費折扣').focus();
  await page.keyboard.press('Tab');
  await card.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.activeElement!.getAttribute('aria-describedby')), 'ta-tip');
  await page.keyboard.press('Escape');
  assert.equal(await card.isVisible(), false);
});

test('AC-T-14 圖上滑過去寫那一天的數字；沒算進去的、股利沒更新到的、算錯的各有自己的樣子', async () => {
  const { page, fake } = main;
  await go(page, '獲利', '累計報酬率');
  const box = (await page.locator('.ta-chart').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  const tip = await page.locator('.ta-point').innerText();
  assert.match(tip, /^\d{4}\/\d+\/\d+/);
  assert.match(tip, /大盤[\s\S]*%[\s\S]*我[\s\S]*%/);
  await page.locator('.brand').hover();
  assert.equal(await page.locator('.ta-point').isVisible(), false);
  const through = fake.state.through!;
  const early = fake.input.days.at(-9)! as typeof through;
  fake.send({ ...fake.state, dividendsThrough: early, problem: 'failed', computing: true });
  await until(() => page.locator('div.ta-line').innerText(), (t) => t.includes('股利只更新到') && t.includes('正在重算'), '上面那一行');
  assert.match(await page.locator('.ta-notices').innerText(), /上一次沒有重算成功/);
  fake.send();
  await until(() => page.locator('div.ta-line').innerText(), (t) => t.includes('股利更新到') && !t.includes('正在重算'), '恢復');
});

test('AC-T-13 遮住金額：每一張圖的字、座標軸、提示、說明、無障礙標籤都找不到金額、股數、成交價與均價', async () => {
  const { page, fake, replies } = main;
  const read = async (): Promise<string> => {
    const out: string[] = [];
    // 圖的提示與說明卡要滑過去才有
    const hoverAll = async () => {
      for (const chart of await page.locator('.ta-chart').all()) {
        const box = await chart.boundingBox();
        if (box) for (const part of [0.3, 0.8]) for (const y of [60, box.height / 2]) { await page.mouse.move(box.x + box.width * part, box.y + y); out.push(await page.locator('.ta-point').innerText()); }
        // 圓要對準才有提示
        const dot = chart.locator('.ta-dots circle').first();
        if (await dot.count()) { await dot.hover({ force: true }); out.push(await page.locator('.ta-point').innerText()); }
      }
      // 鍵盤移到名稱上就出現，不用等
      await page.keyboard.press('Shift');
      out.push(...await page.locator('.ta-hero dfn, .ta-facts dfn').evaluateAll((list) => list.map((e) => { (e as HTMLElement).focus(); return document.querySelector('.ta-tip')!.textContent!; })));
      out.push(await everything(page, PAGE));
    };
    for (const [tab, views] of Object.entries(VIEWS)) for (const view of views) {
      await go(page, tab, view);
      if (view === '交易明細') { await page.locator('.ta-trade').first().click(); await page.locator('.ta-detail .ta-two').waitFor(); await ready(page); }
      await hoverAll();
      if (view === '交易明細') await page.locator('.ta-trade').first().click();
    }
    for (const scope of ['交易', '長期持有']) { await button(page, scope).click(); await ready(page); await hoverAll(); }
    // 長期持有的價格圖：遮著時左邊沒有刻度，右邊兩個名稱後面是圓點
    if (await total(page) === MASK) assert.deepEqual(await page.locator('.ta-chart text').evaluateAll((list) => list.map((e) => e.textContent!).filter((t) => !/^(\d+月|\d{4})$/.test(t))), [`收盤 ${MASK}`, `均價 ${MASK}`]);
    await button(page, '全部').click();
    return out.join('\n');
  };
  const openText = await read();
  // 剛滑過價格圖、提示還開著時遮上：馬上就找不到，不能只是藏起來
  await button(page, '長期持有').click();
  await ready(page);
  await page.locator('.ta-chart').hover();
  assert.match(await page.locator('.ta-point').innerText(), /均價[\s\S]*\d+\.\d\d/);
  await eye(page).evaluate((b) => { (b as HTMLElement).click(); });
  assert.equal(await page.locator('.ta-point').textContent(), '');
  const atOnce = await everything(page, PAGE);
  for (const x of amountsIn(replies)) assert.ok(where(atOnce, x) < 0, `剛遮上找得到 ${x}：${near(atOnce, x)}`);
  await until(() => total(page), (v) => v === MASK, '總損益遮住');
  const hiddenText = await read();
  for (const text of [openText, hiddenText]) assert.match(text, /每承擔一份上下跳動的風險/, '說明卡掃得到');
  const amounts = amountsIn(replies);
  const shown = amounts.filter((x) => where(openText, x) >= 0);
  assert.ok(shown.length > 100, `平常找得到的（${shown.length} 個）`);
  assert.ok(shown.includes(Math.abs(Math.round(fake.analysis.report({ selection: 'all', from: `${fake.state.through!.slice(0, 4)}-01-01` }).totals.pnl)).toLocaleString('en-US')));
  assert.ok(shown.filter((x) => /^\d+\.\d\d$/.test(x)).length > 5, '平常找得到每股的價格');
  for (const x of amounts) assert.ok(where(hiddenText, x) < 0, `遮著時找得到 ${x}：${near(hiddenText, x)}`);
  assert.match(openText, /萬元/);
  assert.doesNotMatch(hiddenText, /萬元/);
  assert.match(hiddenText, /[+-]\d+\.\d%/, '報酬率照樣看得到');
  assert.equal(await page.locator('.ta-masked.up, .ta-masked.down').count(), 0, '圓點不上色');
});

test('AC-T-13 遮著時不能改實收的股利；正在填的時候遮上，填到一半的金額也不見', async () => {
  const { page } = main;
  await go(page, '獲利', '交易明細');
  await button(page, '持有中').click();
  assert.equal(await page.locator('.ta-edit button').count(), 0);
  await eye(page).click();
  const row = page.locator('.ta-trade');
  for (let i = 0; i < await row.count(); i++) {
    await row.nth(i).click();
    await page.locator('.ta-detail .ta-two').waitFor();
    if (await page.locator('.ta-detail .ta-edit button').count()) break;
    await row.nth(i).click();
  }
  await page.locator('.ta-detail').getByRole('button', { name: '改成實收金額' }).first().click();
  await page.locator('.ta-input').fill('87654');
  await eye(page).click();
  assert.equal(await page.locator('.ta-input').count(), 0);
  assert.ok(where(await everything(page, PAGE), '87654') < 0);
  await eye(page).click();
});

test('把估算的股利改成實收：看不懂的不送；存好之後寫「實收」，可以回到估算', async () => {
  const { page, fake } = main;
  const input = page.locator('.ta-input');
  await input.fill('一百');
  await input.press('Enter');
  await page.locator('.ta-saving.ta-warn').waitFor();
  assert.equal(fake.commands.length, 0);
  await input.fill('1,234');
  await input.press('Enter');
  const got = page.locator('.ta-detail .ta-edit').filter({ has: page.locator('[data-term="實收"]') });
  await until(() => got.count(), (n) => n === 1, '改成實收');
  assert.match(await got.innerText(), /1,234/);
  assert.deepEqual([fake.commands.length, fake.received.map((r) => r.amount)], [1, [1234]]);
  await got.getByRole('button', { name: '回到估算' }).click();
  await until(() => got.count(), (n) => n === 0, '回到估算');
  assert.deepEqual([fake.commands.length, fake.received.length], [2, 0]);
  // 按「改」游標就在輸入框裡；存檔的時候取消、別的「存」都按不動，存好之前不會變成兩筆
  let finish: (() => void) | undefined;
  fake.hold = new Promise<void>((done) => { finish = done; });
  await page.locator('.ta-detail').getByRole('button', { name: '改成實收金額' }).first().click();
  await page.keyboard.type('99999');
  assert.equal(await input.inputValue(), '99999');
  await page.getByRole('button', { name: '存', exact: true }).click();
  await page.locator('.ta-saving').filter({ hasText: '存檔中' }).waitFor();
  assert.deepEqual(await page.locator('.ta-detail .ta-edit button').evaluateAll((l) => l.map((b) => (b as HTMLButtonElement).disabled)).then((l) => l.every(Boolean)), true);
  await input.press('Escape');
  await input.press('Enter');
  assert.equal(await input.count(), 1);
  assert.equal(fake.commands.length, 3);
  fake.hold = undefined;
  finish!();
  await until(() => got.count(), (n) => n === 1, '存好了');
  assert.equal(fake.commands.length, 3);
  assert.equal(await page.locator('.ta-saving').count(), 0);
  // 伺服器不收：寫原因，填的還在，按鈕又按得動
  fake.refuseNext = 'internal';
  await got.getByRole('button', { name: '改', exact: true }).click();
  await page.keyboard.type('88888');
  await input.press('Enter');
  await until(() => page.locator('.ta-saving.ta-warn').innerText().catch(() => ''), (t) => t.includes('沒有存'), '沒有存成功');
  assert.equal(await input.inputValue(), '88888');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await page.locator('.ta-saving').count(), 0);
});

test('標成長期持有：建議的排前面；存好之後那一檔移過去，可以改回來', async () => {
  const { page, fake } = main;
  await button(page, '長期持有').click();
  await ready(page);
  const first = page.locator('.ta-marks li').first();
  assert.match(await first.innerText(), new RegExp(`${nameOf(QUIET)}[\\s\\S]*建議標`));
  await first.getByRole('button').click();
  const rows = page.locator('.ta-long tbody tr');
  await until(() => rows.count(), (n) => n === 2, '兩檔長期持有');
  assert.equal(fake.marks.get(QUIET), 'long');
  await rows.filter({ hasText: nameOf(QUIET) }).getByRole('button', { name: '改算交易' }).click();
  await until(() => rows.count(), (n) => n === 1, '改回來');
  await button(page, '全部').click();
});

test('標成長期持有、後來賣光的：看得到、改得回來', async () => {
  const { page, fake } = main;
  const rest = fake.input.openLots;
  fake.input = { ...fake.input, openLots: rest.filter((l) => l.instrument !== QUIET) };
  fake.marks.set(QUIET, 'long');
  fake.recompute();
  await button(page, '長期持有').click();
  const row = page.locator('.ta-marks').filter({ hasText: '也標成長期持有' }).locator('li');
  await until(() => row.count(), (n) => n === 1, '列在下面');
  assert.match(await row.innerText(), new RegExp(nameOf(QUIET)));
  await row.getByRole('button', { name: '改算交易' }).click();
  await until(() => row.count(), (n) => n === 0, '改回來');
  assert.equal(fake.marks.get(QUIET), 'trade');
  fake.input = { ...fake.input, openLots: rest };
  fake.recompute();
  await button(page, '全部').click();
});

test('每月損益：最大的那個月一千多萬，窗子拉窄也放得下，不會切掉幾個字', async () => {
  const { page, fake } = main;
  await go(page, '獲利', '每月損益');
  const real = fake.report.bind(fake);
  fake.report = (ask) => { const r = real(ask); const first = r.report.months[3]; if (first) first.pnl = 12_345_678; for (const m of r.report.months.filter((x) => x !== first)) m.pnl = Math.round(m.pnl / 100); return r; };
  fake.recompute();
  const cells = () => page.locator('button.ta-month').evaluateAll((l) => l.map((e) => ({ text: e.textContent!, fits: e.scrollWidth <= e.clientWidth })));
  for (const width of [700, 1024, 1400]) {
    await page.setViewportSize({ width, height: 850 });
    const list = await until(cells, (v) => v.some((c) => c.text === '+1234.6'), '換成萬元');
    assert.deepEqual(list.filter((c) => !c.fits), [], `寬 ${width}`);
  }
  fake.report = real;
  fake.recompute();
  await until(cells, (v) => !v.some((c) => c.text === '+1234.6'), '換回來');
});

test('存不進去時人已經換到別處：上面寫出來；正在存別的時，填錯的那一格按 Enter 不會把它蓋掉', async () => {
  const { page, fake } = main;
  await button(page, '長期持有').click();
  await ready(page);
  let finish: (() => void) | undefined;
  fake.hold = new Promise<void>((done) => { finish = done; });
  fake.refuseNext = 'internal';
  await page.locator('.ta-marks li').first().getByRole('button').click();
  await button(page, '全部').click();
  await go(page, '獲利', '交易明細');
  await page.locator('.ta-trade').first().click();
  fake.hold = undefined;
  finish!();
  await until(() => page.locator('.ta-body').innerText(), (t) => t.includes('剛才改的沒有存成功'), '寫在上面');
  await button(page, '交易').click();
  await ready(page);
  assert.doesNotMatch(await page.locator('.ta-body').innerText(), /沒有存成功/);
  await button(page, '全部').click();
  await go(page, '獲利', '交易明細');
  await page.locator('.ta-sub').getByRole('button', { name: '持有中', exact: true }).click();
  const row = page.locator('.ta-trade');
  for (let i = 0; i < await row.count(); i++) {
    await row.nth(i).click();
    await page.locator('.ta-detail .ta-two').waitFor();
    if (await page.locator('.ta-detail').getByRole('button', { name: '改成實收金額' }).count() > 1) break;
    await row.nth(i).click();
  }
  const input = page.locator('.ta-input');
  await page.locator('.ta-detail').getByRole('button', { name: '改成實收金額' }).nth(1).click();
  await input.fill('500');
  await input.press('Enter');
  await page.locator('.ta-detail').getByRole('button', { name: '回到估算' }).first().waitFor();
  await page.locator('.ta-detail').getByRole('button', { name: '改成實收金額' }).first().click();
  await input.fill('abc');
  fake.hold = new Promise<void>((done) => { finish = done; });
  const count = fake.commands.length;
  await page.locator('.ta-detail').getByRole('button', { name: '回到估算' }).first().click();
  await input.press('Enter');
  assert.match(await page.locator('.ta-detail .ta-saving').innerText(), /存檔中/);
  assert.equal(fake.commands.length, count + 1);
  fake.hold = undefined;
  finish!();
  await until(() => page.locator('.ta-saving').count(), (n) => n === 0, '存好了');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.locator('.ta-sub').getByRole('button', { name: '全部', exact: true }).click();
});

test('AC-T-15 換深淺色、漲跌對調不用重新整理：線、格子與字馬上換，格子上的字看得清楚', async () => {
  const { page } = main;
  await go(page, '獲利', '每月損益');
  await page.evaluate(() => { (window as unknown as { __same: Element }).__same = document.querySelector('.ta')!; });
  const look = () => page.evaluate(() => {
    // 按鈕的顏色是漸變的：直接看換完的樣子
    for (const x of document.getAnimations()) x.finish();
    const luma = (c: string) => { const ctx = new OffscreenCanvas(1, 1).getContext('2d')!; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    const cells = [...document.querySelectorAll('button.ta-month')].map((e) => { const s = getComputedStyle(e); const [a, b] = [luma(s.color), luma(s.backgroundColor)]; return { back: s.backgroundColor, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }; });
    return { cells: cells.map((c) => c.back), worst: Math.min(...cells.map((c) => c.ratio)), total: getComputedStyle(document.querySelector('.ta-total strong span')!).color, same: (window as unknown as { __same: Element }).__same === document.querySelector('.ta') };
  });
  const dark = await look();
  assert.ok(dark.cells.length >= 24 && dark.worst >= 4.4, `深色：${dark.worst}`);
  await page.emulateMedia({ colorScheme: 'light' });
  const light = await until(look, (v) => v.total !== dark.total && v.worst >= 4.4, '換成淺色');
  assert.ok(light.same);
  assert.notDeepEqual(light.cells, dark.cells);
  await go(page, '獲利', '累計報酬率');
  const stroke = () => page.locator('.ta-chart path.ta-line').last().evaluate((e) => getComputedStyle(e).stroke);
  const own = await stroke();
  await page.emulateMedia({ colorScheme: 'dark' });
  await until(stroke, (v) => v !== own, '線的顏色換了');
  // 對調與自訂的顏色：外殼把變數寫在 <html> 上（src/theme.ts），格子上的字要跟著重挑
  await go(page, '獲利', '每月損益');
  const set = (values: Record<string, string>) => page.evaluate((v) => { for (const [k, x] of Object.entries(v)) document.documentElement.style.setProperty(k, x); }, values);
  const [up, down] = await page.evaluate(() => ['--up', '--down'].map((k) => getComputedStyle(document.documentElement).getPropertyValue(k).trim()));
  await set({ '--up': down!, '--down': up! });
  const swapped = await until(look, (v) => v.total !== dark.total && v.worst >= 4.4, '漲跌對調');
  assert.notDeepEqual(swapped.cells, dark.cells);
  await set({ '--up': '#8a1c1c', '--down': '#0f4d2e' });
  await until(look, (v) => v.total === 'rgb(138, 28, 28)' && v.worst >= 4.4, '自訂的深色：最濃的格子本來是黑字，改用白字');
  await set({ '--up': up!, '--down': down! });
  await until(look, (v) => v.total === dark.total, '換回來');
});

test('AC-T-16 換分頁 100 毫秒內畫好；看盤那一頁藏著也照樣更新，切回來是現在的價格', async () => {
  const { page } = main;
  await go(page, '獲利', '累計報酬率');
  // 資料都在手上之後，從按下去到排好版：量的是重畫，不是問伺服器
  const time = (name: string) => page.evaluate((text) => {
    const b = [...document.querySelectorAll<HTMLElement>('.ta-body button')].find((x) => x.textContent === text)!;
    const t = performance.now();
    b.click();
    void document.querySelector<HTMLElement>('.ta')!.offsetHeight;
    return performance.now() - t;
  }, name);
  const took: Record<string, number> = {};
  for (let round = 0; round < 5; round++) for (const name of ['風險', '滾動波動率', '持股集中度', '勝率', '加減碼', '停損試算', '報酬散佈圖', '習慣', '持股時間軸', '持有天數分布', '賣出後走勢', '向下攤平', '進出場效率', '成本', '每月費用', '週轉率', '損益拆解', '獲利', '每月損益', '各檔貢獻', '交易明細', '累計報酬率']) took[name] = Math.min(took[name] ?? Infinity, await time(name));
  for (const [name, ms] of Object.entries(took)) assert.ok(ms < 100, `${name} ${ms.toFixed(1)} 毫秒`);
  const price = () => page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').evaluate((e) => e.textContent);
  const before = await price();
  await until(price, (v) => v !== before, '藏著的報價還在跳', 20_000);
  assert.equal(await page.locator('[data-panel="watchlist"]').isVisible(), false);
  await leave(page);
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.ta').count(), 0);
});

test('AC-T-13 看過之後，裝置上與主控台都找不到任何一筆帳務', async () => {
  const { page, printed, replies, errors } = main;
  const text = await stored(page);
  assert.ok(text.includes('A001'), '掃描讀得到存著的東西');
  const names = [CORE, QUIET, 'TWSE:000001'].flatMap((id) => [nameOf(id), id]);
  for (const x of names) { assert.ok(!text.includes(x), `儲存裡找得到 ${x}`); assert.ok(!printed.join('\n').includes(x), `主控台裡找得到 ${x}`); }
  // 五位數以上的才比：行情的價格與量有很多小的數字
  for (const x of amountsIn(replies).filter((v) => v.replaceAll(',', '').length >= 6)) assert.ok(where(text, x) < 0, `儲存裡找得到 ${x}：${near(text, x)}`);
  assert.deepEqual(errors, []);
});

test('沒有大盤的資料：不寫、不畫大盤那一條，說明也不叫人和它比', async () => {
  const fake = new FakeAnalysis();
  const { page, errors } = await open(fake);
  await enter(page);
  await go(page, '獲利', '累計報酬率');
  assert.match(await page.locator('.ta-how').innerText(), /贏過大盤/);
  fake.input = { ...fake.input, index: [] };
  fake.recompute();
  await until(() => page.locator('.ta-how').innerText(), (t) => t.includes('這段期間還沒有大盤的資料') && !t.includes('贏過大盤'), '說明換了');
  for (const [tab, view] of [['獲利', '累計報酬率'], ['風險', '回撤'], ['風險', '滾動波動率']] as const) {
    await go(page, tab, view);
    assert.doesNotMatch(`${await page.locator('.ta-chart').textContent()}`, /大盤/, view);
    if (tab === '風險') assert.doesNotMatch(await page.locator('.ta-how').innerText(), /大盤/, view);
  }
  await go(page, '習慣', '賣出後走勢');
  assert.match(await page.locator('.ta-how').innerText(), /粗線是平均（還沒有大盤的資料，先不比）/);
  assert.deepEqual(errors, []);
});

test('伺服器有新的還沒算：打開就叫它算，那時寫正在算；開著的時候有新的也一樣，舊的照看，算好自己換', async () => {
  const fake = new FakeAnalysis(120);
  const good = fake.state;
  const text = () => page.locator('.ta').innerText();
  let asked = 0;
  // 從來沒算過
  fake.state = { ...good, revision: null, through: null, since: null, outdated: true };
  fake.whenAsked = () => { asked++; const { outdated: _, ...rest } = fake.state; fake.send({ ...rest, computing: true }); };
  const { page, errors } = await open(fake);
  await enter(page);
  await until(async () => `${asked}${(await text()).slice(0, 3)}`, (t) => t === '1正在算', '叫它算');
  fake.state = good;
  fake.send();
  await ready(page);
  const before = await total(page);
  // 開著的時候收集到新的
  let compute = () => {};
  fake.whenAsked = () => { asked++; const { outdated: _, ...rest } = fake.state; fake.send({ ...rest, computing: true }); compute = () => { fake.recompute(); }; };
  fake.state = { ...good, outdated: true };
  fake.send();
  await until(async () => `${asked}${/正在重算…/.test(await text())}`, (t) => t === '2true', '叫它算新的');
  assert.equal(await total(page), before, '舊的照看');
  compute();
  await until(text, (t) => !t.includes('正在重算'), '換成新的');
  await ready(page);
  assert.deepEqual([asked, errors], [2, []]);
});

test('還沒算好、算不出來、沒有交易、沒查成，各寫一句；好了自己出現', async () => {
  const fake = new FakeAnalysis(120);
  const good = fake.state;
  fake.state = { ...good, revision: null, through: null, since: null, computing: true };
  const { page, errors, printed } = await open(fake);
  await enter(page);
  const text = () => page.locator('.ta').innerText();
  await until(text, (t) => t.startsWith('正在算'), '正在算');
  fake.send({ ...fake.state, problem: 'failed' });
  assert.match(await text(), /^正在算/, '上次沒算成，正在再算');
  fake.send({ ...fake.state, computing: false, problem: 'failed' });
  await until(text, (t) => t.includes('伺服器算的時候出錯了'), '沒算成');
  fake.send({ ...fake.state, computing: false, problem: 'database' });
  await until(text, (t) => t.includes('打不開帳務資料庫'), '算不出來');
  fake.send({ ...good, since: null, through: null });
  await until(text, (t) => t.startsWith('還沒有交易'), '沒有交易');
  fake.state = good;
  fake.failNext = { ok: false, code: 'busy' };
  fake.send();
  await until(text, (t) => t.includes('伺服器正在忙'), '沒查成');
  await button(page, '再試一次').click();
  await ready(page);
  // 換了新的一份卻沒查成：舊的數字留著，寫明是舊的；段的 id 換了，展開著的不拿舊 id 去問
  await go(page, '獲利', '交易明細');
  await page.locator('.ta-trade').first().click();
  await page.locator('.ta-detail .ta-two').waitFor();
  const asked = () => fake.asked.filter((q) => q.kind === 'episode').length;
  const episodes = asked();
  const old = await total(page);
  fake.failNext = { ok: false, code: 'failed' };
  fake.recompute();
  await until(text, (t) => t.includes('沒有更新成功，看到的是舊的'), '寫明是舊的');
  assert.equal(await total(page), old);
  assert.match(await page.locator('.ta-detail').innerText(), /換了新的一份/);
  assert.equal(asked(), episodes);
  await button(page, '再試一次').click();
  await until(text, (t) => !t.includes('沒有更新成功'), '換成新的');
  // 畫的時候出錯：舊的不留，主控台只有錯誤的種類，沒有代號；下一份正常就恢復
  const real = fake.report.bind(fake);
  fake.report = (ask) => ({ ...real(ask), names: undefined }) as never;
  fake.recompute();
  await until(text, (t) => t.startsWith('畫不出來'), '畫不出來');
  assert.ok(printed.some((x) => x.includes('交易分析畫不出來')));
  assert.ok(!printed.join('\n').includes('TWSE:'));
  fake.report = real;
  fake.recompute();
  await ready(page);
  // 交易日不夠的：寫「樣本不夠」與要多少，不寫 0
  assert.match(await page.locator('.ta-metric').last().innerText(), /夏普值/);
  await go(page, '風險', '滾動波動率');
  fake.send(null);
  await until(text, (t) => t.startsWith('還沒有交易分析') && !/\d/.test(t), '帳務清掉了，數字都不在');
  assert.deepEqual(errors, []);
});

test('前一年的沒查成：寫出來、能再試；滾動波動率不會說成交易日不夠', async () => {
  const fake = new FakeAnalysis(280);
  const last = fake.state.through!.slice(0, 4);
  const answer = fake.answer.bind(fake);
  let broken = true;
  fake.answer = (query) => (broken && query.kind === 'report' && query.from === `${Number(last) - 1}-01-01` ? { ok: false, code: 'failed' } : answer(query));
  const { page, errors } = await open(fake);
  await enter(page);
  const text = () => page.locator('.ta').innerText();
  await until(text, (t) => t.includes('前一年的沒有拿到'), '寫出來');
  await button(page, '風險').click();
  await button(page, '滾動波動率').click();
  await until(text, (t) => t.includes('伺服器算的時候出錯了'), '說真正的原因');
  assert.doesNotMatch(await text(), /還不到 60 個交易日/);
  broken = false;
  await button(page, '再試一次').click();
  await page.locator('.ta-chart').waitFor();
  assert.doesNotMatch(await text(), /前一年的沒有拿到/);
  assert.deepEqual(errors, []);
});
