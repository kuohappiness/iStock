// 送給裝置的交易分析（docs/tasks/trade-analysis.md 3.10、第 3 段第 3 個 PR）：六種查詢回什麼、換了新的一份怎麼說、存設定。帳務全部是編的。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { TradingFacts, UserEdit } from '@istock/accounting';
import { ANALYSIS_MAX_EPISODES, ANALYSIS_MAX_PATHS } from '@istock/model';
import type { AnalysisKind, AnalysisQueries, AnalysisReply, AnalysisReport, AnalysisState } from '@istock/model';
import { analyze } from '@istock/trade-analysis';
import type { Analysis } from '@istock/trade-analysis';
import { makeSample } from '../../../packages/trade-analysis/src/sample.ts';
import { createAnswers, REPLY_MAX_BYTES } from '../src/analysis/answers.ts';
import { startCalculator } from '../src/analysis/calculator.ts';
import type { Calculator } from '../src/analysis/calculator.ts';
import { restWhenIdle } from '../src/analysis/resting.ts';
import type { AnalysisReply as Computed } from '../src/analysis/worker.ts';
import { marketWriter } from '../src/storage/market-db.ts';
import { barOf, books, booksOf, LAST, market, pricesOf, service, settings, watch } from './support/analysis-kit.ts';

const read = <K extends AnalysisKind>(text: string) => JSON.parse(text) as AnalysisReply<K>;
const value = <K extends AnalysisKind>(text: string): AnalysisQueries[K]['value'] => { const reply = read<K>(text); assert.ok(reply.ok, text.slice(0, 200)); return reply.value; };
const code = (text: string) => { const reply = read(text); return reply.ok ? 'ok' : reply.code; };

function answersOf(analysis: Analysis, over: { max?: number; bytes?: number; marks?: ReadonlyMap<string, 'long' | 'trade'> } = {}) {
  const { answer, hasDividend } = createAnswers(analysis, { marks: over.marks ?? new Map() }, { 'TWSE:000001': '虛構一' }, { episodes: over.max ?? ANALYSIS_MAX_EPISODES, bytes: over.bytes ?? REPLY_MAX_BYTES });
  return { ask: <K extends AnalysisKind>(kind: K, ask: AnalysisQueries[K]['ask']) => value<K>(answer({ ...ask, kind })), answer, hasDividend };
}

