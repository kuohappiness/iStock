// 市場規則（docs/plans/core-formats.md 4.1、台指期第 1 段）：台股的規則搬進市場模組之後和以前寫死的一樣；夜盤、休市日與日光節約時間照規則算。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  barsFromTrades, clockMinutes, installMarkets, isValidInstrument, kindRules, localParts, localTextToMicros, localToMicros, marketDays, mergeBars,
  microsToLocalText, minuteBarStart, tickRule, utcOffsetMinutes, venueSchedule,
} from '@istock/model';
import type { Bar, SessionTime, Trade } from '@istock/model';
import { NITE } from './fake-markets.ts';

const nite = (text: string) => localTextToMicros(text, 'NITE');
const hm = (ts: number, venue = 'NITE') => microsToLocalText(ts, venue).slice(0, 16);
const show = (s: SessionTime) => `${s.id} ${hm(s.start)}～${hm(s.end)}`;
const days = marketDays('NITE');

test('台股與模擬行情：時段、換日、階段和搬進市場模組以前一樣', () => {
  for (const venue of ['TWSE', 'TPEX', 'SIM']) {
    const tw = marketDays(venue);
    const at = (h: number, m: number, s = 0) => localToMicros(venue, '2026-12-01', h, m, s);
    const [day, ...rest] = tw.sessions('2026-12-01');
    assert.equal(rest.length, 0);
    assert.deepEqual([day!.start, day!.end, day!.lateEnd], [at(9, 0), at(13, 30), at(14, 0)]);
    assert.equal(tw.current(at(8, 0) - 1), '2026-11-30');
    assert.equal(tw.current(at(8, 0)), '2026-12-01');
    const phases = [[7, 59, 'closed'], [8, 0, 'preopen'], [8, 29, 'preopen'], [8, 30, 'openingAuction'], [8, 59, 'openingAuction'], [9, 0, 'continuous'], [13, 24, 'continuous'], [13, 25, 'closingAuction'], [13, 29, 'closingAuction'], [13, 30, 'closed']] as const;
    for (const [h, m, phase] of phases) assert.equal(tw.phase(at(h, m, 59)), phase, `${venue} ${h}:${m}`);
  }
});

test('台股的商品種類：交易單位、升降單位，指數沒有除權息；上市與上櫃同一份', () => {
  for (const venue of ['TWSE', 'TPEX', 'SIM']) {
    assert.deepEqual([kindRules(venue, 'stock')!.lotSize, kindRules(venue, 'stock')!.tickRule], [1000, 'tw-stock']);
    assert.deepEqual([kindRules(venue, 'etf')!.lotSize, kindRules(venue, 'etf')!.tickRule], [1000, 'tw-etf']);
    assert.deepEqual(kindRules(venue, 'index'), { lotSize: 1, tickRule: 'tw-index', corporateActions: false });
    assert.equal(kindRules(venue, 'future'), undefined);
  }
  assert.deepEqual(tickRule('tw-stock').bands.map((b) => [b.from, b.tick]), [[0, 1], [1000, 5], [5000, 10], [10000, 50], [50000, 100], [100000, 500]]);
  assert.deepEqual(tickRule('tw-etf').bands.map((b) => [b.from, b.tick]), [[0, 1], [5000, 5]]);
  assert.deepEqual(tickRule('tw-index').bands.map((b) => [b.from, b.tick]), [[0, 1]]);
});

test('夜盤：成交算進下一個交易日，過了午夜、隔著週末都一樣', () => {
  const cases = [
    ['2026-12-01T14:59:59', undefined], // 日盤收了、夜盤還沒開
    ['2026-12-01T15:00:00', '2026-12-02'],
    ['2026-12-01T23:59:59', '2026-12-02'],
    ['2026-12-02T00:00:00', '2026-12-02'],
    ['2026-12-02T04:59:59', '2026-12-02'],
    ['2026-12-02T05:00:00', undefined],
    ['2026-12-02T08:45:00', '2026-12-02'],
    ['2026-12-02T13:59:59', '2026-12-02'],
    ['2026-12-04T15:00:00', '2026-12-07'], // 星期五晚上
    ['2026-12-05T04:00:00', '2026-12-07'], // 星期六凌晨
    ['2026-12-05T15:00:00', undefined], // 星期六晚上沒有盤
    ['2026-12-23T15:00:00', undefined], // 長假前一晚不開
    ['2026-12-28T09:00:00', '2026-12-28'],
  ] as const;
  for (const [text, day] of cases) assert.equal(days.at(nite(text))?.tradingDay, day, text);
});

