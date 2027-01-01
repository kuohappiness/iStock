// 網頁 App 的端對端測試：交易分析第 5 段（docs/tasks/trade-analysis.md）：勝率、習慣、成本三頁的數字，手續費折扣的設定。
// 遮住金額、每個名稱的說明、換分頁多快，和其他頁一起在 trade-analysis.e2e.ts。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import type { AnalysisReport } from '@istock/sdk';
import { launchBrowser, startServer } from './harness.ts';
import type { E2EServer } from './harness.ts';
import { CORE, FakeAnalysis, nameOf } from './analysis-kit.ts';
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
  // 粗線的名字寫的是那一群的平均，停在還剩 5 段的最後一天
  const texts = await page.locator('.ta-chart text').allTextContents();
  const edge = Math.max(...texts.flatMap((t) => (/^\d+ 天$/.test(t) ? [Number.parseInt(t, 10)] : [])));
  const mean = (some: typeof held) => {
    const lines = some.map((x) => fake.analysis.path(x.id)!);
    let d = edge;
    while (lines.filter((l) => l.length > d).length < 5) d--;
    const here = lines.filter((l) => l.length > d).map((l) => l[d]!);
    return pct(here.reduce((a, b) => a + b, 0) / here.length);
  };
  assert.ok(texts.includes(`獲利平均 ${mean(held.filter((x) => x.pnl > 0))}`) && texts.includes(`虧損平均 ${mean(held.filter((x) => x.pnl < 0))}`), texts.join('、'));

  await go(page, '習慣', '持股時間軸');
  const bars = await page.locator('.ta-span').count();
  assert.ok(bars >= e.list.length, `${bars} 條`);
  assert.ok(await page.locator('.ta-still').count() > 0, '還沒賣的有虛線框');
  assert.match(await page.locator('.ta-chart').evaluate((x) => x.getAttribute('aria-label')!), new RegExp(`${bars} 段`));
  // 每一段的起訖都在對的位置：左邊 104 是第一個交易日，右邊離邊 4 是最後一天收盤
  const time = (d: string) => Date.parse(d) / 86_400_000;
  const [t0, t1] = [time(curve.days[0]!), time(curve.days.at(-1)!) + 1];
  const drawn = await page.locator('.ta-span').evaluateAll((l) => l.map((x) => [Number(x.getAttribute('x')), Number(x.getAttribute('width'))] as const));
  const wide = await page.locator('.ta-chart').evaluate((x) => Number(x.getAttribute('width')));
  const at = (t: number) => 104 + (Math.min(t1, Math.max(t0, t)) - t0) / (t1 - t0) * (wide - 108);
  for (const x of e.list.filter((k) => k.tradingDays > 5)) {
    const [from, to] = [at(time(x.open)), at(time(x.close) + 1) - 2];
    assert.ok(drawn.some(([a, w]) => Math.abs(a - from) < 0.2 && Math.abs(a + w - to) < 0.2), `${x.open}～${x.close} 那一條`);
  }

  await go(page, '習慣', '持有天數分布');
  const label = await page.locator('.ta-chart').evaluate((x) => x.getAttribute('aria-label')!);
  const pairs = [...label.matchAll(/賺 (\d+) 段、賠 (\d+) 段/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
  assert.equal(pairs.length, 6);
  assert.deepEqual([pairs.reduce((n, [a]) => n + a, 0), pairs.reduce((n, [, b]) => n + b, 0)], [e.list.filter((x) => x.pnl > 0).length, e.list.filter((x) => x.pnl < 0).length]);

  await go(page, '習慣', '賣出後走勢');
  const after = e.list.flatMap((x) => { const l = fake.analysis.afterPath(x.id); return l && l.own.length > 60 ? [{ win: x.pnl > 0, end: l.own[60]! }] : []; });
  const names = await page.locator('.ta-chart text').allTextContents();
  for (const [name, some] of [['賺錢賣的', after.filter((x) => x.win)], ['賠錢賣的', after.filter((x) => !x.win)]] as const) assert.ok(names.includes(`${name} ${pct(some.reduce((n, x) => n + x.end, 0) / some.length)}`), names.join('、'));
  const plus = (n: number) => pct(n).replace(/^[+-](?=0\.0%)/, '');
  assert.deepEqual(await cells('.ta-view .ta-table tbody tr'), e.afterSales.map((a) => [`${a.days} 個交易日`, plus(a.average.value!), plus(a.excess.value!), share(a.higher.value!), `${a.count} 段`]));

  // 寫出來是 0.0% 的不上色，和它沒有正負號一致
  const shown = await page.locator('.ta-view .ta-table tbody td:nth-child(2)').allTextContents();
  assert.ok(shown.includes('0.0%'), `${shown}`);
  assert.deepEqual(await tones('.ta-view .ta-table tbody td:nth-child(2)'), shown.map((x) => (x.startsWith('+') ? 'up' : x.startsWith('-') ? 'down' : '')));

  await go(page, '習慣', '向下攤平');
  assert.equal(await page.locator('.ta-dots circle').count(), e.list.length);
  // 平均那條直線：字寫多少，就在 0% 的哪一邊
  const average = e.averagedDown.no.expectancyRate.value!;
  assert.ok((await page.locator('.ta-over text').allTextContents()).includes(`平均 ${pct(average)}`));
  const [rule, zero] = [await page.locator('.ta-over .ta-rule').last().evaluate((x) => Number(x.getAttribute('x1'))), await page.locator('.ta-chart .ta-axis').evaluate((x) => Number(x.getAttribute('x1')))];
  assert.equal(Math.sign(rule - zero), Math.sign(average));
  const table = await cells('.ta-view .ta-table tbody tr');
  assert.deepEqual(table.map((r) => [r[1], r[5]]), [true, false].map((yes) => { const some = e.list.filter((x) => x.averagedDown === yes); return [`${some.length} 段`, signed(some.reduce((n, x) => n + x.pnl, 0))]; }));
});

