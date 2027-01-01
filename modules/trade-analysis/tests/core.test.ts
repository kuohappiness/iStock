// 交易分析寫什麼字、選哪一段、怎麼排（src/core.ts、src/terms.ts；docs/tasks/trade-analysis.md 3.6）。數字全部是虛構的。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { AnalysisReport, AnalysisSpan, InstrumentId, TradingDay } from '@istock/sdk';
import { askOf, bands, before, coarseReasons, filterTrades, LATER, longTotal, moneyUnit, monthAsk, notices, pct, periodsOf, plain, REASONS, shown, sortTrades, spread, strength, ticks, timeTicks, toneOf, tradeRows, wordsOf, yearRows } from '../src/core.ts';
import { TERMS } from '../src/terms.ts';

const day = (d: string) => d as TradingDay;
type Row = AnalysisReport['report']['episodes']['list'][number];
const episode = (id: number, more: Partial<Row> = {}): Row => ({
  id, account: 'a', instrument: 'TWSE:000001', direction: 'long', dayTrade: false, mark: 'trade', open: '2026-01-05', close: '2026-01-20', calendarDays: 15, invested: 1000, costs: 10, pnl: 100, rate: 0.1, mfe: 200, mae: -50, ...more,
} as Row);
const span = (id: number, more: Partial<AnalysisSpan> = {}): AnalysisSpan => ({
  id, account: 'a', instrument: 'TWSE:000002' as InstrumentId, direction: 'long', dayTrade: false, mark: 'trade', dust: false, open: day('2026-02-02'), close: null, pnl: -30, rate: -0.03, reason: null, ...more,
});
const report = (list: Row[], spans: AnalysisSpan[] = [], more: { totals?: object; costs?: object; checks?: object; omitted?: number } = {}): AnalysisReport => ({
  report: { to: '2026-03-04', episodes: { list }, totals: { coarse: { pnl: 0, items: [] }, check: { ok: true, difference: 0 }, ...more.totals }, costs: { unsplit: 0, ...more.costs } },
  spans, omitted: more.omitted ?? 0, checks: { quantity: [], jumps: [], unmatchedReceived: [], suggestLong: [], ...more.checks },
} as unknown as AnalysisReport);

test('百分比與倍數：有正負號；四捨五入到 0 的不寫正負', () => {
  assert.deepEqual([0.1234, -0.05, 0, 0.0002, -0.0002].map((n) => pct(n)), ['+12.3%', '-5.0%', '0.0%', '0.0%', '0.0%']);
  assert.deepEqual([1.5, -0.6, -0.001].map((n) => plain(n)), ['1.50', '-0.60', '0.00']);
  assert.deepEqual([1, -1, 0, null].map(toneOf), ['up', 'down', 'flat', 'flat']);
});

test('AC-T-13 遮住時金額、股數、價格、萬元都是同一串圓點，看不出幾位數', () => {
  const state = { masked: true };
  const words = wordsOf({ masked: () => state.masked });
  const all = () => [words.gain(1234), words.money(99_999_999), words.quantity(5), words.price(12.3), words.wan(-456_789)];
  assert.equal(new Set(all()).size, 1);
  assert.doesNotMatch(all()[0]!, /\d/);
  state.masked = false;
  assert.deepEqual(all(), ['+1,234', '99,999,999', '5', '12.30', '-45.7']);
});

test('AC-T-14 沒有答案的數字說為什麼，不寫 0；樣本不夠分得出是段數還是交易日', () => {
  assert.deepEqual(shown({ value: 0.5 }, pct, '說明'), { text: '+50.0%', note: '說明', missing: false });
  assert.deepEqual(shown({ value: null, why: 'few' }, pct, '說明'), { text: '樣本不夠', note: '滿 60 個交易日才算', missing: true });
  assert.equal(shown({ value: null, why: 'few' }, pct, '', 'episodes').note, '滿 10 段才算');
  for (const why of ['none', 'noLoss', 'noWin', 'flat', 'noIndex', 'noAnswer'] as const) {
    const x = shown({ value: null, why }, pct);
    assert.ok(x.missing && x.note !== '' && !/\d/.test(x.text), why);
  }
});