test('六種查詢：和計算套件算的一樣，照規定的位數四捨五入；找不到的回 null 或不在裡面', () => {
  const { input } = makeSample({ seed: 3 });
  const marks = new Map([[input.realized[0]!.instrument, 'long' as const]]);
  const analysis = analyze({ ...input, marks });
  const { ask, hasDividend } = answersOf(analysis, { marks });
  const [from, to] = [input.days[100]!, input.days[300]!] as never[];
  for (const selection of ['all', 'trade', 'long'] as const) {
    const got = ask('report', { selection, from: from!, to: to! });
    const want = analysis.report({ selection, from: from!, to: to! });
    assert.deepEqual([got.report.from, got.report.to, got.report.selection, got.omitted], [want.from, want.to, selection, 0]);
    assert.deepEqual(got.report.episodes.list.map((e) => [e.id, e.trips]), want.episodes.list.map((e) => [e.id, e.trips.length]));
    assert.deepEqual(got.spans.map((s) => s.id), analysis.spans({ selection, from: from!, to: to! }).map((s) => s.id));
    assert.ok(Math.abs(got.report.totals.pnl - want.totals.pnl) <= 0.005);
    assert.equal(got.drawdown.length, got.report.curve.days.length);
    assert.ok(Math.abs(Math.min(...got.drawdown.map((d) => d ?? 0)) + (want.drawdown.max.value ?? 0)) < 1e-5);
    assert.deepEqual([got.marks, got.names], [Object.fromEntries(marks), { 'TWSE:000001': '虛構一' }]);
  }
  // 每一個數字的位數：金額到分，其他到第 6 位。
  const walk = (v: unknown, key: string, path: string): void => {
    if (typeof v === 'number') { const text = String(v).split('.')[1] ?? ''; assert.ok(text.length <= (['pnl', 'costs', 'invested', 'mfe', 'fee', 'value', 'amount'].includes(key) ? 2 : 6), `${path} 是 ${v}`); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, key, `${path}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, Object.keys(v).length === 1 && k === 'value' ? 'rate' : k, `${path}.${k}`);
  };
  const all = ask('report', { selection: 'all' });
  walk(all, '', 'report');
  assert.ok(all.report.returns.total.value !== null && String(all.report.returns.total.value).split('.')[1]!.length > 2, '比率不能只剩兩位');

  const { list } = all.report.episodes;
  const [e] = list;
  const detail = ask('episode', { id: e!.id })!;
  walk(detail, '', 'episode');
  assert.deepEqual(detail.trades.map((x) => [x.day, x.side, x.quantity]), analysis.episode(e!.id)!.trades.map((x) => [x.day, x.side, x.quantity]));
  assert.equal(ask('episode', { id: 999_999 }), null);
  // 只給算得出勝負的那幾段；還抱著的、長期持有的不在裡面。
  const held = all.spans.map((s) => s.id);
  const ids = [...list.map((x) => x.id), ...held, 999_999].slice(0, ANALYSIS_MAX_PATHS);
  const paths = ask('paths', { ids });
  assert.deepEqual(Object.keys(paths).map(Number).sort((a, b) => a - b), list.map((x) => x.id).sort((a, b) => a - b));
  assert.deepEqual(paths[e!.id], analysis.path(e!.id)!.map((x) => Math.round(x * 1e4) / 1e4 + 0));
  const after = ask('afterPaths', { ids });
  const longs = list.filter((x) => analysis.afterPath(x.id) !== null);
  assert.ok(longs.length > 5 && longs.length < list.length + 1);
  assert.deepEqual(Object.keys(after).length, longs.length);
  assert.equal(after[longs[0]!.id]!.own.length, analysis.afterPath(longs[0]!.id)!.own.length);
  assert.deepEqual(ask('priceChart', { instrument: e!.instrument })!.days, analysis.priceChart(e!.instrument)!.days);
  assert.equal(ask('priceChart', { instrument: 'TWSE:000099' as never }), null);
  assert.deepEqual(ask('stopLoss', { limit: 0.1, from: from!, to: to! }).count, analysis.stopLoss(0.1, { from: from!, to: to! }).count);
  const row = analysis.report().dividends[0]!;
  assert.deepEqual([hasDividend(row.account, row.instrument, row.day), hasDividend(row.account, row.instrument, input.days[0]!), hasDividend('other', row.instrument, row.day), hasDividend(row.account, 'TWSE:000099', row.day)], [true, false, false, false]);
});

test('寫法不對的回 badQuery，不是空的也不是算錯；算的時候出錯、太大的回 failed', () => {
  const { input } = makeSample({ seed: 3, days: 120 });
  const analysis = analyze(input);
  const { answer } = answersOf(analysis);
  const bad: unknown[] = [
    null, 5, 'report', [], {}, { kind: 'nope' }, { kind: 'constructor' }, { kind: 'toString' }, { kind: 'report' }, { kind: 'report', selection: 'x' }, { kind: 'report', selection: 'all', from: '2026-1-1' }, { kind: 'report', selection: 'all', to: '2026-02-30' },
    { kind: 'report', selection: 'all', from: '2025-02-02', to: '2025-02-01' }, { kind: 'report', selection: 'all', from: 5 }, { kind: 'report', selection: 'all', from: null }, { kind: 'episode' }, { kind: 'episode', id: '1' }, { kind: 'episode', id: 1.5 },
    { kind: 'paths' }, { kind: 'paths', ids: [1.5] }, { kind: 'paths', ids: ['1'] }, { kind: 'paths', ids: Array.from({ length: ANALYSIS_MAX_PATHS + 1 }, (_, i) => i) }, { kind: 'afterPaths', ids: 3 },
    { kind: 'priceChart' }, { kind: 'priceChart', instrument: 5 }, { kind: 'stopLoss' }, { kind: 'stopLoss', limit: 0 }, { kind: 'stopLoss', limit: 1.01 }, { kind: 'stopLoss', limit: '0.1' }, { kind: 'stopLoss', limit: 0.1, from: 'x' },
  ];
  for (const query of bad) assert.equal(code(answer(query)), 'badQuery', JSON.stringify(query)?.slice(0, 80));
  assert.equal(code(answer({ kind: 'stopLoss', limit: 1 })), 'ok');
  assert.equal(code(answer({ kind: 'paths', ids: Array.from({ length: ANALYSIS_MAX_PATHS }, (_, i) => i) })), 'ok');
  // 期間裡沒有交易日：空的報表，不是錯。
  const none = value<'report'>(answer({ kind: 'report', selection: 'all', from: '2020-01-01', to: '2020-01-05' }));
  assert.deepEqual([none.report.from, none.spans, none.drawdown, none.omitted], [null, [], [], 0]);
  // NaN 在 JSON 會變成 null，看起來像沒有。
  assert.equal(code(answersOf({ ...analysis, stopLoss: () => ({ count: Number.NaN }) as never }).answer({ kind: 'stopLoss', limit: 0.1 })), 'failed');
  assert.equal(code(answersOf({ ...analysis, episode: () => { throw new Error('x'); } }).answer({ kind: 'episode', id: 1 })), 'failed');
  const huge = { ...analysis, priceChart: () => ({ days: Array.from({ length: 400_000 }, () => '2025-01-01'), price: [], averageCost: [], trades: [] }) };
  assert.equal(code(answersOf(huge).answer({ kind: 'priceChart', instrument: 'x' })), 'failed', '大到會把連線撐斷的不送');
});

test('段太多時只列最近結束的，還抱著的算最近；少列幾段寫出來，合計照全部的算', () => {
  const { input } = makeSample({ seed: 3 });
  const analysis = analyze(input);
  const all = answersOf(analysis).ask('report', { selection: 'all' });
  const every = [...all.report.episodes.list, ...all.spans];
  const max = Math.floor(every.length / 2);
  const some = answersOf(analysis, { max }).ask('report', { selection: 'all' });
  const kept = [...some.report.episodes.list, ...some.spans];
  assert.deepEqual([kept.length, some.omitted], [max, every.length - max]);
  const ids = new Set(kept.map((e) => e.id));
  const end = (e: { close: string | null }) => e.close ?? '9999';
  const oldest = kept.map(end).sort()[0]!;
  assert.ok(every.filter((e) => !ids.has(e.id)).every((e) => end(e) <= oldest));
  assert.ok(all.spans.filter((s) => s.close === null).every((s) => ids.has(s.id)));
  assert.deepEqual([some.report.totals, some.report.episodes.stats, some.report.episodes.open], [all.report.totals, all.report.episodes.stats, all.report.episodes.open]);
  assert.equal(answersOf(analysis, { max: every.length }).ask('report', { selection: 'all' }).omitted, 0);
  // 段數沒超過、一則太大的：少列幾段再送，不是整頁沒有；少到沒得少才說算不成。
  const size = Buffer.byteLength(answersOf(analysis).answer({ kind: 'report', selection: 'all' }));
  const none = Buffer.byteLength(answersOf(analysis, { max: 0 }).answer({ kind: 'report', selection: 'all' }));
  const bytes = Math.floor((size + none) / 2);
  const text = answersOf(analysis, { bytes }).answer({ kind: 'report', selection: 'all' });
  const fits = value<'report'>(text);
  assert.ok(Buffer.byteLength(text) <= bytes && fits.omitted > 0 && fits.omitted < every.length);
  assert.equal(fits.report.episodes.list.length + fits.spans.length + fits.omitted, every.length);
  assert.equal(code(answersOf(analysis, { bytes: 1000 }).answer({ kind: 'report', selection: 'all' })), 'failed');
});

/** 等到條件成立。 */
const until = async (ok: () => boolean, what: string) => { const end = Date.now() + 20_000; while (!ok()) { if (Date.now() > end) throw new Error(`等不到：${what}`); await new Promise((r) => setTimeout(r, 5)); } };
/** 真的服務，帳務由測試給；記下每一次送給裝置的狀態。watched：有一台開著那一頁，看到有新的就問。 */
function live(t: TestContext, dataDir: string, stored = settings(), over: Parameters<typeof booksOf>[1] = {}, more: Parameters<typeof service>[4] = {}, watched = true) {
  const source = booksOf(undefined, over);
  const s = service(t, dataDir, undefined, stored, { source, ...more });
  const states: (AnalysisState | null)[] = [];
  s.analysis.onChange((state) => { states.push(state); });
  if (watched) watch(s.analysis);
  // 沒有變的不送。
  t.after(() => { for (const [i, state] of states.entries()) if (i) assert.notDeepEqual(state, states[i - 1], '同樣的狀態送了兩次'); });
  const settled = async () => { await until(() => { const now = s.analysis.state(); return now?.computing === false && !now.outdated; }, '算完'); return s.analysis.state()!; };
  const ask = async <K extends AnalysisKind>(kind: K, query: AnalysisQueries[K]['ask'], revision = s.analysis.state()?.revision) => s.analysis.query(revision, { ...query, kind });
  return { ...s, source, states, settled, ask };
}

test('有人在看：帳務讀好了就算、算好送新的一份；同一份不重算；換了新的：先送新的狀態，問舊的那一份才回 stale；刪掉了送 null', async (t) => {
  const facts = await books();
  const s = live(t, market(t, pricesOf(facts)));
  assert.equal(s.analysis.state(), null);
  assert.equal(code(await s.ask('report', { selection: 'all' })), 'notReady');
  s.source.give(facts);
  assert.deepEqual([s.states[0]!.outdated, s.states[0]!.revision, s.states[0]!.accounts], [true, null, [{ accountRef: 'sample-1', broker: '永豐', at: facts.accounts[0]!.at }]]);
  const first = await s.settled();
  assert.deepEqual([first.through, first.problem, first.dividendsThrough, first.feePlans], [LAST, undefined, LAST, facts.feePlans]);
  const report = value<'report'>(await s.ask('report', { selection: 'all' })) as AnalysisReport;
  assert.equal(first.since, report.report.curve.days[0]);
  assert.ok(report.report.episodes.list.length > 20 && report.report.episodes.list.every((e) => report.names[e.instrument as keyof typeof report.names]));
  assert.deepEqual(s.states.map((x) => [x!.outdated ?? false, x!.computing, x!.revision === null]), [[true, false, true], [false, true, true], [false, true, false], [false, false, false]]);
  // 一樣的內容再讀一次：不重算。
  s.source.give(facts);
  assert.equal(s.analysis.state()!.computing, false);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.analysis.state()!.revision, first.revision);
  assert.equal(s.logs.filter((l) => l.includes('analysis.done')).length, 1);
  assert.equal(code(await s.ask('report', { selection: 'all' }, 'other')), 'stale');

  // 換了新的一份：等著的那幾則在新的狀態送出之後才回 stale。
  const seen = s.states.length;
  s.source.give({ ...facts, feePlans: [{ account: 'sample-1', from: '2024-01-01', discount: 0.5, minFee: 1, basis: 'auto' }] });
  assert.deepEqual([s.analysis.state()!.revision, s.analysis.state()!.computing, s.analysis.state()!.feePlans.length], [first.revision, true, 1], '算好以前上一份照樣查得到');
  assert.equal(code(await s.ask('report', { selection: 'trade' })), 'ok');
  let stale: { code: string; revision: string | null } | undefined;
  const flood = async () => { while (!stale) { const got = code(await s.ask('report', { selection: 'all' }, first.revision)); if (got !== 'ok') stale = { code: got, revision: s.states.at(-1)!.revision }; } };
  await flood();
  assert.equal(stale!.code, 'stale');
  assert.ok(stale!.revision !== null && stale!.revision !== first.revision, '回 stale 的時候，新的已經送出去了');
  assert.ok(s.states.length > seen);
  await s.settled();
  // 算到一半又換了：算完再算一次，最後是最新的那一份。
  const mark = (value: 'long' | 'trade') => s.source.give({ ...facts, marks: [{ instrument: facts.openLots[0]!.instrument, mark: value }] });
  mark('long');
  await new Promise((r) => setTimeout(r, 50));
  mark('trade');
  const during = s.analysis.state()!;
  assert.deepEqual([during.computing, during.outdated], [true, undefined], '算完才說又有新的');
  assert.equal(code(await s.ask('report', { selection: 'all' }, during.revision)), 'ok', '算的時候又有新的：上一份還是答得出來');
  await s.settled();
  assert.deepEqual(Object.values(value<'report'>(await s.ask('report', { selection: 'all' })).marks), ['trade']);
  stale = { code: '', revision: s.analysis.state()!.revision };

  s.source.give(undefined);
  assert.deepEqual([s.analysis.state(), s.states.at(-1)], [null, null]);
  assert.equal(code(await s.ask('report', { selection: 'all' }, stale!.revision)), 'notReady');
  s.source.set({ books: undefined });
  assert.equal(s.analysis.state(), null, '有金鑰、還沒有帳務的也是');
  assert.doesNotMatch(s.logs.join(), /120\d|TWSE|TPEX|sample-1/);
});

test('沒有人在看就不算：帳務、行情怎麼變都只說有新的；有人問才算一次最新的，連沒算過的第一次也是', async (t) => {
  const facts = await books();
  const early = facts.covered.filter((c) => c.what === 'positions' && c.state === 'ok').map((c) => c.day).sort().at(-4)!;
  const stored = settings(early);
  const plan = { account: 'sample-1', from: '2024-01-01', discount: 0.5, minFee: 1, basis: 'auto' as const };
  const marked = (mark: 'long' | 'trade') => ({ ...facts, marks: [{ instrument: facts.openLots[0]!.instrument, mark }] });
  const s = live(t, market(t, pricesOf(facts)), stored, { write: async () => { s.source.give({ ...marked('long'), feePlans: [plan] }); return 'ok'; } }, { pollMs: 20, idleMs: 20 }, false);
  const counted = () => s.logs.filter((l) => l.includes('analysis.done')).length;
  const quiet = async (what: string, done: number) => { await new Promise((r) => setTimeout(r, 200)); assert.deepEqual([counted(), s.analysis.state()!.computing, s.analysis.state()!.outdated], [done, false, true], what); };
  s.source.give(facts);
  await quiet('剛開機', 0);
  s.source.give(marked('trade'));
  await quiet('又有新的帳務', 0);
  assert.deepEqual(s.states.map((x) => [x!.revision, x!.outdated]), [[null, true]], '一直都是有新的，不重複送');
  // 好幾則一起問：只算一次，revision 已經換了，請它重問。
  assert.deepEqual((await Promise.all([s.ask('report', { selection: 'all' }, null), s.ask('report', { selection: 'long' }, null)])).map(code), ['stale', 'stale']);
  const first = s.analysis.state()!;
  assert.deepEqual([counted(), first.outdated, first.computing, first.through], [1, undefined, false, early]);
  assert.deepEqual(Object.values(value<'report'>(await s.ask('report', { selection: 'all' })).marks), ['trade']);
  assert.equal(code(await s.ask('report', { selection: 'all' }, null)), 'stale');

  // 放掉之後帳務、行情都變了：上一份的日子還在，問的時候只照新的算一次，不先把舊的算回來。
  await new Promise((r) => setTimeout(r, 100));
  s.source.give(marked('long'));
  Object.assign(stored, settings());
  await quiet('晚上收集完', 1);
  assert.deepEqual([s.analysis.state()!.revision, s.analysis.state()!.through], [first.revision, early]);
  assert.equal(code(await s.ask('report', { selection: 'all' })), 'stale');
  const second = s.analysis.state()!;
  assert.deepEqual([counted(), second.through, second.outdated, second.revision === first.revision], [2, LAST, undefined, false]);
  assert.deepEqual(Object.values(value<'report'>(await s.ask('report', { selection: 'all' })).marks), ['long']);

  // 只有行情變的也一樣。
  Object.assign(stored, settings(early));
  await until(() => s.analysis.state()!.outdated === true, '看到行情變了');
  await quiet('行情', 2);
  assert.equal(code(await s.ask('report', { selection: 'all' })), 'stale');
  assert.equal(s.analysis.state()!.through, early);
  // 使用者自己改設定：不等他那一頁來問。
  assert.deepEqual(await s.analysis.command({ op: 'feePlans', account: 'sample-1', plans: [] }), { ok: true });
  assert.deepEqual([s.analysis.state()!.computing, s.analysis.state()!.feePlans], [true, [plan]]);
  await s.settled();
  assert.equal(counted(), 4);
  // 剛開始算、還在看行情更新到哪的時候又換了：算的就是新的，不用再算一次。
  s.source.give(facts);
  const asked = s.ask('report', { selection: 'all' });
  s.source.give(marked('trade'));
  void s.ask('report', { selection: 'all' });
  await asked;
  await s.settled();
  assert.deepEqual([counted(), s.analysis.state()!.outdated], [5, undefined]);
  assert.deepEqual(Object.values(value<'report'>(await s.ask('report', { selection: 'all' })).marks), ['trade']);
  // 有新的還沒算就打不開、刪掉：沒有東西要算。
  s.source.give(facts);
  s.source.set({ problem: 'database' });
  assert.deepEqual([s.analysis.state()!.problem, s.analysis.state()!.outdated], ['database', undefined]);
  s.source.give(facts);
  s.source.give(undefined);
  assert.equal(code(await s.ask('report', { selection: 'all' }, null)), 'notReady');
  assert.deepEqual([s.analysis.state(), counted()], [null, 5]);
});

test('有新的時候幾台一起問、存設定、跑 analysis-status，都只開一個執行緒算：不把放掉的那一份叫回來', async (t) => {
  const facts = await books();
  const marked = (mark: 'long' | 'trade' | null) => ({ ...facts, marks: mark ? [{ instrument: facts.openLots[0]!.instrument, mark }] : [] });
  let next = facts;
  const s = live(t, market(t, pricesOf(facts)), settings(), { write: async () => { s.source.give(next); return 'ok'; }, read: async () => { await null; s.source.give(next); await new Promise((r) => setTimeout(r, 50)); } }, { idleMs: 300 });
  for (let i = 0; i < 2; i++) watch(s.analysis);
  let started = 0;
  const count = () => { started++; };
  process.on('worker', count);
  t.after(() => process.off('worker', count));
  const alone = async (what: string, run: () => unknown) => { started = 0; await run(); await s.settled(); await new Promise((r) => setTimeout(r, 30)); assert.equal(started, 1, what); };
  const rest = () => new Promise((r) => setTimeout(r, 500));
  await alone('第一次', () => s.source.give(facts));
  await rest();
  await alone('放掉之後又有新的', () => s.source.give(marked('long')));
  await rest();
  next = marked('trade');
  await alone('放掉之後存設定', () => s.analysis.command({ op: 'mark', instrument: 'TWSE:000001', mark: 'trade' }));
  next = marked('long');
  await alone('開著那一頁跑 analysis-status', () => s.analysis.commands['analysis-status']!({}));
  // 還沒放掉的：不等新的，先照上一份答。
  const old = s.analysis.state()!.revision;
  s.source.give(marked('trade'));
  assert.equal(s.analysis.state()!.computing, true);
  assert.deepEqual(Object.values(value<'report'>(await s.ask('report', { selection: 'all' }, old)).marks), ['long']);
  assert.equal(s.analysis.state()!.computing, true, '還在算就答了');
  await s.settled();
});

test('analysis-status 重讀帳務讀到一半失敗：那時候問的照樣算、照樣有回答', async (t) => {
  const facts = await books();
  let fail = () => {};
  const s = live(t, market(t, pricesOf(facts)), settings(), { read: async () => { await null; s.source.give(facts); await new Promise((_, no) => { fail = () => { no(new Error('讀不到')); }; }); } }, {}, false);
  const status = assert.rejects(Promise.resolve(s.analysis.commands['analysis-status']!({})), /讀不到/);
  await until(() => s.analysis.state()?.outdated === true, '讀到了');
  const asked = s.ask('report', { selection: 'all' }, null);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.analysis.state()!.computing, false, '等它讀完');
  fail();
  await status;
  assert.equal(code(await asked), 'stale');
  assert.equal(code(await s.ask('report', { selection: 'all' })), 'ok');
});

test('正在算的時候改設定：沒有人在看也接著算，不用等誰來問', async (t) => {
  const facts = await books();
  const s = live(t, market(t, pricesOf(facts)), settings(), { write: async () => { s.source.give({ ...facts, marks: [{ instrument: facts.openLots[0]!.instrument, mark: 'long' }] }); return 'ok'; } }, {}, false);
  s.source.give(facts);
  const first = s.ask('report', { selection: 'all' }, null);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await s.analysis.command({ op: 'mark', instrument: 'TWSE:000001', mark: 'long' }), { ok: true });
  assert.equal(s.analysis.state()!.computing, true);
  await first;
  await s.settled();
  assert.deepEqual(Object.values(value<'report'>(await s.ask('report', { selection: 'all' })).marks), ['long']);
  assert.ok(s.states.every((x) => !x!.outdated || x!.revision === null), '沒有先停下來等人問');
});

test('連行情更新到哪都讀不到：寫沒算成，不會因為有人開著就一直重試', async (t) => {
  const facts = await books();
  const s = live(t, market(t, pricesOf(facts)), settings(), {}, { pollMs: 1000, storage: { getSetting: async () => undefined, getMarketMeta: async () => { throw new Error('讀不到'); } } });
  s.source.give(facts);
  assert.equal((await s.settled()).problem, 'failed');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.logs.filter((l) => l.includes('analysis.failed')).length, 1);
});

test('沒有人在看的時候存實收的股利：先照新的算好，才知道有沒有那次股利', async (t) => {
  const facts = await books();
  const s = live(t, market(t, pricesOf(facts)), settings(), {}, {}, false);
  s.source.give(facts);
  const say = (amount: number) => s.analysis.command({ op: 'received', received: { account: 'sample-1', instrument: 'TWSE:000001', day: '2025-03-04', amount } });
  assert.deepEqual(await say(5), { ok: false, code: 'unknownDividend' }, '不是還沒準備好');
  assert.notEqual(s.analysis.state()!.revision, null);
});

test('正在算的時候刪掉：不留、不送算好的；算不成寫 failed、上一份還在；打不開寫 database', async (t) => {
  const facts = await books();
  const dir = market(t, pricesOf(facts));
  const gone = live(t, dir);
  gone.source.give(facts);
  // 等背景的執行緒開始算。
  await new Promise((r) => setTimeout(r, 50));
  gone.source.give(undefined);
  // 馬上又有了別的（重新確認帳戶、刪掉再收集）：算到一半的是舊的，不能送。
  const swapped = live(t, dir);
  swapped.source.give(facts);
  await new Promise((r) => setTimeout(r, 50));
  swapped.source.give(undefined);
  swapped.source.give({ ...facts, marks: [{ instrument: facts.openLots[0]!.instrument, mark: 'long' }] });
  await swapped.settled();
  assert.equal(new Set(swapped.states.flatMap((x) => x?.revision ?? [])).size, 1);
  assert.equal(Object.keys(value<'report'>(await swapped.ask('report', { selection: 'all' })).marks).length, 1);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual([gone.analysis.state(), gone.states.some((x) => x?.revision)], [null, false]);
  assert.equal(code(await gone.analysis.query(null, { kind: 'report', selection: 'all' })), 'notReady');

  const s = live(t, dir, settings(), {}, { pollMs: 20 });
  s.source.give(facts);
  const good = await s.settled();
  s.source.give({ ...facts, realized: [{ ...facts.realized[0]!, lots: 5 as never }] });
  const bad = await s.settled();
  assert.deepEqual([bad.problem, bad.revision], ['failed', good.revision]);
  assert.equal(code(await s.ask('report', { selection: 'all' })), 'ok');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.logs.filter((l) => l.includes('analysis.failed')).length, 1, '資料沒變，不要一直重試');
  s.source.set({ ...s.source.view()!, problem: 'database' });
  assert.deepEqual([s.analysis.state()!.problem, s.analysis.state()!.revision], ['database', good.revision]);
  s.source.give(facts);
  assert.equal((await s.settled()).problem, undefined, '修好了就沒有');
  // 剛重開就打不開：不是沒有帳務。
  const shut = live(t, dir);
  shut.source.set({ problem: 'database' });
  assert.deepEqual(shut.states, [{ revision: null, computing: false, through: null, since: null, dividendsThrough: null, problem: 'database', accounts: [], feePlans: [] }]);
  // 還沒有一天是齊的：有帳務，但沒有算好的一份。
  const early = live(t, dir, settings('2023-12-29'));
  early.source.give(facts);
  const waiting = await early.settled();
  assert.deepEqual([waiting.revision, waiting.problem, waiting.accounts.length], [null, undefined, 1]);
});

test('行情更新到新的一天就重算；一直都一樣的不重算', async (t) => {
  const facts = await books();
  const early = facts.covered.filter((c) => c.what === 'positions' && c.state === 'ok').map((c) => c.day).sort().at(-4)!;
  const stored = settings(early);
  const s = live(t, market(t, pricesOf(facts)), stored, {}, { pollMs: 20 });
  s.source.give(facts);
  assert.equal((await s.settled()).through, early);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.logs.filter((l) => l.includes('analysis.done')).length, 1);
  Object.assign(stored, settings());
  await until(() => s.analysis.state()!.through === LAST, '照新的行情算');
});

test('算好的那一份自己壞掉、一則算太久：等著的回 failed，寫沒算成，之後自己重算', async (t) => {
  const facts = await books();
  const s = live(t, market(t, pricesOf(facts)), settings(), {}, { queryMs: 1, pollMs: 100 });
  s.source.give(facts);
  const first = await s.settled();
  // 機器快時一則 1 毫秒內就答完：一次問很多則、照順序答，最後一則一定等超過。
  const [last] = (await Promise.all(Array.from({ length: 300 }, () => s.ask('report', { selection: 'all' }).then((text) => [code(text), s.states.at(-1)!.problem])))).slice(-1);
  assert.deepEqual(last, ['failed', 'failed'], '先說這一份沒了，才回等著的');
  assert.deepEqual([s.states.at(-1)!.revision, s.states.at(-1)!.problem], [null, 'failed']);
  await until(() => { const now = s.analysis.state()!; return now.revision !== null && now.revision !== first.revision && !now.problem; }, '重算');
  // 關掉之後才問的
  const calculator = startCalculator({ facts: new TextEncoder().encode(JSON.stringify(facts)).buffer as ArrayBuffer, market: '/nowhere', indexes: [], sources: { prices: LAST, actions: LAST, dividends: LAST }, missing: { unread: {}, unknown: {} }, busyTimeoutMs: 1 }, { compute: 60_000, query: 1_000 }, () => assert.fail('沒有算好就不算壞掉'));
  assert.equal((await calculator.ready as { status: { state: string } }).status.state, 'notYet');
  assert.deepEqual([code(await calculator.query({ kind: 'episode', id: 1 })), await calculator.hasDividend('a', 'b', 'c')], ['failed', undefined]);
});

test('一陣子沒人問就把算好的放掉，有人問再用同一份算一次：revision 不變、答得一樣；正在回答、正在再算的時候不放', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [];
  const ok = (market: string): Computed => ({ ok: true, status: { state: 'ok', sources: { prices: LAST, actions: LAST, dividends: LAST }, through: LAST, since: '2025-01-02' }, market });
  const on = { dead: (code: string) => { log.push(`dead ${code}`); }, moved: (_: Calculator, reply: Computed & { ok: true }) => { log.push(`moved ${reply.market}`); } };
  let answer: ((text: string) => void) | undefined;
  /** 第幾份、算出來的是什麼；答的時候要等測試給。 */
  const fake = (n: number, ready: Promise<Computed>): Calculator => {
    let gone = false;
    return {
      ready, query: () => { log.push(`ask ${n}`); return gone ? Promise.resolve('gone') : new Promise((resolve) => { answer = resolve; }); },
      hasDividend: async () => !gone, stop: async () => { gone = true; log.push(`stop ${n}`); },
    };
  };
  const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  let give: (reply: Computed) => void = () => {};
  let n = 1;
  // 從來沒人問的也放掉。
  const unasked = restWhenIdle(fake(0, Promise.resolve(ok('a'))), (): Calculator => { throw new Error('沒人問就不用再算'); }, 1000, on);
  t.mock.timers.tick(999);
  assert.equal(log.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(log.splice(0), ['stop 0']);
  await unasked.stop();
  const kept = restWhenIdle(fake(1, Promise.resolve(ok('a'))), () => { log.push(`start ${++n}`); return fake(n, new Promise((resolve) => { give = resolve; })); }, 1000, on);
  // 正在答：不放；答完才開始數。
  t.mock.timers.tick(900);
  const slow = kept.query({});
  await tick();
  t.mock.timers.tick(5000);
  assert.deepEqual(log.splice(0), ['ask 1']);
  answer!('a');
  assert.equal(await slow, 'a');
  t.mock.timers.tick(900);
  assert.equal(await kept.hasDividend('a', 'b', 'c'), true, '問有沒有除息也算有人問');
  t.mock.timers.tick(900);
  assert.equal(log.length, 0);
  t.mock.timers.tick(100);
  assert.deepEqual(log.splice(0), ['stop 1']);
  // 兩則一起問：只再算一次，算好以前不問它、也不放。
  const two = [kept.query({}), kept.hasDividend('a', 'b', 'c')] as const;
  await tick();
  t.mock.timers.tick(5000);
  assert.deepEqual(log.splice(0), ['start 2']);
  give(ok('a'));
  assert.equal(await two[1], true);
  t.mock.timers.tick(5000);
  assert.deepEqual(log.splice(0), ['ask 2'], '還有一則沒答完');
  answer!('b');
  assert.equal(await two[0], 'b');
  t.mock.timers.tick(1000);
  assert.deepEqual(log.splice(0), ['stop 2']);
  // 再算不成：先說壞了才答。
  for (const [reply, code] of [[{ ok: false, code: 'timeout' }, 'timeout'], [{ ok: true, status: { state: 'notYet', sources: { prices: null, actions: null, dividends: null } } }, 'notYet']] as const) {
    const asked = kept.query({});
    await tick();
    give(reply);
    await tick();
    assert.deepEqual(log.splice(0), [`start ${n}`, `dead ${code}`, `ask ${n}`]);
    answer!('failed');
    assert.equal(await asked, 'failed');
    t.mock.timers.tick(1000);
    assert.deepEqual(log.splice(0), [`stop ${n}`]);
  }
  // 再算的時候整份換掉了：不說壞掉。
  const late = kept.query({});
  await tick();
  await kept.stop();
  give({ ok: false, code: 'exited' });
  assert.equal(await late, 'gone');
  t.mock.timers.tick(5000);
  assert.deepEqual(log.splice(0), [`start ${n}`, `stop ${n}`, `ask ${n}`], '換掉之後不再數時間');

  // 再算出來行情不一樣：交出去、不問它也不關它，等著的回 stale；之後不再用這一個。
  const old = restWhenIdle(fake(0, Promise.resolve(ok('a'))), () => { log.push(`start ${++n}`); return fake(n, Promise.resolve(ok('b'))); }, 1000, on);
  t.mock.timers.tick(1000);
  assert.deepEqual([code(await old.query({})), await old.hasDividend('a', 'b', 'c')], ['stale', undefined]);
  t.mock.timers.tick(5000);
  await old.stop();
  assert.deepEqual(log.splice(0), ['stop 0', `start ${n}`, 'moved b']);
});

test('放掉之後再問：真的執行緒再算一次，答得和原本一樣，裝置那邊什麼都沒變；換了新的帳務照樣重算', async (t) => {
  const facts = await books();
  const s = live(t, market(t, pricesOf(facts)), settings(), {}, { idleMs: 20 });
  s.source.give(facts);
  const first = await s.settled();
  const threads = () => process.getActiveResourcesInfo().filter((name) => name === 'MessagePort' || name === 'Worker').length;
  const report = await s.ask('report', { selection: 'all' });
  const busy = threads();
  await until(() => threads() < busy, '放掉');
  const told = s.states.length;
  assert.equal(await s.ask('report', { selection: 'all' }), report);
  assert.deepEqual([s.states.length, s.analysis.state()!.revision, s.logs.filter((l) => l.includes('died'))], [told, first.revision, []]);
  await until(() => threads() < busy, '又放掉');
  s.source.give({ ...facts, marks: [{ instrument: facts.openLots[0]!.instrument, mark: 'long' }] });
  await until(() => { const now = s.analysis.state()!; return !now.computing && now.revision !== first.revision; }, '重算');
  assert.equal(code(await s.analysis.query(first.revision, { kind: 'report', selection: 'all' })), 'stale');
});

test('放掉之後行情往回補過：再算出來的是新的一份，換 revision、先送狀態才回 stale，不寫沒算成', async (t) => {
  const facts = await books();
  const prices = pricesOf(facts);
  const id = facts.openLots[0]!.instrument;
  const day = prices.filter((r) => r[0] === id && r[1] > facts.openLots[0]!.openDay)[3]![1];
  const dir = market(t, prices.filter((r) => r[0] !== id || r[1] !== day));
  const s = live(t, dir, settings(), {}, { idleMs: 20 });
  s.source.give(facts);
  const first = await s.settled();
  const threads = () => process.getActiveResourcesInfo().filter((name) => name === 'MessagePort' || name === 'Worker').length;
  await s.ask('report', { selection: 'all' });
  const busy = threads();
  await until(() => threads() < busy, '放掉');
  const db = new DatabaseSync(join(dir, 'market.sqlite'));
  marketWriter(db).writeBars([{ table: 'bar', bar: barOf([id, day, 12_345]) }]);
  db.close();
  const told = s.states.length;
  assert.equal(code(await s.ask('report', { selection: 'all' })), 'stale');
  const now = s.states.at(-1)!;
  assert.deepEqual([s.states.length, now.problem, now.computing, now.revision !== null && now.revision !== first.revision], [told + 1, undefined, false, true]);
  assert.equal(code(await s.ask('report', { selection: 'all' })), 'ok', '新的那一份答得出來');
  await until(() => threads() < busy, '新的也會放掉');
  assert.equal(code(await s.ask('report', { selection: 'all' })), 'ok');
  assert.equal(s.states.length, told + 1);
});

test('存設定：換成帳務那邊的一次修改；寫法不對的、對不到股利的不送過去；寫不進去回 internal', async (t) => {
  const facts = await books();
  const edits: UserEdit[] = [];
  let answer: () => Promise<'ok' | 'unknownInstrument' | 'unknownAccount'> = async () => 'ok';
  const s = live(t, market(t, pricesOf(facts)), settings(), { write: async (edit) => { edits.push(edit); return answer(); } });
  const received = { account: 'sample-1', instrument: 'TWSE:000001', day: '2025-03-04', amount: 12.5 };
  const say = (command: unknown) => s.analysis.command(command);
  assert.deepEqual(await say({ op: 'received', received }), { ok: false, code: 'notReady' }, '還沒算好，不知道有沒有那次股利');
  s.source.give(facts);
  await s.settled();
  assert.deepEqual(await say({ op: 'received', received }), { ok: false, code: 'unknownDividend' });
  assert.deepEqual(edits, []);
  assert.deepEqual(await say({ op: 'mark', instrument: 'TWSE:000001', mark: 'long', extra: 1 }), { ok: true });
  assert.deepEqual(await say({ op: 'removeReceived', received: { ...received, amount: undefined } }), { ok: true }, '拿掉的不用對得到股利');
  assert.deepEqual(await say({ op: 'feePlans', account: 'sample-1', plans: [{ from: '2025-01-01', discount: 0.6, minFee: 1, basis: 'auto', account: 'x' }] }), { ok: true });
  assert.deepEqual(edits, [
    { op: 'mark', instrument: 'TWSE:000001', mark: 'long' }, { op: 'received', account: 'sample-1', instrument: 'TWSE:000001', exDay: '2025-03-04', amount: null },
    { op: 'feePlans', account: 'sample-1', plans: [{ from: '2025-01-01', discount: 0.6, minFee: 1, basis: 'auto' }] },
  ]);
  const plan = { from: '2025-01-01', discount: 0.6, minFee: 1, basis: 'auto' };
  const plans = (...list: unknown[]) => ({ op: 'feePlans', account: 'sample-1', plans: list });
  for (const bad of [null, 5, {}, { op: 'x' }, { op: 'mark' }, { op: 'mark', instrument: 'TWSE:000001' }, { op: 'mark', instrument: ['TWSE:000001'], mark: 'long' }, { op: 'mark', instrument: 'TWSE:000001', mark: 'x' }, { op: 'received' }, { op: 'received', received: { ...received, amount: -1 } },
    { op: 'received', received: { ...received, amount: null } }, { op: 'received', received: { ...received, amount: '5' } }, { op: 'received', received: { ...received, day: 'x' } }, { op: 'removeReceived', received: { ...received, account: 5 } },
    plans(plan, plan), plans({ ...plan, discount: 0 }), plans({ ...plan, discount: 1.1 }), plans({ ...plan, discount: null }), plans({ ...plan, minFee: -1 }), plans({ ...plan, basis: 'x' }), plans({ ...plan, from: '2025-13-01' }), plans(null), { op: 'feePlans', account: 'sample-1' }]) {
    assert.deepEqual(await say(bad), { ok: false, code: 'badCommand' }, JSON.stringify(bad));
  }
  assert.equal(edits.length, 3);
  answer = async () => 'unknownInstrument';
  assert.deepEqual(await say({ op: 'mark', instrument: 'TWSE:000099', mark: null }), { ok: false, code: 'unknownInstrument' });
  answer = async () => { throw new Error('TWSE:000001 寫不進去'); };
  assert.deepEqual(await say({ op: 'mark', instrument: 'TWSE:000001', mark: null }), { ok: false, code: 'internal' });
  assert.doesNotMatch(s.logs.join(), /0000\d|sample-1/);
});

test('標記寫的時候還找不到市場的，之後找到了就跟著過去', async (t) => {
  const facts: TradingFacts = await books();
  const id = facts.openLots[0]!.instrument;
  const s = live(t, market(t, pricesOf(facts)));
  s.source.give({ ...facts, marks: [{ instrument: `UNKNOWN:${id.slice(5)}`, mark: 'long' }, { instrument: 'UNKNOWN:000099', mark: 'long' }] });
  await s.settled();
  assert.deepEqual(value<'report'>(await s.ask('report', { selection: 'long' })).marks, { [id]: 'long', 'UNKNOWN:000099': 'long' });
});

test('設定一件一件照到的先後存；正在存的時候關機，不會卡住', async (t) => {
  const facts = await books();
  const log: string[] = [];
  const s = live(t, market(t, pricesOf(facts)), settings(), { write: async (edit) => {
    const name = edit.op === 'mark' ? String(edit.mark) : edit.op;
    log.push(`${name} 開始`);
    if (name === 'long') await new Promise((r) => setTimeout(r, 50));
    log.push(`${name} 好了`);
    if (name === 'trade') throw new Error('寫不進去');
    return 'ok';
  } });
  s.source.give(facts);
  await s.settled();
  const mark = (value: 'long' | 'trade' | null) => s.analysis.command({ op: 'mark', instrument: 'TWSE:000001', mark: value });
  const got = await Promise.all([mark('long'), mark('trade'), mark(null)]);
  assert.deepEqual(log, ['long 開始', 'long 好了', 'trade 開始', 'trade 好了', 'null 開始', 'null 好了']);
  assert.deepEqual(got.map((x) => x.ok), [true, false, true], '前一件存不進去，後面的照存');
  const late = s.analysis.command({ op: 'received', received: { account: 'sample-1', instrument: 'TWSE:000001', day: '2025-03-04', amount: 5 } });
  await s.analysis.close();
  assert.deepEqual(await late, { ok: false, code: 'notReady' });
});
