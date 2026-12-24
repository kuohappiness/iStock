// 裝置上的交易日（apps/web/src/data/days.ts）：伺服器說的、推來的、照行事曆猜的，誰蓋過誰，手上的還能不能用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTextToMicros, marketDays } from '@istock/sdk';
import type { MarketDayInfo } from '@istock/sdk';
import { TradingDays } from '../src/data/days.ts';

const TX = 'TAIFEX:TXFR1';
const at = (text: string) => localTextToMicros(text, 'TAIFEX');
const info = (tradingDay: string, extra: Partial<MarketDayInfo> = {}): MarketDayInfo => {
  const days = marketDays('TAIFEX');
  return { market: 'taifex', tradingDay, from: days.startsAt(tradingDay), to: days.sessions(tradingDay).at(-1)!.end, revision: 5, ...extra };
};

test('伺服器說的：一樣的不用重拿；換了日、開始得比較早的要重拿；改過歸屬、往回換的整個重來', () => {
  const days = new TradingDays();
  assert.equal(days.tell(info('2026-12-24')), undefined, '第一次');
  assert.equal(days.tell(info('2026-12-24')), undefined);
  assert.equal(days.tell(info('2026-12-28')), 'moved');
  assert.equal(days.tell(info('2026-12-28', { from: at('2026-12-23T15:00:00') })), 'moved', '同一天，多了前面一晚');
  assert.equal(days.tell(info('2026-12-28')), undefined, '開始得比較晚的：手上的只多不少');
  assert.equal(days.tell(info('2026-12-28', { revision: 6 })), 'redo');
  assert.equal(days.tell(info('2026-12-24', { revision: 6 })), 'redo', '往回換');
});

test('存著的歷史補過（history 不一樣）：第一次說的不算；換日途中推來新的一天不影響；和改過歸屬一起的照改過歸屬', () => {
  const days = new TradingDays();
  assert.equal(days.tell(info('2026-12-24', { history: 1 })), undefined);
  assert.equal(days.tell(info('2026-12-24', { history: 1 })), undefined);
  assert.equal(days.tell(info('2026-12-24', { history: 2 })), 'history');
  assert.equal(days.advance(TX, '2026-12-28'), true);
  assert.equal(days.tell(info('2026-12-28', { history: 2 })), undefined, '換日之後說的是同一份');
  assert.equal(days.tell(info('2026-12-28', { revision: 6 })), 'redo', '伺服器重開過');
});

test('連上之前照行事曆猜的：伺服器說的比較早也只是換日，不當成改過歸屬', () => {
  const days = new TradingDays();
  assert.equal(days.today(TX, at('2026-12-23T16:00:00')), '2026-12-24');
  assert.equal(days.known(TX), undefined);
  assert.equal(days.tell(info('2026-12-23')), 'moved');
  assert.deepEqual([days.known(TX), days.today(TX, at('2026-12-23T16:00:00'))], ['2026-12-23', '2026-12-23']);
});

test('新的一天的資料先推來：往後換，不往回換；第一次收到的不算換日。伺服器接著說的是同一天，手上的能用；歸屬改過的照樣認得', () => {
  const days = new TradingDays();
  assert.equal(days.advance(TX, '2026-12-23'), false, '第一次');
  assert.equal(days.tell(info('2026-12-23')), undefined);
  assert.equal(days.advance(TX, '2026-12-24'), true);
  assert.equal(days.advance(TX, '2026-12-23'), false);
  assert.equal(days.known(TX), '2026-12-24');
  assert.equal(days.tell(info('2026-12-24')), undefined);
  assert.equal(days.advance(TX, '2026-12-28'), true);
  assert.equal(days.tell(info('2026-12-28', { revision: 6 })), 'redo');
});

test('主要市場：只往前換，不看夜盤市場的', () => {
  const days = new TradingDays();
  days.tell(info('2026-12-24'));
  assert.equal(days.main, undefined);
  assert.deepEqual([days.advanceMain('2026-12-23'), days.advanceMain('2026-12-22'), days.main, days.known('SIM:A001')], [true, false, '2026-12-23', '2026-12-23']);
  assert.equal(days.dayOfTrade('SIM:A001', at('2026-12-23T10:00:00')), '2026-12-23');
});

test('有夜盤的市場現在是哪一段盤中：週六清晨還是夜盤；時段外、臨時休市的那一晚、伺服器還沒說的都不算；台股不看這個', () => {
  const days = new TradingDays();
  assert.equal(days.today(TX, at('2026-12-04T22:00:00')), '2026-12-07');
  assert.equal(days.openSession(TX, at('2026-12-04T22:00:00')), undefined, '伺服器還沒說（只照行事曆猜過）');
  days.tell(info('2026-12-07'));
  const open = (text: string) => days.openSession(TX, at(text));
  assert.deepEqual([open('2026-12-04T15:00:00'), open('2026-12-05T04:59:00'), open('2026-12-07T08:45:00')], ['夜盤', '夜盤', '日盤']);
  assert.deepEqual([open('2026-12-05T05:01:00'), open('2026-12-05T10:00:00'), open('2026-12-07T14:00:00')], [undefined, undefined, undefined]);
  assert.equal(days.openSession('SIM:A001', at('2026-12-07T10:00:00')), undefined);
  // 12-02 臨時休市：12-01 晚上照開（算進 12-03），12-02 白天與晚上沒開
  days.tell(info('2026-12-03', { from: at('2026-12-01T15:00:00') }));
  assert.deepEqual([open('2026-12-01T20:00:00'), open('2026-12-02T10:00:00'), open('2026-12-02T20:00:00'), open('2026-12-03T10:00:00')], ['夜盤', undefined, undefined, '日盤']);
});