test('期間：新的在前、最後是全部；一年含頭含尾，比的是前一年；一個月到那個月的最後一天', () => {
  const periods = periodsOf({ since: day('2024-11-08'), through: day('2026-03-04') });
  assert.deepEqual(periods, ['2026', '2025', '2024', 'all']);
  assert.deepEqual(periodsOf({ since: null, through: null }), []);
  assert.deepEqual(askOf('2025', 'trade'), { from: '2025-01-01', to: '2025-12-31', selection: 'trade' });
  assert.deepEqual(askOf('all', 'long'), { selection: 'long' });
  assert.deepEqual([before('2025', periods), before('2024', periods), before('all', periods)], ['2024', undefined, undefined]);
  assert.deepEqual([monthAsk('2024-02', 'all').to, monthAsk('2026-02', 'all').to, monthAsk('2026-12', 'all').to], ['2024-02-29', '2026-02-28', '2026-12-31']);
});

test('每月：新的一年在上面，沒資料的月份是空的；全年的金額相加、報酬率相乘', () => {
  const rows = yearRows([{ month: '2025-12', pnl: 5, rate: { value: null, why: 'none' }, market: { value: 0.01 } }, { month: '2026-01', pnl: 10, rate: { value: 0.1 }, market: { value: 0 } }, { month: '2026-03', pnl: -4, rate: { value: -0.1 }, market: { value: 0 } }] as never);
  assert.deepEqual(rows.map((r) => [r.year, r.pnl, r.rate === null ? null : Math.round(r.rate * 1e6) / 1e6]), [['2026', 6, -0.01], ['2025', 5, null]]);
  assert.deepEqual(rows[0]!.months.map((m) => m?.month ?? null).slice(0, 4), ['2026-01', null, '2026-03', null]);
});

test('明細：全部賣光的、還抱著的在一起；還抱著的算到期末，不知道的寫 null', () => {
  const rows = tradeRows(report([episode(1), episode(2, { dayTrade: true, open: '2026-01-05', close: '2026-01-05', calendarDays: 0 })], [span(3, { mark: 'long' }), span(4, { pnl: null, rate: null, reason: 'noPrice', direction: 'short', dust: true })]));
  assert.deepEqual(rows.map((r) => [r.id, r.days, r.invested, r.tags.join('、'), r.reason]), [[1, 15, 1000, '', null], [2, 0, 1000, '當沖', null], [3, 30, null, '長期', null], [4, 30, null, '先賣後買、零頭', 'noPrice']]);
  assert.deepEqual([rows[0]!.mfe, rows[0]!.mae], [0.2, -0.05]);
});

test('明細：展開著的那一段，重算之後 id 換了還認得；同一天同一檔的好幾段分得開', () => {
  const keys = (ids: number[]) => tradeRows(report(ids.map((id) => episode(id)))).map((r) => r.key);
  assert.deepEqual(keys([1, 2]), keys([71, 95]));
  assert.equal(new Set(keys([1, 2])).size, 2);
});

test('排序：還抱著的算最近；沒有數字的不管往哪邊排都在最後', () => {
  const rows = tradeRows(report([episode(1, { close: '2026-01-20', pnl: 5 }), episode(2, { close: '2026-02-20', pnl: -5 })], [span(3, { pnl: null })]));
  const ids = (...args: [Parameters<typeof sortTrades>[1], boolean]) => sortTrades(rows, ...args, (id) => id).map((r) => r.id);
  assert.deepEqual(ids('close', false), [3, 2, 1]);
  assert.deepEqual([ids('pnl', true), ids('pnl', false)], [[2, 1, 3], [1, 2, 3]]);
  assert.deepEqual([ids('invested', true).at(-1), ids('invested', false).at(-1)], [3, 3]);
});

