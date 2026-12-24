// 每個週期的線（docs/tasks/ma-lines.md 3.3）：哪個週期算同一組、預設、讀回存的、圖上的名稱、暖機根數。預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IndicatorInfo } from '@istock/sdk';
import { colorIndex, MAX_LINES, defaultLines, lineGroup, lineLabel, parseLines, warmupFor, widthOf } from '../src/lines.ts';

const period = { id: 'period', type: 'integer', default: 20, min: 1, max: 400, title: '根數' } as const;
const INFOS: IndicatorInfo[] = [
  {
    id: 'ma', title: '均線', short: 'MA', module: 'm', params: [period], outputs: [{ id: 'ma', title: 'MA', plot: 'line', place: 'overlay' }], warmup: 'period - 1',
    defaults: [{ intervals: ['1d'], lines: [{ period: 5 }, { period: 20 }, { period: 60 }] }, { intervals: ['*'], lines: [{ period: 20 }] }],
  },
  { id: 'ema', title: '指數均線', short: 'EMA', module: 'm', params: [period], outputs: [{ id: 'ema', title: 'EMA', plot: 'line', place: 'overlay' }], warmup: 'period * 5', defaults: [] },
  {
    id: 'band', title: '通道', short: 'BB', module: 'x', outputs: [{ id: 'up', title: '上', plot: 'line', place: 'overlay' }], warmup: 'length',
    params: [{ id: 'length', type: 'integer', default: 20, min: 2, max: 100 }, { id: 'width', type: 'number', default: 2, min: 0.5, max: 5 }],
    defaults: [{ intervals: ['minute'], lines: [{ length: 10 }] }, { intervals: ['5m'], lines: [{ length: 30, width: 2.5 }] }],
  },
  { id: 'macd', title: 'MACD', short: 'MACD', module: 'y', params: [], outputs: [{ id: 'macd', title: 'MACD', plot: 'line', place: 'pane' }], warmup: '1', defaults: [{ intervals: ['*'], lines: [{}] }] },
];

test('MA-3 同一組：分 K 每個週期各一組（自訂的也是）；日、週、月的原始與還原共用', () => {
  assert.equal(lineGroup({ interval: '5m', adjusted: false }), '5m');
  assert.equal(lineGroup({ interval: '7m', adjusted: false }), '7m');
  assert.equal(lineGroup({ interval: '1d', adjusted: false }), '1d');
  assert.equal(lineGroup({ interval: '1d', adjusted: true }), '1d');
  assert.equal(lineGroup({ interval: '1mo', adjusted: true }), '1mo');
});

test('MA-3 預設：寫明的週期 > minute > *；每個指標各自找；只收疊在主圖上的；參數沒寫的用預設值', () => {
  assert.deepEqual(defaultLines(INFOS, '1d'), [
    { indicator: 'ma', params: { period: 5 } }, { indicator: 'ma', params: { period: 20 } }, { indicator: 'ma', params: { period: 60 } },
  ]);
  assert.deepEqual(defaultLines(INFOS, '1w'), [{ indicator: 'ma', params: { period: 20 } }]);
  assert.deepEqual(defaultLines(INFOS, '2m'), [{ indicator: 'ma', params: { period: 20 } }, { indicator: 'band', params: { length: 10, width: 2 } }]);
  assert.deepEqual(defaultLines(INFOS, '5m'), [{ indicator: 'ma', params: { period: 20 } }, { indicator: 'band', params: { length: 30, width: 2.5 } }]);
  assert.deepEqual(defaultLines([], '1d'), []);
});

test(`MA-5 預設最多 ${MAX_LINES} 條`, () => {
  const many: IndicatorInfo[] = [{ ...INFOS[0]!, defaults: [{ intervals: ['*'], lines: Array.from({ length: 12 }, (_, i) => ({ period: i + 1 })) }] }];
  assert.equal(MAX_LINES, 8);
  assert.equal(defaultLines(many, '1d').length, 8);
});

test('MA-3 讀回存的：不認得的指標、參數超出範圍或種類不對的那一條丟掉；沒寫的參數補預設；hidden 只收 true；不是陣列就當沒存過', () => {
  const raw = [
    { indicator: 'ema', params: { period: 144 } },
    { indicator: 'ema', params: { period: 169 }, hidden: true },
    { indicator: 'nope', params: {} },
    { indicator: 'ma', params: { period: 401 } },
    { indicator: 'ma', params: { period: '5' } },
    { indicator: 'ma', params: { period: 2.5 } },
    { indicator: 'ma', params: {}, hidden: 'yes' },
    { indicator: 'macd', params: {} },
    'x', null,
  ];
  assert.deepEqual(parseLines(raw, INFOS), [
    { indicator: 'ema', params: { period: 144 } },
    { indicator: 'ema', params: { period: 169 }, hidden: true },
    { indicator: 'ma', params: { period: 20 } },
  ]);
  assert.deepEqual(parseLines([], INFOS), []);
  assert.equal(parseLines({ a: 1 }, INFOS), undefined);
  assert.equal(parseLines(undefined, INFOS), undefined);
  assert.equal(parseLines(Array.from({ length: 10 }, () => ({ indicator: 'ma', params: { period: 3 } })), INFOS)!.length, 8);
});

test('自己挑的顏色與粗細：合的留著，不合的只丟那一項、線還在；沒挑的顏色照第幾條、粗細用預設的 0.5', () => {
  const line = (extra: object) => ({ indicator: 'ma', params: { period: 20 }, ...extra });
  assert.deepEqual(parseLines([line({ color: 8, width: 1.5 }), line({ color: 1, hidden: true }), line({ width: 0.5 })], INFOS), [
    line({ color: 8, width: 1.5 }), line({ hidden: true, color: 1 }), line({ width: 0.5 }),
  ]);
  for (const bad of [{ color: 0 }, { color: 9 }, { color: 1.5 }, { color: '#fff' }, { width: 0 }, { width: 0.7 }, { width: 5 }, { width: '1' }]) {
    assert.deepEqual(parseLines([line(bad)], INFOS), [line({})], JSON.stringify(bad));
  }
  const [picked, plain] = parseLines([line({ color: 8, width: 3 }), line({})], INFOS)!;
  assert.deepEqual([colorIndex(picked, 0), widthOf(picked)], [7, 3]);
  assert.deepEqual([colorIndex(plain, 1), widthOf(plain)], [1, 0.5]);
});

test('MA-5 圖上的名稱：簡稱接參數（照說明書的順序，用逗號隔開）', () => {
  assert.equal(lineLabel({ indicator: 'ma', params: { period: 20 } }, INFOS), 'MA20');
  assert.equal(lineLabel({ indicator: 'ema', params: { period: 144 } }, INFOS), 'EMA144');
  assert.equal(lineLabel({ indicator: 'band', params: { width: 2.5, length: 30 } }, INFOS), 'BB30,2.5');
});

test('MA-4 暖機根數：顯示中的線裡最多的那條；藏起來的不算；沒有線是 0', () => {
  assert.equal(warmupFor([{ indicator: 'ma', params: { period: 240 } }, { indicator: 'ema', params: { period: 20 } }], INFOS), 239);
  assert.equal(warmupFor([{ indicator: 'ma', params: { period: 240 } }, { indicator: 'ema', params: { period: 169 } }], INFOS), 845);
  assert.equal(warmupFor([{ indicator: 'ema', params: { period: 169 }, hidden: true }], INFOS), 0);
  assert.equal(warmupFor([], INFOS), 0);
});