test('當天開、過了午夜才收的那一段：凌晨算前一天的，星期六凌晨算星期五的', () => {
  const late = marketDays('LATE');
  const at = (text: string) => localTextToMicros(text, 'LATE');
  for (const [text, day, phase] of [['2026-12-02T00:59:59', '2026-12-01', 'continuous'], ['2026-12-02T01:00:00', undefined, 'closed'], ['2026-12-05T00:30:00', '2026-12-04', 'continuous'], ['2026-12-02T09:00:00', '2026-12-02', 'continuous']] as const) {
    assert.equal(late.at(at(text))?.tradingDay, day, text);
    assert.equal(late.phase(at(text)), phase, text);
  }
  assert.deepEqual(late.sessions('2026-12-01').map((s) => [s.opensOn, s.endsOn]), [['2026-12-01', '2026-12-01'], ['2026-12-01', '2026-12-02']]);
  assert.equal(late.sessions('2026-12-09')[1]!.endsOn, '2026-12-09', '收在午夜整的還是當天');
  assert.deepEqual(days.sessions('2026-12-07').map((s) => [s.opensOn, s.endsOn]), [['2026-12-04', '2026-12-05'], ['2026-12-07', '2026-12-07']]);
});

test('夜盤：每個交易日有哪幾段；長假後第一天只有日盤', () => {
  assert.deepEqual(days.sessions('2026-12-07').map(show), ['night 2026-12-04T15:00～2026-12-05T05:00', 'day 2026-12-07T08:45～2026-12-07T13:45']);
  assert.deepEqual(days.sessions('2026-12-28').map(show), ['day 2026-12-28T08:45～2026-12-28T13:45']);
  assert.equal(days.next('2026-12-23'), '2026-12-28');
  assert.equal(days.previous('2026-12-28'), '2026-12-23');
});

test('夜盤：15:00 換日；長假前留在封關那一天，到年後第一個日盤開盤才換', () => {
  const cases = [
    ['2026-12-01T14:59:59', '2026-12-01'], ['2026-12-01T15:00:00', '2026-12-02'], ['2026-12-02T03:00:00', '2026-12-02'], ['2026-12-02T14:00:00', '2026-12-02'],
    ['2026-12-04T15:00:00', '2026-12-07'], ['2026-12-06T12:00:00', '2026-12-07'],
    ['2026-12-22T15:00:00', '2026-12-23'], ['2026-12-23T15:00:00', '2026-12-23'], ['2026-12-26T10:00:00', '2026-12-23'],
    ['2026-12-28T08:44:59', '2026-12-23'], ['2026-12-28T08:45:00', '2026-12-28'],
  ] as const;
  for (const [text, day] of cases) assert.equal(days.current(nite(text)), day, text);
});

test('夜盤：階段；日曆日休市、夜盤還在開的是盤中', () => {
  for (const [text, phase] of [['2026-12-01T14:59:59', 'closed'], ['2026-12-01T15:00:00', 'continuous'], ['2026-12-05T04:59:59', 'continuous'], ['2026-12-05T05:00:00', 'closed'], ['2026-12-05T09:00:00', 'closed'], ['2026-12-24T09:00:00', 'closed']] as const) {
    assert.equal(days.phase(nite(text)), phase, text);
  }
});

const trade = (text: string, price: number, size = 1): Trade => ({ type: 'trade', v: 0, instrument: 'NITE:X1', source: 'test', ts: nite(text), price, size, side: 'unknown' });