test('篩選：獲利與虧損只看賣光的，還抱著的另外看', () => {
  const rows = tradeRows(report([episode(1), episode(2, { pnl: -1 }), episode(3, { pnl: 0 })], [span(4, { pnl: 50 })]));
  assert.deepEqual((['all', 'win', 'loss', 'open'] as const).map((f) => filterTrades(rows, f).map((r) => r.id)), [[1, 2, 3, 4], [1], [2], [4]]);
});

test('AC-T-14 有沒算進去的、對不起來的，各寫一句；都正常時什麼都不寫', () => {
  const none = { feePlans: [] };
  const money = (n: number) => String(n);
  assert.deepEqual(notices(report([]), none, money), []);
  const bad = report([], [], {
    omitted: 7, totals: { coarse: { pnl: 3, items: [{}, {}] }, check: { ok: false, difference: -12 } }, costs: { unsplit: 34 },
    checks: { quantity: [{ instrument: 'x' }, { instrument: 'x' }], jumps: [{ instrument: 'y' }], unmatchedReceived: [{}] },
  });
  const list = notices(bad, { feePlans: [{}] as never, problem: 'failed' }, money);
  assert.deepEqual(list.map((n) => [n.id, n.warn]), [['problem', true], ['fees', false], ['coarse', true], ['difference', true], ['unsplit', true], ['quantity', true], ['jumps', true], ['received', true], ['omitted', true]]);
  assert.match(list.find((n) => n.id === 'difference')!.text, /差 12 元/);
  assert.match(list.find((n) => n.id === 'quantity')!.text, /^1 檔/);
  // 分不出手續費就算不出折讓：有填折扣才提醒
  assert.match(list.find((n) => n.id === 'unsplit')!.text, /折讓沒有加回；折扣填得不對也會這樣/);
  const plain = notices(bad, none, money).find((n) => n.id === 'unsplit')!;
  assert.deepEqual([plain.warn, plain.text], [false, '有 34 元的費用分不出是手續費還是稅，照券商的合計扣，總損益已經扣掉']);
});

test('只看「交易」時，明細不齊、不算勝負的有幾段要寫出來', () => {
  const of = (selection: string, incomplete: number) => { const a = report([]); Object.assign(a.report, { selection }); Object.assign(a.report.episodes, { incomplete }); return notices(a, { feePlans: [] }, String).map((n) => n.text); };
  assert.match(of('trade', 3)[0]!, /^3 段的明細不齊，沒算進勝率/);
  assert.deepEqual([of('trade', 0), of('all', 3)], [[], []]);
});

test('AC-T-14 沒算進曲線的：每一種原因都寫之後會不會自己好、為什麼；同一種的合成一行，多的在前面', () => {
  assert.deepEqual(Object.keys(LATER).sort(), Object.keys(REASONS).sort());
  for (const [reason, text] of Object.entries(LATER)) assert.match(text, /^(會自己好|可能會自己好|不會自己好)：.{8,}。$/, reason);
  assert.deepEqual(coarseReasons([{ reason: 'noPrice' }, { reason: 'badDay' }, { reason: 'priceFar' }, { reason: 'badDay' }]), [{ reason: 'badDay', count: 2 }, { reason: 'noPrice', count: 1 }, { reason: 'priceFar', count: 1 }]);
});

test('長期持有的合計：落在各檔的中間；賣掉大半也不會變成好幾倍；有一檔算不出來就不寫', () => {
  type Long = Parameters<typeof longTotal>[0][number];
  const row = (pnl: number, most: number, cost = most) => ({ pnl, cost, rate: { value: pnl / most } }) as Long;
  const total = (...rows: Long[]) => { const v = longTotal(rows).value; return v === null ? null : Math.round(v * 1e6) / 1e6; };
  // 兩檔各投入過 1,000,000、賺 100,000，賣到只剩 100,000 的成本
  assert.equal(total(row(100_000, 1_000_000, 100_000), row(100_000, 1_000_000, 100_000)), 0.1);
  assert.equal(total(row(300, 1000), row(-100, 3000)), 0.05);
  assert.equal(total(row(300, 1000)), 0.3);
  assert.equal(total(row(0, 1000), row(200, 1000)), 0.1);
  // 報酬率很接近 0、又賣到剩一點：不會拿剩下的成本去除
  assert.equal(total(row(900, 1_000_000, 1000), row(800, 1_000_000, 1000)), 0.00085);
  assert.ok(total(row(1, 1_000_000, 10), row(5000, 50_000))! <= 0.1);
  assert.equal(total(row(5, 10), { pnl: 1, cost: 1, rate: { value: null, why: 'none' } } as Long), null);
  assert.equal(total(), null);
});

