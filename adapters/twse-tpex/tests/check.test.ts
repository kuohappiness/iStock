// E-7：裁判的四種情況各歸對類；官方的列換成 corporateAction（代號對到商品清單、價格換整數、清單外與不在小數位數上的記筆數）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CorporateAction, Instrument } from '@istock/sdk';
import { cumulative, judge, toCorporateActions } from '../src/index.ts';
import type { OfficialRow } from '../src/index.ts';

const inst = (symbol: string, venue: 'TWSE' | 'TPEX'): Instrument => ({
  type: 'instrument', v: 0, ts: 0, instrument: `${venue}:${symbol}`, symbol, venue, name: symbol, kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW',
} as Instrument);

const ev = (instrument: string, tradingDay: string, prevClose: number, referencePrice: number, kind?: CorporateAction['kind'], source = 'finlab'): CorporateAction => ({
  type: 'corporateAction', v: 0, instrument, source, ts: 0, tradingDay, prevClose, referencePrice, ...(kind ? { kind } : {}),
});

test('官方的列換成事件：代號對到清單裡的那一檔、價格換整數、照日子排；清單外、不在小數位數上、同一天重複的記筆數', () => {
  const rows: OfficialRow[] = [
    { report: 'twse.dividend', venue: 'TWSE', code: '000011', tradingDay: '2026-07-15', prevClose: '105.00', referencePrice: '100.00', kind: 'dividend' },
    { report: 'twse.reduction', venue: 'TWSE', code: '000011', tradingDay: '2026-03-02', prevClose: '30.00', referencePrice: '60.00', kind: 'capitalReduction' },
    { report: 'twse.etfSplit', venue: 'TWSE', code: '000011', tradingDay: '2026-03-02', prevClose: '30.00', referencePrice: '60.00' },
    { report: 'tpex.dividend', venue: 'TPEX', code: '000011', tradingDay: '2026-07-15', prevClose: '10.00', referencePrice: '9.50', kind: 'dividend' },
    { report: 'twse.dividend', venue: 'TWSE', code: '000099', tradingDay: '2026-07-15', prevClose: '10.00', referencePrice: '9.50', kind: 'dividend' },
    { report: 'tpex.etfSplit', venue: 'TPEX', code: '000022', tradingDay: '2026-05-01', prevClose: '80.123', referencePrice: '20.00' },
  ];
  const r = toCorporateActions(rows, [inst('000011', 'TWSE'), inst('000022', 'TPEX')], () => 7);
  assert.deepEqual([...r.actions.keys()], ['TWSE:000011']);
  assert.deepEqual(r.actions.get('TWSE:000011'), [
    { type: 'corporateAction', v: 0, instrument: 'TWSE:000011', source: 'exchange', ts: 7, tradingDay: '2026-03-02', prevClose: 3000, referencePrice: 6000, kind: 'capitalReduction' },
    { type: 'corporateAction', v: 0, instrument: 'TWSE:000011', source: 'exchange', ts: 7, tradingDay: '2026-07-15', prevClose: 10500, referencePrice: 10000, kind: 'dividend' },
  ]);
  assert.deepEqual({ unknownCodes: r.unknownCodes, offTick: r.offTick, duplicates: r.duplicates }, { unknownCodes: 2, offTick: 1, duplicates: 1 });
});

test('倍數：那天之後的事件相乘，那天和以前的不算', () => {
  const list = [ev('X', '2020-01-02', 100, 50), ev('X', '2021-01-02', 100, 90)];
  assert.equal(cumulative(list, '2019-12-31'), 0.45);
  assert.equal(cumulative(list, '2020-01-02'), 0.9);
});

test('E-7 四種情況：換了官方就對（FinLab 漏了一筆）、官方和我們一樣還是對不上、不一樣而且換了也對不上、原本對換了反而不對', () => {
  const finlab = new Map([
    ['TWSE:000001', { day: '2010-01-04', ratio: 0.5 * 0.9 }],
    ['TWSE:000002', { day: '2010-01-04', ratio: 0.8 }],
    ['TWSE:000003', { day: '2010-01-04', ratio: 0.5 }],
    ['TWSE:000004', { day: '2010-01-04', ratio: 0.9 }],
    ['TWSE:000005', { day: '2010-01-04', ratio: 0.9 }],
  ]);
  const ours = new Map<string, CorporateAction[]>([
    ['TWSE:000001', [ev('TWSE:000001', '2015-07-01', 100, 90, 'dividend')]],
    ['TWSE:000002', [ev('TWSE:000002', '2015-07-01', 100, 90, 'dividend')]],
    ['TWSE:000003', [ev('TWSE:000003', '2015-07-01', 100, 90, 'dividend'), ev('TWSE:000003', '2016-07-01', 100, 70, 'dividend')]],
    ['TWSE:000004', [ev('TWSE:000004', '2015-07-01', 100, 90, 'dividend')]],
    ['TWSE:000005', [ev('TWSE:000005', '2008-07-01', 100, 50), ev('TWSE:000005', '2015-07-01', 100, 90, 'dividend')]],
  ]);
  const official = new Map<string, CorporateAction[]>([
    ['TWSE:000001', [ev('TWSE:000001', '2012-03-02', 100, 50, 'capitalReduction', 'exchange'), ev('TWSE:000001', '2015-07-01', 100, 90, 'dividend', 'exchange')]],
    ['TWSE:000002', [ev('TWSE:000002', '2015-07-01', 100, 90, 'dividend', 'exchange')]],
    ['TWSE:000003', [ev('TWSE:000003', '2015-07-01', 100, 80, 'dividend', 'exchange')]],
    ['TWSE:000004', [ev('TWSE:000004', '2015-07-01', 100, 80, 'dividend', 'exchange')]],
  ]);
  const { summary, verdicts } = judge({ finlab, ours: (i) => ours.get(i) ?? [], official, coverage: () => '2003-05-05' });
  const cat = Object.fromEntries(verdicts.map((v) => [v.instrument, v.category]));
  assert.deepEqual(cat, { 'TWSE:000001': 'fixed', 'TWSE:000002': 'same', 'TWSE:000003': 'differs' });
  assert.deepEqual(summary, {
    checked: 5, failingBefore: 3, failingAfter: 3, fixed: 1, same: 1, differs: 1, broken: 1,
    officialOnly: 1, oursOnly: 2, priceDiffers: 2, agree: 2,
  });
  const differs = verdicts.find((v) => v.instrument === 'TWSE:000003');
  assert.deepEqual(differs?.days.map((d) => [d.tradingDay, d.what]), [['2016-07-01', 'oursOnly'], ['2015-07-01', 'price']]);
  assert.equal(verdicts.find((v) => v.instrument === 'TWSE:000005'), undefined, '原本就對的不列');
});