test('沒算進曲線的幾筆：點開寫每種原因幾筆、會不會自己好、要不要做什麼；分不出的費用寫在「其他」，說明寫已經從總損益扣掉', async () => {
  const fake = new FakeAnalysis();
  const { realized, openLots, bars } = fake.input;
  const [bare, lost] = ['TWSE:000001', 'TWSE:000002'];
  // 一檔不知道買進的手續費、一檔沒有收盤價；另外每檔現股的平倉多扣成交金額的 2%，分不出是手續費還是稅
  fake.input = {
    ...fake.input, bars: new Map([...bars].filter(([id]) => id !== lost)), openLots: openLots.map((l) => (l.instrument === bare ? { ...l, fee: null } : l)),
    realized: realized.map((r) => { const more = Math.round(r.price * r.quantity * 0.02); return r.kind === 'cash' && r.closeCost !== null ? { ...r, pnl: r.pnl - more, closeCost: r.closeCost + more } : r; }),
  };
  fake.recompute();
  const { page, errors } = await open(fake);
  await page.locator('.ta-period').selectOption('all');
  await ready(page);
  const { coarse } = fake.analysis.report({ selection: 'all' }).totals;
  const count = (reason: string) => coarse.items.filter((x) => x.reason === reason).length;
  assert.ok(count('feeMissing') > 0 && count('noPrice') > 0 && coarse.unknown > 0);
  await page.locator('.ta-notice-line button').click();
  const why = await page.locator('.ta-why li').allInnerTexts();
  assert.equal(why.length, new Set(coarse.items.map((x) => x.reason)).size);
  assert.ok(why.some((t) => t.startsWith(`不知道買進的手續費　${count('feeMissing')} 筆。不會自己好：`)), why.join());
  assert.ok(why.some((t) => t.startsWith(`沒有收盤價　${count('noPrice')} 筆。可能會自己好：`)), why.join());
  const counts = why.map((t) => Number(/　(\d+) 筆/.exec(t)![1]));
  assert.deepEqual(counts, counts.toSorted((a, b) => b - a), '多的在前面');
  assert.match(await page.locator('.ta-notices .ta-unit').innerText(), /都不用你做什麼.*寫「還不知道」的，到這段期間的最後一天還沒賣（融券是還沒買回）/);
  assert.equal(await page.locator('.ta-coarse tbody tr').count(), coarse.items.length);

  await go(page, '成本', '每月費用');
  assert.match(await page.locator('.ta-view .ta-unit').innerText(), /其他：利息、借券費、融券手續費，和分不出是手續費還是稅的，都已經從總損益扣掉/);
  for (const [name, where, says] of [['其他費用', '.ta-view .ta-unit', '權證'], ['分不出是手續費還是稅的', '.ta-view table', '折讓沒有加回'], ['利息、借券費與融券手續費', '.ta-view table', '同日當沖']] as const) {
    await page.locator('.brand').hover();
    await page.locator(where).locator(`[data-term="${name}"]`).hover();
    await until(() => page.locator('.ta-tip').innerText(), (t) => t.startsWith(name) && t.includes(says), name);
  }
  await go(page, '成本', '損益拆解');
  for (const name of ['分不出是手續費還是稅的', '利息、借券費與融券手續費']) assert.equal(await page.locator(`.ta-view [data-term="${name}"]`).count(), 1, name);
  assert.deepEqual(errors, []);
});