test('每月的單位：大的寫萬元；金額小的寫元，不會整片都是 0.0；遮住時都是圓點', () => {
  const [open, masked] = [wordsOf({ masked: () => false }), wordsOf({ masked: () => true })];
  assert.deepEqual([moneyUnit(open, 250_000).name, moneyUnit(open, 250_000).text(-123_456)], ['萬元', '-12.3']);
  assert.deepEqual([moneyUnit(open, 800).name, moneyUnit(open, 800).text(312)], ['元', '+312']);
  for (const max of [800, 250_000]) assert.doesNotMatch(moneyUnit(masked, max).text(312), /\d/);
});

test('座標軸：整齊的刻度都在範圍裡；時間軸越長寫得越疏', () => {
  assert.deepEqual(ticks(-0.032, 0.09, 5), [-0.025, 0, 0.025, 0.05, 0.075]);
  assert.deepEqual(ticks(5, 5), [5]);
  const days = (years: number) => Array.from({ length: years * 365 }, (_, i) => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10));
  assert.deepEqual(timeTicks(days(1)).map((t) => t.text).slice(0, 3), ['1月', '2月', '3月']);
  assert.deepEqual(timeTicks(days(2)).map((t) => t.text).slice(0, 5), ['2024', '4月', '7月', '10月', '2025']);
  assert.deepEqual(timeTicks(days(5)).map((t) => t.text), ['2024', '2025', '2026', '2027', '2028']);
  assert.equal(timeTicks(['2026-01-20', '2026-02-02'])[0]!.text, '2月', '不是從月初開始的第一格不寫');
});

test('格子的深淺：幅度越大越濃，最小的也看得出顏色，超過最大的不會更濃', () => {
  assert.deepEqual([0, 0.5, 1, 3].map(strength), [18, 54, 90, 90]);
});

test('線右邊的字不疊在一起，也不超出下緣；順序照給的', () => {
  const at = spread([100, 98, 40], 18, 110);
  assert.deepEqual(at.map(Math.round), [110, 92, 40]);
});

test('成本線上下的填色：換邊的地方兩段接在一起，沒有值的地方斷開', () => {
  assert.deepEqual(bands([[1, 2, 0, null, 3], [1, 1, 1, 1, 1]]), [{ from: 0, to: 2, up: true }, { from: 2, to: 2, up: false }, { from: 4, to: 4, up: true }]);
});

test('AC-T-14 說明：每一個都有白話；沒有答案時不寫你的數字；程式裡用到的名稱都在表裡', () => {
  const empty = { value: null, why: 'few' as const };
  const a = { report: { returns: { total: empty, market: empty, sharpe: empty, beta: empty }, drawdown: { max: empty }, episodes: { list: [], stats: { winRate: empty, payoff: empty, profitFactor: empty, expectancyRate: empty } }, costs: { ofGross: empty, turnover: empty } } } as unknown as AnalysisReport;
  for (const [name, t] of Object.entries(TERMS)) {
    assert.ok(t.plain.length >= 8 && t.plain.endsWith('。'), name);
    if (t.yours) assert.equal(t.yours(a), undefined, name);
  }
  const dir = new URL('../src/', import.meta.url);
  const used = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).flatMap((f) => [...readFileSync(new URL(f, dir), 'utf8').matchAll(/term(?:\(|: )'([^']+)'/g)].map((m) => m[1]!));
  assert.ok(used.length > 40);
  for (const name of used) assert.ok(name in TERMS, name);
});
