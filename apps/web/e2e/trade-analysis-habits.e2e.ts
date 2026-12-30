// 網頁 App 的端對端測試：交易分析第 5 段（docs/tasks/trade-analysis.md）：勝率、習慣、成本三頁的數字，手續費折扣的設定。
// 遮住金額、每個名稱的說明、換分頁多快，和其他頁一起在 trade-analysis.e2e.ts。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import type { AnalysisReport } from '@istock/sdk';
import { launchBrowser, startServer } from './harness.ts';
import type { E2EServer } from './harness.ts';
import { FakeAnalysis, nameOf } from './analysis-kit.ts';
import { button, enter, eye, go, MASK, openTab, ready, signed, total } from './analysis-page.ts';
import type { Tab } from './analysis-page.ts';
import { holdings, HOLDINGS_SERVER, position } from './holdings-kit.ts';
import { until } from './scan.ts';

let server: E2EServer;
let browser: Browser;
let main: Tab;
const OPEN: Tab[] = [];
const open = async (fake?: FakeAnalysis): Promise<Tab> => { const tab = await openTab(browser, server, fake); OPEN.push(tab); await enter(tab.page); await ready(tab.page); return tab; };

const pct = (n: number, digits = 1) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${Math.abs(n * 100).toFixed(digits)}%`;
const share = (n: number, digits = 0) => `${(n * 100).toFixed(digits)}%`;
const money = (n: number) => Math.round(n).toLocaleString('en-US');
const facts = () => main.page.locator('.ta-facts b').allInnerTexts();
const cells = (rows: string) => main.page.locator(rows).evaluateAll((list) => list.map((r) => [...r.querySelectorAll('td')].map((d) => d.textContent)));
/** 每一格上了什麼色：up、down 或沒有。 */
const tones = (which: string) => main.page.locator(which).evaluateAll((list) => list.map((e) => (['up', 'down'].find((c) => e.closest(`.${c}`) || e.querySelector(`.${c}`)) ?? '')));
/** 今年的那一份，畫面一打開就是它。 */
const year = (fake: FakeAnalysis, selection: 'all' | 'trade' = 'all') => { const y = fake.state.through!.slice(0, 4); return fake.analysis.report({ selection, from: `${y}-01-01`, to: `${y}-12-31` }); };

before(async () => {
  server = await startServer({ instruments: 20, startAt: '10:00', main: HOLDINGS_SERVER });
  await server.admin('test.holdings', { state: holdings([position('A001', 7919, 501.37, 580)]) });
  browser = await launchBrowser();
  main = await open();
});
after(async () => {
  for (const t of OPEN) await t.context.close();
  await browser?.close();
  await server?.dispose();
});

test('勝率：五格、散佈圖的圓與每一層、整段與加減碼兩列，都是套件算的那個數字', async () => {
  const { page, fake } = main;
  await go(page, '勝率', '報酬散佈圖');
  const { stats: t, list, trips } = year(fake).episodes;
  assert.deepEqual(await facts(), [`${t.count} 段`, signed(t.averageWin.value!), signed(-t.averageLoss.value!), signed(t.expectancy.value!), pct(-t.largestLossRate.value!)]);
  assert.deepEqual(await tones('.ta-facts b'), ['', 'up', 'down', t.expectancy.value! > 0 ? 'up' : 'down', 'down']);
  assert.equal(await page.locator('.ta-dots circle').count(), list.length);
  // 右邊那一排：每一層幾段，加起來是全部
  const bars = await page.locator('.ta-chart').evaluate((e) => [...e.querySelectorAll('rect')].map((r) => Number(r.nextElementSibling!.textContent)));
  assert.equal(bars.reduce((a, b) => a + b, 0), list.length);
  // 圓上的提示是那一段的
  const best = list.reduce((a, b) => (b.invested > a.invested ? b : a));
  await page.locator('.ta-dots circle').first().hover();
  const tip = await page.locator('.ta-point').innerText();
  assert.ok(tip.includes(nameOf(best.instrument)) && tip.includes(signed(best.pnl)) && tip.includes(pct(best.rate)), tip);

  await go(page, '勝率', '加減碼');
  const line = (name: string, count: string, x: { winRate: typeof t.winRate; payoff: typeof t.payoff; profitFactor: typeof t.profitFactor; expectancy: typeof t.expectancy }) => [name, count, share(x.winRate.value!), x.payoff.value!.toFixed(2), x.profitFactor.value!.toFixed(2), signed(x.expectancy.value!)];
  assert.deepEqual((await cells('.ta-view .ta-table tbody tr')).slice(0, 2), [line('整段投資主要看這個', `${t.count} 段`, t), line('中途加減碼分析用', `${trips.count} 次`, trips)]);
});

test('加減碼的圖：先看做過最多次的，虛線一條是一次；換一段就換圖', async () => {
  const { page, fake } = main;
  await go(page, '勝率', '加減碼');
  const some = year(fake).episodes.list.filter((e) => e.trips.length > 0 && e.direction === 'long').sort((a, b) => b.trips.length - a.trips.length);
  const select = page.locator('.ta-pick');
  assert.equal(await select.locator('option').count(), some.length);
  await until(() => page.locator('.ta-chart .ta-trip').count(), (n) => n === some[0]!.trips.length, '每一次一條虛線');
  assert.match(await page.locator('.ta-chart').evaluate((e) => e.getAttribute('aria-label')!), new RegExp(`整段 ${pct(some[0]!.rate).replace('+', '\\+')}，中途加減碼 ${some[0]!.trips.length} 次`));
  const last = some.at(-1)!;
  await select.selectOption(`${last.account}|${last.instrument}|${last.open}`);
  await until(() => page.locator('.ta-chart').evaluate((e) => e.getAttribute('aria-label')!), (t) => t.startsWith(nameOf(last.instrument)) && t.includes(pct(last.rate)), '換成那一段');
  // 換到別的圖再回來，還是那一段
  await go(page, '勝率', '報酬散佈圖');
  await go(page, '勝率', '加減碼');
  assert.equal(await select.inputValue(), `${last.account}|${last.instrument}|${last.open}`);
});

test('停損試算：拉到哪裡，線、字、表一起換，拉的時候不整頁重畫；試算的數字是套件算的', async () => {
  const { page, fake } = main;
  await go(page, '勝率', '停損試算');
  const slider = page.locator('.ta-slider');
  await slider.waitFor();
  assert.equal(await slider.inputValue(), '8');
  const y = fake.state.through!.slice(0, 4);
  const check = async (n: number) => {
    const v = fake.analysis.stopLoss(n / 100, { from: `${y}-01-01`, to: `${y}-12-31` });
    const line = (name: string, o: typeof v.before) => [name, share(o.stats.winRate.value!), o.stats.payoff.value!.toFixed(2), signed(o.stats.expectancy.value!), pct(-o.stats.largestLossRate.value!), signed(o.pnl)];
    assert.deepEqual(await cells('.ta-try + div tbody tr'), [line('實際的做法', v.before), line(`賠超過 ${n}% 就賣`, v.after)]);
    const say = await page.locator('.ta-say').innerText();
    assert.ok(v.stopped ? say.includes(`提早賣掉 ${v.stopped} 段：${v.better} 段少賠，${v.worse} 段反而更差`) : say.includes('結果一樣'), say);
    assert.match(await page.locator('.ta-chart').innerHTML(), new RegExp(`賠超過 ${n}% 就賣`));
  };
  await check(8);
  await slider.evaluate((e) => { (window as unknown as { __slider: Element }).__slider = e; });
  await slider.focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
  await check(5);
  await page.keyboard.press('End');
  await check(20);
  assert.ok(await slider.evaluate((e) => (window as unknown as { __slider: Element }).__slider === e && document.activeElement === e), '同一個拉桿，手還在上面');
  // 換頁再回來停在同一格
  await go(page, '勝率', '報酬散佈圖');
  await go(page, '勝率', '停損試算');
  assert.equal(await slider.inputValue(), '20');
  await check(20);
});

test('習慣：五格、每一段一條線、分組加起來是全部、賣出後與攤平的表', async () => {
  const { page, fake } = main;
  await go(page, '習慣', '進出場效率');
  const { episodes: e, curve } = year(fake);
  const held = e.list.filter((x) => x.tradingDays > 0);
  const middle = (v: number[]) => { v.sort((a, b) => a - b); return v.length % 2 ? v[(v.length - 1) / 2]! : (v[v.length / 2 - 1]! + v[v.length / 2]!) / 2; };
  const days = (n: number) => `${n.toFixed(0)} 天`;
  assert.deepEqual(await facts(), [days(e.holdingDays.wins.value!), days(e.holdingDays.losses.value!), pct(middle(held.map((x) => x.mfe / x.invested))), pct(middle(held.map((x) => x.mae / x.invested))), pct(-middle(held.filter((x) => x.mfe > 0).map((x) => x.giveback / x.invested)))]);
  // 同一色的細線合成一個元素，一段一個 M
  const thin = await page.locator('.ta-chart path.ta-line').evaluateAll((l) => l.map((x) => x.getAttribute('d')!.split('M').length - 1));
  assert.deepEqual(thin.slice(0, 2), [held.filter((x) => x.pnl > 0).length, held.filter((x) => x.pnl < 0).length]);

  await go(page, '習慣', '持股時間軸');
  const bars = await page.locator('.ta-span').count();
  assert.ok(bars >= e.list.length, `${bars} 條`);
  assert.ok(await page.locator('.ta-still').count() > 0, '還沒賣的有虛線框');
  assert.match(await page.locator('.ta-chart').evaluate((x) => x.getAttribute('aria-label')!), new RegExp(`${bars} 段`));
  assert.ok(curve.days.length > 0);

  await go(page, '習慣', '持有天數分布');
  const label = await page.locator('.ta-chart').evaluate((x) => x.getAttribute('aria-label')!);
  const pairs = [...label.matchAll(/賺 (\d+) 段、賠 (\d+) 段/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
  assert.equal(pairs.length, 6);
  assert.deepEqual([pairs.reduce((n, [a]) => n + a, 0), pairs.reduce((n, [, b]) => n + b, 0)], [e.list.filter((x) => x.pnl > 0).length, e.list.filter((x) => x.pnl < 0).length]);

  await go(page, '習慣', '賣出後走勢');
  const plus = (n: number) => pct(n).replace(/^[+-](?=0\.0%)/, '');
  assert.deepEqual(await cells('.ta-view .ta-table tbody tr'), e.afterSales.map((a) => [`${a.days} 個交易日`, plus(a.average.value!), plus(a.excess.value!), share(a.higher.value!), `${a.count} 段`]));

  // 寫出來是 0.0% 的不上色，和它沒有正負號一致
  const shown = await page.locator('.ta-view .ta-table tbody td:nth-child(2)').allTextContents();
  assert.ok(shown.includes('0.0%'), `${shown}`);
  assert.deepEqual(await tones('.ta-view .ta-table tbody td:nth-child(2)'), shown.map((x) => (x.startsWith('+') ? 'up' : x.startsWith('-') ? 'down' : '')));

  await go(page, '習慣', '向下攤平');
  assert.equal(await page.locator('.ta-dots circle').count(), e.list.length);
  const table = await cells('.ta-view .ta-table tbody tr');
  assert.deepEqual(table.map((r) => [r[1], r[5]]), [true, false].map((yes) => { const some = e.list.filter((x) => x.averagedDown === yes); return [`${some.length} 段`, signed(some.reduce((n, x) => n + x.pnl, 0))]; }));
});

test('成本：五格、損益拆解加到總損益、每月費用與前一年、週轉率下面賣最多的幾檔', async () => {
  const { page, fake } = main;
  await go(page, '成本', '損益拆解');
  const r = year(fake);
  const { costs: k, totals: t } = r;
  assert.deepEqual(await facts(), [money(k.total), share(k.ofGross.value!), money(k.perEpisode.value!), `${k.turnoverYear.value!.toFixed(1)} 倍`, share(k.breakEven.value!, 2)]);
  const rows = await cells('.ta-view .ta-table tbody tr');
  assert.deepEqual(rows.find((x) => x[0] === '總損益'), ['總損益', await total(page)]);
  const numbers = rows.map((x) => Number(x[1]!.replaceAll(',', '')));
  assert.ok(Math.abs(numbers.slice(0, -1).reduce((a, b) => a + b, 0) - numbers.at(-1)!) <= numbers.length, `${numbers}`);
  const tops = (await page.locator('.ta-chart text.ta-strong').allTextContents()).map((x) => Number(x.replaceAll(',', '')));
  assert.ok(Math.abs(tops[0]! + tops[1]! + tops[2]! - tops[3]!) <= 2, `${tops}`);

  await go(page, '成本', '每月費用');
  const last = Number(fake.state.through!.slice(0, 4)) - 1;
  const before = fake.analysis.report({ selection: 'all', from: `${last}-01-01`, to: `${last}-12-31` });
  const fees = await cells('.ta-view .ta-table tbody tr');
  assert.deepEqual(fees.find((x) => x[0]!.startsWith('折讓')), ['折讓照你填的折扣', signed(-t.rebates), signed(-before.totals.rebates), pct(-t.rebates / k.traded, 3)]);
  assert.deepEqual(fees.at(-1), ['合計', money(k.total), money(before.costs.total), share(k.total / k.traded, 3)]);

  await go(page, '成本', '週轉率');
  const top = [...r.contributions].sort((a, b) => b.sold - a.sold).slice(0, 5);
  assert.deepEqual((await cells('.ta-view .ta-table tbody tr')).map((x) => [x[0], x[2], x[3], x[4]]), top.map((c) => [nameOf(c.instrument), money(c.sold), money(c.costs), signed(c.pnl)]));
});

test('持股集中度：最大一檔之外，還有前三大合計', async () => {
  const { page, fake } = main;
  await go(page, '風險', '持股集中度');
  const { daily, daily3 } = year(fake).concentration;
  const text = (await page.locator('.ta-chart').textContent())!;
  assert.ok(text.includes(`最大一檔 ${share(daily.at(-1)!)}`) && text.includes(`前三大 ${share(daily3.at(-1)!)}`), text);
});

test('手續費折扣：加一段、改、拿掉；看不懂的不送；存好馬上照新的算', async () => {
  const tab = await open();
  const { page, fake } = tab;
  const before = await total(page);
  await button(page, '手續費折扣').click();
  const first = page.locator('.ta-account').first();
  assert.match(await first.innerText(), /示範證券一[\s\S]*起[\s\S]*6 折/);
  await first.getByRole('button', { name: '再加一段折扣' }).click();
  // 游標就在第一格；例子跟著填的換
  await page.keyboard.type('abc');
  const [discount, min, from] = ['#ta-discount', '#ta-minFee', '#ta-from'].map((x) => page.locator(x)) as [ReturnType<typeof page.locator>, ReturnType<typeof page.locator>, ReturnType<typeof page.locator>];
  assert.equal(await discount.inputValue(), 'abc');
  const say = () => page.locator('.ta-saving').innerText();
  const ok = page.getByRole('button', { name: '存', exact: true });
  await ok.click();
  assert.match(await say(), /打幾折看不懂/);
  await discount.fill('2.8');
  assert.match(await first.innerText(), /公定價 142 元，2\.8 折是 39 元/);
  await min.fill('-1');
  await ok.click();
  assert.match(await say(), /最低手續費/);
  await min.fill('1');
  await from.fill('');
  await ok.click();
  assert.match(await say(), /從哪天/);
  const old = fake.state.feePlans.find((p) => p.account === 'sample-1')!;
  await from.fill(old.from);
  await ok.click();
  assert.match(await say(), /已經有一份/);
  assert.equal(fake.commands.length, 0);
  const start = `${fake.state.through!.slice(0, 4)}-01-01`;
  await from.fill(start);
  await page.getByRole('button', { name: '還沒打折', exact: true }).click();
  assert.equal(await discount.inputValue(), '2.8', '換了選項，填好的還在');
  await ok.click();
  await until(() => first.locator('li').count(), (n) => n === 2, '多一段');
  assert.deepEqual(fake.commands.at(-1), { op: 'feePlans', account: 'sample-1', plans: [{ discount: old.discount, minFee: old.minFee, from: old.from, basis: old.basis }, { discount: 0.28, minFee: 1, from: start, basis: 'list' }] });
  assert.match(await first.locator('li').first().innerText(), /1\/1 起[\s\S]*2\.8 折，最低 1 元[\s\S]*還沒打折/, '新的在上面');
  assert.equal(fake.state.feePlans.filter((p) => p.account === 'sample-2').length, 1, '別家的沒動到');
  await button(page, '← 回到交易分析').click();
  await ready(page);
  await until(() => total(page), (v) => v === signed(year(fake).totals.pnl) && v !== before, '照新的折扣算');

  await button(page, '手續費折扣').click();
  await first.locator('li').first().getByRole('button', { name: '修改' }).click();
  assert.equal(await discount.inputValue(), '2.8');
  assert.equal(await from.inputValue(), start);
  // 伺服器不收：填的還在，寫原因
  fake.refuseNext = 'internal';
  await discount.fill('3');
  await discount.press('Enter');
  await until(say, (t) => t.includes('沒有存'), '沒有存成功');
  assert.equal(await discount.inputValue(), '3');
  await discount.press('Enter');
  await until(() => first.locator('li').first().innerText(), (t) => t.includes('3 折'), '改好了');
  assert.equal(await first.locator('li').count(), 2, '是改，不是多一段');
  await first.locator('li').first().getByRole('button', { name: '拿掉' }).click();
  await until(() => first.locator('li').count(), (n) => n === 1, '拿掉了');
  await button(page, '← 回到交易分析').click();
  await ready(page);
  await until(() => total(page), (v) => v === before, '和原本一樣');
  assert.deepEqual(tab.errors, []);
});

test('手續費折扣：看不出有沒有打過折的寫出來、請使用者選；兩個帳戶同一家券商分得出來；沒填的寫沒填', async () => {
  const fake = new FakeAnalysis();
  fake.state = { ...fake.state, accounts: fake.state.accounts.map((a) => ({ ...a, broker: '示範證券' })), feePlans: [{ account: 'sample-1', discount: 0.6, minFee: 20, from: fake.state.since!, basis: 'auto' }] };
  const answer = fake.answer.bind(fake);
  fake.answer = (query) => {
    const reply = answer(query);
    if (query.kind !== 'report' || !reply.ok) return reply;
    const value = reply.value as AnalysisReport;
    return { ok: true, value: { ...value, checks: { ...value.checks, plans: [{ ...fake.state.feePlans[0]!, resolved: 'unknown' }] } } };
  };
  const { page } = await open(fake);
  await button(page, '手續費折扣').click();
  const [a, b] = [page.locator('.ta-account').nth(0), page.locator('.ta-account').nth(1)];
  assert.match(await a.innerText(), /示範證券（第 1 個帳戶）[\s\S]*看不出券商給的打過折了沒/);
  assert.match(await b.innerText(), /示範證券（第 2 個帳戶）[\s\S]*沒填，照券商的數字算/);
  await b.getByRole('button', { name: '填折扣' }).click();
  assert.equal(await page.locator('#ta-from').inputValue(), fake.state.since, '第一份從最早的一筆算起');
  assert.equal(await page.locator('#ta-minFee').inputValue(), '20');
});

test('遮住金額：成本頁與加減碼的圖沒有刻度與股數，比例照樣看得到；損益的圓點不上色', async () => {
  const { page } = main;
  await go(page, '勝率', '加減碼');
  await page.locator('.ta-stairs').waitFor();
  assert.ok((await page.locator('.ta-chart text').allTextContents()).filter((x) => /\d\.\d\d$/.test(x)).length > 1, '平常有價格的刻度');
  await eye(page).evaluate((b) => { (b as HTMLElement).click(); });
  await until(() => total(page), (v) => v === MASK, '遮住');
  await page.locator('.ta-trip').first().waitFor({ state: 'attached' });
  assert.equal(await page.locator('.ta-stairs').count(), 0);
  assert.deepEqual((await page.locator('.ta-chart text').allTextContents()).filter((x) => /\d\.\d\d|股數/.test(x)), [], '價格的刻度、股數都不寫');
  await go(page, '成本', '損益拆解');
  assert.deepEqual(await page.locator('.ta-chart text.ta-strong').allTextContents(), [MASK, MASK, MASK, MASK]);
  assert.match((await facts())[1]!, /^\d+%$/);
  await go(page, '勝率', '停損試算');
  assert.match(await page.locator('.ta-chart').innerHTML(), /賠超過/);
  assert.equal(await page.locator('.ta-masked.up, .ta-masked.down').count(), 0);
  await eye(page).evaluate((b) => { (b as HTMLElement).click(); });
  await until(() => total(page), (v) => v !== MASK, '打開');
  assert.deepEqual(main.errors, []);
});
