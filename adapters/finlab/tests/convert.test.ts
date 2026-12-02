// F-2：子程序的訊息換成標準資料模型（價格是整數、市場來自商品清單、今天那一根不收）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import { actionFromMessage, barsFromMessage, codeMap, toPrice } from '../src/index.ts';
import { instrument } from './support/fake.ts';

test('價格：乘上 10 的小數位數次方要是正的整數；浮點誤差容許，不在小數位數上的不收', () => {
  assert.equal(toPrice(1005.5, 2), 100550);
  assert.equal(toPrice(0.1 + 0.2, 2), 30);
  assert.equal(toPrice(60.123, 2), undefined);
  assert.equal(toPrice(12.34, 1), undefined);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '10', null]) assert.equal(toPrice(bad, 2), undefined, String(bad));
});

test('一檔的日 K：今天（cutoff）以後不收；高低價對不上、欄位壞掉、不在小數位數上的算 offTick；成交金額缺的不寫', () => {
  const ref = { instrument: 'TPEX:000022', priceDecimals: 2 };
  const got = barsFromMessage({
    type: 'bars', code: '000022', days: ['2026-11-02', '2026-11-03', '2026-11-04', 'bad', '2026-11-05', '2026-11-06'],
    open: [50, 50, 50, 50, 50, 50], high: [51, 49, 51, 51, 51, 51], low: [49, 49, 49, 49, 49, 49], close: [50.5, 50, 50.001, 50, 50, 50],
    volume: [500, 1, 1, 1, 1.5, 1], turnover: [25250, 1, 1, 1, 1, 1],
  }, ref, '2026-11-06');
  assert.equal(got.offTick, 4);
  assert.deepEqual(got.bars, [{
    type: 'bar', v: 0, instrument: 'TPEX:000022', source: 'finlab', ts: localToMicros('TPEX', '2026-11-02', 13, 30), interval: '1d',
    start: localToMicros('TPEX', '2026-11-02'), tradingDay: '2026-11-02', open: 5000, high: 5100, low: 4900, close: 5050, volume: 500, turnover: 25250, final: true,
  }]);
  const noTurnover = barsFromMessage({ type: 'bars', days: ['2026-11-02'], open: [50], high: [50], low: [50], close: [50], volume: [0], turnover: [null] }, ref, '2026-11-06');
  assert.equal(noTurnover.bars[0]?.turnover, undefined);
  assert.equal(noTurnover.bars[0]?.volume, 0);
});

test('事件：價格要在小數位數上；kind 只收認得的', () => {
  const ref = { instrument: 'TWSE:000011', priceDecimals: 2 };
  assert.deepEqual(actionFromMessage({ day: '2026-11-04', prevClose: 101, referencePrice: 99, kind: 'dividend' }, ref, 7), {
    type: 'corporateAction', v: 0, instrument: 'TWSE:000011', source: 'finlab', ts: 7, tradingDay: '2026-11-04', prevClose: 10100, referencePrice: 9900, kind: 'dividend',
  });
  assert.equal(actionFromMessage({ day: '2026-11-04', prevClose: 101, referencePrice: 99, kind: 'split' }, ref, 7)?.kind, undefined);
  assert.equal(actionFromMessage({ day: '2026-11-04', prevClose: 101.001, referencePrice: 99 }, ref, 7), undefined);
  assert.equal(actionFromMessage({ day: '11/04', prevClose: 101, referencePrice: 99 }, ref, 7), undefined);
});

test('代號對商品：只收指定的市場；同一個代號在兩個市場都有的不收（分不出來）', () => {
  const map = codeMap([instrument('000011', 'TWSE'), instrument('000022', 'TPEX', 1), instrument('000033', 'TWSE'), instrument('000033', 'TPEX'), { ...instrument('000044', 'TWSE'), venue: 'SIM' }], ['TWSE', 'TPEX']);
  assert.deepEqual([...map.entries()], [['000011', { instrument: 'TWSE:000011', priceDecimals: 2 }], ['000022', { instrument: 'TPEX:000022', priceDecimals: 1 }]]);
});
