// 上一個正規盤那天的漲跌（src/outside-hours.ts）。預期值都是寫死的。2026-12-24（四）提早收盤、12-25 休市，下一個交易日是 12-28（一）。
import '../../../apps/server/src/markets.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId, Quote, StaleListener } from '@istock/sdk';
import { createLastSession, formatPointed, lastSessionChange, nameAndCode, shownDecimals, sideName, titleName } from '../src/index.ts';

const SPY = 'US:SPY' as InstrumentId;
const bar = (tradingDay: string, close: number) => ({ tradingDay, close });
const q = (tradingDay: string | undefined, referencePrice: number) => ({ instrument: SPY, referencePrice, ...(tradingDay === undefined ? {} : { tradingDay }) });

const diff = (...args: Parameters<typeof lastSessionChange>) => lastSessionChange(...args)?.diff;

test('最近兩根日 K 要剛好是前兩個交易日；沒有歷史來源的，最後一根的收盤要剛好是參考價', () => {
  const bars = [bar('2026-12-22', 590), bar('2026-12-23', 594), bar('2026-12-24', 600)];
  assert.equal(diff(q('2026-12-28', 600), bars), 6, '跨過休市與週末');
  assert.equal(diff(q('2026-12-24', 594), bars), 4, '今天的那一根不算');
  assert.equal(diff(q('2026-12-28', 600.05), bars), undefined, '差幾分錢也不寫：不知道是不是除息');
  assert.equal(diff(q('2026-12-28', 300), bars), undefined, '今天分割');
  assert.equal(diff(q('2026-12-29', 600), bars), undefined, '少了昨天的');
  assert.equal(diff(q('2026-12-28', 600), [bars[0]!, bars[2]!]), undefined, '中間少一天');
  assert.equal(diff(q('2026-12-28', 600), [bars[2]!]), undefined);
  assert.equal(diff(q(undefined, 600), bars), undefined);
  assert.deepEqual([150, 504, 700].map((close) => diff(q('2026-12-28', close), [bars[1]!, bar('2026-12-24', close)])), [undefined, undefined, undefined], '昨天漲跌 15% 以上：可能是分割');
  assert.equal(diff(q('2026-12-28', 510), [bars[1]!, bar('2026-12-24', 510)]), -84);
});

test('兩根都是歷史來源的：和參考價差幾分錢照寫；漲跌只看兩根日 K，參考價扣過配息也不會寫錯；分割的不寫', () => {
  const bars = [bar('2026-12-22', 590), bar('2026-12-23', 594), bar('2026-12-24', 600)];
  const through = { through: '2026-12-24' };
  assert.deepEqual([600.05, 599.95].map((ref) => diff(q('2026-12-28', ref), bars, through)), [6, 6], '收盤集合競價和最後一筆差幾分錢');
  assert.equal(diff(q('2026-12-28', 598.2), bars, through), 6, '今天除息 0.3%、昨收扣過息：不是 4.2');
  assert.equal(diff(q('2026-12-28', 596.9), bars, through), undefined, '差 0.5% 以上：不確定是不是同一天的');
  assert.equal(diff(q('2026-12-28', 150), bars, through), undefined, '今天 1 拆 4');
  assert.equal(diff(q('2026-12-28', 600), bars, through, [{ tradingDay: '2026-12-24', kind: 'dividend' }]), 6, '昨天除息：漲跌不扣配息');
  const split = [bar('2026-12-23', 594), bar('2026-12-24', 540)];
  assert.equal(diff(q('2026-12-28', 540), split, through, [{ tradingDay: '2026-12-24', kind: 'split' }]), undefined, '昨天分割，只差 10% 也看得出來');
  assert.equal(diff(q('2026-12-28', 540), split, through, [{ tradingDay: '2026-12-23', kind: 'split' }]), -54, '更早的分割不影響');
  assert.equal(diff(q('2026-12-29', 600), bars, { through: '2026-12-28' }), undefined, '日期照樣要連著');
});

test('兩根的來源不同（歷史來源還沒有昨天的）：不寫，剛好等於參考價也一樣；歷史來源更早就停了的照沒有的算', () => {
  const bars = [bar('2026-12-22', 590), bar('2026-12-23', 594), bar('2026-12-24', 600)];
  assert.equal(diff(q('2026-12-28', 600), bars, { through: '2026-12-23' }), undefined);
  assert.equal(diff(q('2026-12-28', 600), bars, { through: '2026-12-24', gap: true }), undefined, '它缺了前一根');
  assert.equal(diff(q('2026-12-28', 600), bars, { through: '2026-12-23', gap: true }), undefined, '缺了再前一天、昨天的還沒補上');
  assert.equal(diff(q('2026-12-28', 600), bars, { through: '2026-12-22' }), 6);
  assert.equal(diff(q('2026-12-28', 600), bars, { note: 'noKey' }), 6);
});