test('長期持有的價格圖選不了期間：除息的日子再多也照樣標', async () => {
  const fake = new FakeAnalysis();
  const { events, days } = fake.input;
  fake.input = { ...fake.input, events: [...events, ...days.filter((d, i) => i > 30 && !events.some((e) => e.instrument === CORE && e.day === d)).map((day) => ({ instrument: CORE, day, cash: 0.01, payDay: null, reference: 60 }))] };
  fake.recompute();
  const { page, errors } = await open(fake);
  await button(page, '長期持有').click();
  await until(() => page.locator('.ta-chart circle[r="4"]:not(.ta-dot)').count(), (n) => n > 200, '除息點');
  assert.equal(await page.locator('.ta-chart text').filter({ hasText: '才標' }).count(), 0);
  assert.deepEqual(errors, []);
});

test('段數很多時：向下攤平改成一根一根，高度照段數、一段都不少，遮住時提示沒有金額；除息的日子太多就不標圓點，選短的期間才標', async () => {
  const fake = new FakeAnalysis(1500);
  // 同樣的交易抄成好幾個帳戶，段數多到圓點疊不開（每個帳戶多賺一點，右邊整排都有）；長期抱著的那一檔每 4 天除息一次
  const { realized, events, days, feePlans } = fake.input;
  fake.input = { ...fake.input, feePlans: (feePlans ?? []).filter((p) => p.account === 'sample-1'), realized: Array.from({ length: 6 }, (_, k) => realized.map((r) => { const more = r.kind === 'cash' && r.direction === 'long' ? Math.round(r.price * k * 3) / 100 : 0; return { ...r, id: `${k}-${r.id}`, account: `${r.account}-${k}`, price: r.price + more, pnl: Math.round(r.pnl + more * r.quantity) }; })).flat(), events: [...events, ...days.filter((_, i) => i > 30 && i % 4 === 1).map((day) => ({ instrument: CORE, day, cash: 0.01, payDay: null, reference: 60 }))] };
  fake.recompute();
  const { page, errors } = await open(fake);
  await page.locator('.ta-period').selectOption('all');
  await go(page, '習慣', '向下攤平');
  const { list, averagedDown: both } = fake.analysis.report({ selection: 'all' }).episodes;
  assert.equal(await page.locator('.ta-dots circle').count(), 0);
  assert.match(await page.locator('.ta-how').innerText(), /一根越高，那個報酬率的段數越多/);
  const bars = await page.locator('.ta-dots rect').evaluateAll((l) => l.map((e) => ({ x: Number(e.getAttribute('x')), y: Number(e.getAttribute('y')), width: Number(e.getAttribute('width')), height: Number(e.getAttribute('height')), up: e.getAttribute('style')!.includes('--up') })));
  const chart = (await page.locator('.ta-chart').boundingBox())!;
  const zero = Number(await page.locator('.ta-chart .ta-axis').getAttribute('x1'));
  for (const [middle, all, yes] of [[70, both.yes.count, true], [198, both.no.count, false]] as const) {
    const row = bars.filter((b) => Math.abs(b.y + b.height / 2 - middle) < 0.2);
    let found = 0;
    const counts: number[] = [];
    const sums: number[] = [];
    const ends = [0, 0];
    const some = list.filter((e) => e.averagedDown === yes);
    for (const b of row) {
      await page.mouse.move(chart.x + b.x + b.width / 2, chart.y + middle);
      const tip = await page.locator('.ta-point').innerText();
      const count = Number(/(\d+) 段/.exec(tip)![1]);
      counts.push(count);
      sums.push(Number(/合計損益\s*([+-]?[\d,]+)/.exec(tip)![1]!.replaceAll(',', '')));
      // 範圍字：照它寫的範圍去數，差最多是剛好在邊上四捨五入的那幾段
      const words = /([+-]?[\d.]+)%(?:～([+-]?[\d.]+)%| (以[上下]))/.exec(tip)!;
      const [from, to] = words[3] === '以下' ? [-Infinity, Number(words[1])] : [Number(words[1]), words[3] ? Infinity : Number(words[2])];
      if (words[3]) ends[words[3] === '以下' ? 0 : 1]!++;
      const within = (slack: number) => some.filter((e) => e.rate * 100 >= from - slack && e.rate * 100 <= to + slack).length;
      assert.ok(within(-0.051) <= count && count <= within(0.051), `${words[0]} 寫 ${count} 段`);
      found += count;
      assert.equal(b.up, b.x > zero, '賺的在右邊');
    }
    assert.equal(found, all, '每一段都在某一根裡');
    assert.ok(Math.abs(sums.reduce((n, v) => n + v, 0) - some.reduce((n, e) => n + e.pnl, 0)) <= row.length, '合計損益加起來對得上');
    assert.ok(ends[0]! <= 1 && ends[1]! <= 1, '「以上」「以下」各只有最邊邊那一根');
    assert.equal(row.filter((b) => b.up).length > 0 && counts.reduce((n, c, i) => (row[i]!.up ? n + c : n), 0), list.filter((e) => e.averagedDown === yes && e.rate >= 0).length);
    const most = Math.max(...counts);
    row.forEach((b, i) => assert.ok(Math.abs(b.height - Math.max(2, counts[i]! / most * 92)) < 0.2, `${counts[i]} 段畫 ${b.height}`));
  }
  const word = await page.locator('.ta-point').innerText();
  assert.match(word, /%(～[+-]?\d+\.\d%| 以[上下])\s*段數\s*\d+ 段\s*合計損益\s*[+-]?[\d,]+/);

  await go(page, '獲利', '累計報酬率');
  const dots = page.locator('.ta-chart circle[r="4"]:not(.ta-dot)');
  const tells = page.locator('.ta-chart text').filter({ hasText: '除息的日子太多，選短一點的期間才標' });
  assert.deepEqual([await dots.count(), await tells.count()], [0, 1]);
  // 沒標的日子，滑過去還是寫得出哪一檔；天數比像素多，從左滑到右一天都不漏
  const { curve, dividends } = fake.analysis.report({ selection: 'all' });
  const paid = [...new Set(dividends.map((d) => d.day))].filter((d) => curve.days.includes(d)).map((d) => d.split('-').map(Number).join('/'));
  const found = await page.locator('.ta-chart').evaluate((svg) => {
    const box = svg.getBoundingClientRect();
    const days: string[] = [];
    for (let px = box.left; px < box.right; px++) {
      svg.dispatchEvent(new PointerEvent('pointermove', { clientX: px, clientY: box.top + 50 }));
      const tip = document.querySelector('.ta-point');
      const head = tip?.querySelector('strong')?.textContent ?? '';
      for (const r of tip?.querySelectorAll('.ta-point-row') ?? []) if (r.textContent!.endsWith('除息')) days.push(/\d{4}\/\d+\/\d+/.exec(r.textContent!)?.[0] ?? head);
    }
    return { days, width: box.width };
  });
  assert.ok(curve.days.length > found.width, '天數比像素多才有意義');
  assert.deepEqual([...new Set(found.days.map((d) => d.split('/').map(Number).join('/')))].sort(), paid.sort());
  await page.locator('.ta-period').selectOption(fake.state.through!.slice(0, 4));
  await ready(page);
  assert.ok(await dots.count() > 20);
  assert.equal(await tells.count(), 0);

  await go(page, '習慣', '向下攤平');
  await page.locator('.ta-period').selectOption('all');
  await ready(page);
  await eye(page).click();
  await until(() => total(page), (v) => v === MASK, '遮住');
  const last = (await page.locator('.ta-dots rect').last().boundingBox())!;
  await page.mouse.move(last.x + 4, last.y + last.height / 2);
  assert.match(await page.locator('.ta-point').innerText(), /合計損益\s*••••/);
  assert.deepEqual(errors, []);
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
  // 第一根：藍的是手續費、灰的是稅，高度照金額；提示寫的也是
  const [month] = r.months;
  const bars = await page.locator('.ta-chart rect').evaluateAll((l) => l.slice(0, 2).map((x) => [x.getAttribute('style')!, Number(x.getAttribute('height'))] as const));
  const [tax, fee] = [bars.find((x) => x[0].includes('--analysis-market'))![1], bars.find((x) => x[0].includes('--analysis-own'))![1] + 2];
  assert.ok(Math.abs(fee / tax - month!.fee / month!.tax) < 0.05, `${fee}、${tax}`);
  const chart = (await page.locator('.ta-chart').boundingBox())!;
  await page.mouse.move(chart.x + 64 + (chart.width - 72) / r.months.length / 2, chart.y + 150);
  const tip = await page.locator('.ta-point').innerText();
  assert.match(tip.replaceAll('\n', ' '), new RegExp(`手續費 *${money(month!.fee)} +證交稅 *${money(month!.tax)}`));
  assert.deepEqual(fees[0], ['折讓前的手續費', money(k.fee + t.rebates), money(before.costs.fee + before.totals.rebates), share((k.fee + t.rebates) / k.traded, 3)]);
  assert.deepEqual(fees.find((x) => x[0]!.startsWith('折讓照')), ['折讓照你填的折扣', signed(-t.rebates), signed(-before.totals.rebates), pct(-t.rebates / k.traded, 3)]);
  assert.deepEqual(fees.at(-1), ['合計', money(k.total), money(before.costs.total), share(k.total / k.traded, 3)]);

  await go(page, '成本', '週轉率');
  const top = [...r.contributions].sort((a, b) => b.sold - a.sold).slice(0, 5);
  assert.deepEqual((await cells('.ta-view .ta-table tbody tr')).map((x) => [x[0], x[2], x[3], x[4]]), top.map((c) => [nameOf(c.instrument), money(c.sold), money(c.costs), signed(c.pnl)]));
  // 段數含長期持有與明細不齊的：把第一檔標成長期持有，它的段搬到另一份清單，段數不變
  const id = top[0]!.instrument;
  const count = r.episodes.list.filter((x) => x.instrument === id).length;
  assert.ok(count > 0);
  const row = () => cells('.ta-view .ta-table tbody tr').then((x) => x[0]!);
  assert.deepEqual((await row()).slice(0, 2), [nameOf(id), `${count} 段`]);
  fake.marks.set(id, 'long');
  fake.recompute();
  await go(page, '勝率', '報酬散佈圖');
  await until(() => page.locator('.ta-dots circle').count(), (n) => n === r.episodes.list.length - count, '圖上少了那一檔');
  await go(page, '成本', '週轉率');
  assert.deepEqual((await row()).slice(0, 2), [nameOf(id), `${count} 段`]);
  fake.marks.delete(id);
  fake.recompute();
  await go(page, '勝率', '報酬散佈圖');
  await until(() => page.locator('.ta-dots circle').count(), (n) => n === r.episodes.list.length, '改回來');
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
  await discount.fill('0.6');
  await ok.click();
  assert.match(await say(), /6 折填 6/);
  await discount.fill('2.8');
  assert.match(await first.innerText(), /公定價 142 元，2\.8 折是 39 元/);
  await min.fill('-1');
  await ok.click();
  assert.match(await say(), /最低手續費/);
  await min.fill('1');
  await from.fill('');
  await ok.click();
  assert.match(await say(), /從哪天/);
  await from.fill('0002-01-01');
  await ok.click();
  assert.match(await say(), /年份不對/);
  await from.fill('2126-01-01');
  await ok.click();
  assert.match(await say(), /年份不對/);
  assert.equal(await page.locator('.ta-account').nth(1).getByRole('button').evaluateAll((l) => l.every((b) => (b as HTMLButtonElement).disabled)), true, '填到一半時，別的按不動，不會被換掉');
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
  // 伺服器重新算、暫時沒有東西可以看：填到一半的還在
  const good = fake.state;
  await discount.fill('7');
  fake.send({ ...good, revision: null, computing: true });
  await until(() => page.locator('.ta-account').nth(1).innerText(), (t) => !t.includes('自動判斷：'), '沒有報表，不知道判斷成哪一種');
  assert.equal(await discount.inputValue(), '7');
  fake.send(good);
  await until(() => page.locator('.ta-account').nth(1).innerText(), (t) => t.includes('自動判斷：'), '算好了');
  await discount.fill('2.8');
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
  // 剛改過、伺服器還沒重算完：不寫照舊的折扣判斷的結果
  fake.send({ ...fake.state, computing: true, feePlans: [{ ...fake.state.feePlans[0]!, discount: 0.28 }] });
  await until(() => a.innerText(), (t) => t.includes('重算好才知道') && !t.includes('看不出'), '等重算');
  fake.send(fake.state);
  await until(() => a.innerText(), (t) => t.includes('看不出'), '算好了');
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

test('存折扣時伺服器要排隊：可以先離開；沒有存成功的寫在別頁的最上面', async () => {
  const { page, fake } = await open();
  await button(page, '手續費折扣').click();
  let finish: (() => void) | undefined;
  fake.hold = new Promise<void>((done) => { finish = done; });
  fake.refuseNext = 'internal';
  await page.getByRole('button', { name: '拿掉' }).first().click();
  await page.locator('.ta-saving').filter({ hasText: '存檔中' }).waitFor();
  await button(page, '← 回到交易分析').click();
  await ready(page);
  finish!();
  fake.hold = undefined;
  await until(() => page.locator('.ta').innerText(), (t) => t.includes('剛才改的沒有存成功'), '寫在最上面');
});

test('段數很多：線只畫最近的 500 條、寫出來；少數幾段抱很久又賺很多時，平均的粗線還在圖裡面；沒有費用時的原因', async () => {
  const TIMES = 1000;
  const fake = new FakeAnalysis();
  const answer = fake.answer.bind(fake);
  const winners = new Set(year(fake).episodes.list.filter((e) => e.tradingDays > 0 && e.pnl > 0).slice(0, 5).map((e) => e.id));
  // 每一段抄成 40 段；五段抱很久、每天漲 2%，其他的不到 30 天、都在 1% 以內
  fake.answer = (query) => {
    if (query.kind === 'report') {
      const reply = answer(query);
      if (!reply.ok) return reply;
      const v = reply.value as AnalysisReport;
      const { episodes: e, costs: k } = v.report;
      return { ok: true, value: { ...v, report: { ...v.report, costs: { ...k, total: 0, ofGross: { value: null, why: 'none' } }, episodes: { ...e, list: e.list.flatMap((x) => Array.from({ length: 40 }, (_, i) => ({ ...x, id: x.id * TIMES + i }))) } } } };
    }
    if (query.kind !== 'paths' && query.kind !== 'afterPaths') return answer(query);
    const value: Record<number, unknown> = {};
    for (const id of query.ids) {
      const l = query.kind === 'paths' ? fake.analysis.path(Math.floor(id / TIMES)) : fake.analysis.afterPath(Math.floor(id / TIMES));
      if (!l) continue;
      value[id] = !Array.isArray(l) ? l : winners.has(id / TIMES) ? Array.from({ length: 121 }, (_, i) => i / 50) : l.slice(0, 30).map((x) => Math.max(-0.01, Math.min(0.01, x)));
    }
    return { ok: true, value } as ReturnType<typeof answer>;
  };
  const { page } = await open(fake);
  const lines = async () => (await page.locator('.ta-chart path.ta-line').evaluateAll((l) => l.slice(0, 2).map((x) => x.getAttribute('d')!.split('M').length - 1))).reduce((a, b) => a + b, 0);
  await go(page, '習慣', '進出場效率');
  assert.equal(await lines(), 500);
  assert.match(await page.locator('.ta-view').innerText(), /只畫最近的 500 條線/);
  const at = await page.locator('.ta-chart text').evaluateAll((l) => l.filter((x) => x.textContent!.startsWith('獲利平均')).map((x) => [x.textContent, Number(x.getAttribute('y'))] as const));
  assert.equal(at[0]![0], '獲利平均 +60.0%');
  assert.ok(at[0]![1] > 5 && at[0]![1] < 340, `${at[0]![1]}`);
  await go(page, '習慣', '賣出後走勢');
  assert.equal(await lines(), 500);
  assert.match(await page.locator('.ta-view').innerText(), /只畫最近的 500 條線/);
  await go(page, '成本');
  assert.match(await page.locator('.ta-facts').innerText(), /沒有付過費用/);
});