test('夜盤的 K 棒：午夜前後是同一個交易日，收盤那一筆併進前一根；分 K 每一段從自己的開盤起算，日 K 一根含兩段', () => {
  assert.equal(minuteBarStart(trade('2026-12-02T13:45:00', 1), 'NITE'), nite('2026-12-02T13:44:00'), '延後的成交併進日盤最後一根');
  assert.equal(minuteBarStart(trade('2026-12-02T05:00:00', 1), 'NITE'), undefined, '夜盤的 lateUntil 是 05:00');
  const trades = [
    trade('2026-12-01T15:00:00', 100), trade('2026-12-01T23:59:30', 105), trade('2026-12-02T00:00:10', 90), trade('2026-12-02T04:59:59', 95),
    trade('2026-12-02T08:45:00', 110), trade('2026-12-02T09:50:00', 120), trade('2026-12-02T13:45:00', 101),
  ];
  const bars = barsFromTrades(trades, { instrument: 'NITE:X1', priceDecimals: 0 });
  assert.deepEqual(bars.map((b) => [hm(b.start), b.tradingDay]), [
    ['2026-12-01T15:00', '2026-12-02'], ['2026-12-01T23:59', '2026-12-02'], ['2026-12-02T00:00', '2026-12-02'], ['2026-12-02T04:59', '2026-12-02'],
    ['2026-12-02T08:45', '2026-12-02'], ['2026-12-02T09:50', '2026-12-02'], ['2026-12-02T13:44', '2026-12-02'],
  ]);
  assert.deepEqual(mergeBars(bars, '60m').map((b) => [hm(b.start), b.tradingDay]), [
    ['2026-12-01T15:00', '2026-12-02'], ['2026-12-01T23:00', '2026-12-02'], ['2026-12-02T00:00', '2026-12-02'], ['2026-12-02T04:00', '2026-12-02'],
    ['2026-12-02T08:45', '2026-12-02'], ['2026-12-02T09:45', '2026-12-02'], ['2026-12-02T12:45', '2026-12-02'],
  ]);
  const daily = mergeBars(bars, '1d');
  assert.deepEqual(daily.map((b) => [hm(b.start), b.tradingDay, b.open, b.high, b.low, b.close, b.volume]), [['2026-12-02T00:00', '2026-12-02', 100, 120, 90, 101, 7]]);
});

test('台股不是交易日的 K 棒：日 K 照舊用當地的日期；開盤前的分 K 照舊丟出錯誤', () => {
  const bar = (text: string): Bar => ({ type: 'bar', v: 0, instrument: 'TWSE:0000', source: 'test', ts: 0, interval: '1m', start: localTextToMicros(text), tradingDay: text.slice(0, 10), open: 1, high: 1, low: 1, close: 1, volume: 1, final: true });
  // 星期六：以前有補行交易日，歷史資料可能有。
  assert.deepEqual(mergeBars([bar('2026-12-05T09:07:00')], '5m').map((b) => [hm(b.start, 'TWSE'), b.tradingDay]), [['2026-12-05T09:05', '2026-12-05']]);
  assert.deepEqual(mergeBars([bar('2026-12-05T09:07:00')], '1d').map((b) => [hm(b.start, 'TWSE'), b.tradingDay]), [['2026-12-05T00:00', '2026-12-05']]);
  assert.deepEqual(mergeBars([bar('2026-12-01T14:32:00')], '5m').map((b) => hm(b.start, 'TWSE')), ['2026-12-01T14:30'], '收盤之後的照開盤起算');
  assert.throws(() => mergeBars([bar('2026-12-01T08:59:00')], '5m'), /開盤前不會有 K 棒/);
  // 休市日來源照樣推來的，還看得懂是哪一天的（到價提醒與 K 棒照舊）。
  assert.equal(marketDays('TWSE').at(localTextToMicros('2026-12-25T09:07:00'))?.tradingDay, '2026-12-25');
  assert.equal(marketDays('TWSE').phase(localTextToMicros('2026-12-25T09:07:00')), 'closed');
});