test('需要時才拿日 K，一天一次；拿到了通知；重新連上後再拿；拿不到不寫', async () => {
  let asked = 0, ready = 0, fail = false;
  let stale: StaleListener = () => {};
  const data = { series: async () => { asked++; if (fail) throw new Error('x'); return { bars: [bar('2026-12-23', 594), bar('2026-12-24', 600)], origin: 'network' } as never; }, actions: async () => [], onStale: (fn: StaleListener) => { stale = fn; return () => { stale = () => {}; }; } };
  const before = createLastSession(data, () => { ready++; });
  const quote = (outside: Quote['outside'], extra = {}) => ({ ...q('2026-12-28', 600), ...(outside ? { outside } : {}), ...extra }) as Quote;
  assert.equal(before.of(quote(undefined)), undefined);
  assert.equal(before.of(quote({ now: '', regularLast: 601, after: undefined })), undefined);
  assert.equal(before.of(quote({ now: '盤前', regularLast: undefined, after: undefined }, { cached: true })), undefined);
  assert.equal(asked, 0, '沒有盤外的市場、正規盤開了、上次存的那一份都不用拿');
  const early = quote({ now: '盤前', regularLast: undefined, after: undefined });
  assert.equal(before.of(early), undefined);
  before.of(early);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([asked, ready, before.of(early)?.diff], [1, 1, 6]);
  fail = true;
  stale('all', () => true, false);
  before.of(early);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([asked, ready, before.of(early), asked], [2, 1, undefined, 2], '拿不到：不寫，也不一直重試');
  before.dispose();
});

test('歷史來源補到哪裡、事件都一起看', async () => {
  const actions: { tradingDay: string; kind: 'split' }[] = [];
  const data = { series: async () => ({ bars: [bar('2026-12-23', 594), bar('2026-12-24', 600)], history: { through: '2026-12-24' }, origin: 'network' }) as never, actions: async () => actions as never, onStale: () => () => {} };
  const quote = { ...q('2026-12-28', 600.05), outside: { now: '夜盤', regularLast: undefined, after: undefined } } as Quote;
  const shown = async () => { const session = createLastSession(data, () => {}); session.of(quote); await new Promise((r) => setImmediate(r)); return session.of(quote)?.diff; };
  assert.equal(await shown(), 6);
  actions.push({ tradingDay: '2026-12-24', kind: 'split' });
  assert.equal(await shown(), undefined);
});

test('換了一檔、換了一天：重新拿；前一檔晚到的不算在這一檔上', async () => {
  const waiting: ((close: number) => void)[] = [];
  let ready = 0;
  const data = { series: () => new Promise<never>((done) => { waiting.push((close) => done({ bars: [bar('2026-12-23', close), bar('2026-12-24', 600)], origin: 'network' } as never)); }), actions: async () => [], onStale: () => () => {} };
  const before = createLastSession(data, () => { ready++; });
  const quote = (instrument: string, tradingDay = '2026-12-28') => ({ ...q(tradingDay, 600), instrument, outside: { now: '夜盤', regularLast: undefined, after: undefined } }) as Quote;
  const settle = () => new Promise((r) => setImmediate(r));
  before.of(quote('US:SPY'));
  before.of(quote('US:QQQ'));
  waiting[1]!(594);
  await settle();
  waiting[0]!(111);
  await settle();
  assert.deepEqual([before.of(quote('US:QQQ'))?.diff, ready], [6, 1]);
  assert.equal(before.of(quote('US:QQQ', '2026-12-29')), undefined);
  assert.equal(waiting.length, 3, '換了一天再拿一次');
});

test('畫面上一個位置的價格：美股 1 美元以上 2 位、以下 4 位；台股、期貨照原本的位數', () => {
  assert.deepEqual([shownDecimals(SPY, 4, 600.12), shownDecimals(SPY, 4, 1), shownDecimals(SPY, 4, 0.9999), shownDecimals(SPY, 4, undefined)], [2, 2, 4, 4]);
  assert.deepEqual([shownDecimals('SIM:A001', 2, 600), shownDecimals('TAIFEX:TXFR1', 0, 23_000)], [2, 0]);
  assert.deepEqual([formatPointed(SPY, 600.1267, 4), formatPointed(SPY, 0.51234, 4), formatPointed(SPY, -0.4567, 4, 600), formatPointed(SPY, -600.1234, 4), formatPointed('SIM:A001', 48.355, 2)], ['600.13', '0.5123', '-0.46', '-600.12', '48.36']);
});

test('列、標題上的主要名稱：美股寫英文名、不用等報價，還沒查到先寫代號；台股照舊等報價', () => {
  assert.deepEqual([titleName(SPY, undefined, undefined), titleName(SPY, { name: SPY }, undefined), titleName(SPY, undefined, { symbol: 'SPY', name: 'SPY' })], ['SPY', 'SPY', 'SPY']);
  assert.equal(titleName(SPY, undefined, { symbol: 'SPY', name: 'Sample 500 ETF' }), 'Sample 500 ETF');
  assert.deepEqual([titleName('SIM:A001', undefined, { symbol: 'A001', name: '模擬一號' }), titleName('SIM:A001', { name: '模擬一號' }, undefined)], ['', '模擬一號']);
});

test('名稱旁邊、下面寫代號；美股的名稱還沒查到時上面就是代號，不寫兩次', () => {
  const us = { instrument: SPY, symbol: 'SPY', name: 'Sample 500 ETF' }, tw = { instrument: 'SIM:A001' as InstrumentId, symbol: 'A001', name: '模擬一號' };
  assert.deepEqual([sideName(SPY, us), sideName(SPY, { ...us, name: 'SPY' }), sideName(SPY, undefined)], ['SPY', '', '']);
  assert.deepEqual([sideName(tw.instrument, tw), sideName(tw.instrument, undefined)], ['A001', 'A001']);
  assert.deepEqual([nameAndCode('SPY', 'SPY'), nameAndCode('模擬一號', 'A001'), nameAndCode(undefined, 'A001'), nameAndCode('', 'A001')], ['SPY', '模擬一號 A001', 'A001', 'A001']);
});
