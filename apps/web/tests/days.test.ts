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