test('畫線的交易時間：夜盤從前一晚開始，長假前後照規則', () => {
  const schedule = venueSchedule('NITE');
  assert.deepEqual(schedule.sessions('2026-12-02').map((s) => [hm(s.start), hm(s.end)]), [['2026-12-01T15:00', '2026-12-02T05:00'], ['2026-12-02T08:45', '2026-12-02T13:45']]);
  assert.deepEqual(schedule.sessions('2026-12-24'), []);
  assert.equal(schedule.sessions('2026-12-28').length, 1);
});

test('日光節約時間：時差、當地時間來回換，跳過的一小時往後、重複的一小時取前面的', () => {
  const zone = (text: string) => localTextToMicros(text, 'ZONE');
  // 2026 年 3 月 8 日 02:00 開始、11 月 1 日 02:00 結束。
  assert.equal(utcOffsetMinutes('ZONE', zone('2026-03-07T12:00:00')), -300);
  assert.equal(utcOffsetMinutes('ZONE', zone('2026-03-09T12:00:00')), -240);
  for (const text of ['2026-03-08T01:59:59.000000', '2026-03-08T03:00:00.000000', '2026-07-01T09:30:00.000000', '2026-11-01T00:59:59.000000', '2026-11-01T02:00:00.000000']) {
    assert.equal(microsToLocalText(zone(text), 'ZONE'), text);
  }
  assert.equal(microsToLocalText(zone('2026-03-08T02:30:00'), 'ZONE'), '2026-03-08T03:30:00.000000');
  assert.equal(utcOffsetMinutes('ZONE', zone('2026-11-01T01:30:00')), -240, '重複的一小時取前面的（還是日光節約時間）');
  assert.equal(localParts(zone('2026-11-01T01:30:00') + 3600 * 1e6, 'ZONE').microsOfDay, 90 * 60 * 1e6, '後面那一個當地時間一樣');
  // 換時間前後的交易日，開盤都是當地 09:30，和 UTC 差一小時。
  const open = (day: string) => marketDays('ZONE').sessions(day)[0]!.start;
  assert.equal(open('2026-03-09') - open('2026-03-06'), (3 * 24 - 1) * 3600 * 1e6);
  assert.equal(marketDays('ZONE').current(zone('2026-03-09T03:59:59')), '2026-03-06');
  assert.equal(marketDays('ZONE').current(zone('2026-03-09T04:00:00')), '2026-03-09');
});

test('登記：市場代碼、規則的 id 或升降單位的名稱重複就丟出錯誤；時刻寫錯也是', () => {
  assert.throws(() => installMarkets([{ ...NITE, id: 'other', tickRules: [] }]), /市場規則重複：NITE/);
  assert.throws(() => installMarkets([{ ...NITE, id: 'other', venues: ['OTHER'] }]), /市場規則重複：nite-point/);
  assert.throws(() => installMarkets([{ ...NITE, venues: ['OTHER'], tickRules: [] }]), /市場規則重複：nite$/);
  assert.equal(isValidInstrument('OTHER:X1'), false, '沒登記成功');
  assert.equal(clockMinutes('29:00'), 1740);
  for (const bad of ['9:00', '09:60', '48:00', '09:00:00']) assert.throws(() => clockMinutes(bad), /時刻要寫成 HH:MM/);
});

test('程式的進入點忘了裝市場規則：第一次用到就丟出錯誤，不會當成不認得的商品代碼擋掉', () => {
  const code = "import { isValidInstrument, tickRule } from '@istock/model'; for (const f of [() => isValidInstrument('SIM:A001'), () => tickRule('tw-stock')]) try { console.log('沒有丟', f()); } catch (e) { console.log(e.message); }";
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', cwd: new URL('../../../apps/server', import.meta.url), env });
  assert.deepEqual(result.stdout.trim().split('\n').map((l) => l.slice(0, 8)), ['還沒裝市場規則（', '還沒裝市場規則（'], result.stderr);
});
