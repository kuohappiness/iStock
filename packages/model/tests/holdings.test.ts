// AC-3-5 庫存的損益（src/holdings.ts）：部位與價格都是虛構的，預期值用手算寫死。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdingTotal, holdingValue } from '../src/index.ts';
import type { HoldingQuote, Position } from '../src/index.ts';

const DAY = '2026-03-05';
/** 1,000 股、均價 50.00；券商那次用 51.00 算，未實現 800（含費用）。 */
const row = (over: Partial<Position> = {}): Position => ({
  accountRef: 'acct-1', instrument: 'SIM:9101', symbol: '9101', name: '虛構一', kind: 'cash', side: 'long', currency: 'TWD', multiplier: 1, priceDecimals: 6,
  quantity: 1000, avgPrice: 50_000_000, lastPrice: 51_000_000, unrealizedPnl: 800, prevQuantity: 1000, day: DAY, dayBlocked: false, blocked: null, ...over,
});
const quote = (over: Partial<HoldingQuote> = {}): HoldingQuote => ({ tradingDay: DAY, priceDecimals: 2, last: 5250, referencePrice: 5200, ...over });

test('未實現＝券商上一次的數字，加上那之後的價格變動 × 股數；百分比除以均價 × 股數', () => {
  assert.deepEqual(holdingValue(row(), quote()), { blocked: null, price: 5250, cost: 50_000, market: 52_500, unrealized: 2_300, ratio: 0.046, today: 500 });
  // 價格沒動就是券商的數字，差一塊都不行
  assert.equal(holdingValue(row(), quote({ last: 5100 })).unrealized, 800);
});

test('空方上漲時變少；乘數照乘（期貨）', () => {
  const short = holdingValue(row({ kind: 'short', side: 'short' }), quote());
  assert.deepEqual([short.unrealized, short.today], [-700, -500]);
  assert.equal(holdingValue(row({ quantity: 2, multiplier: 200, unrealizedPnl: 0, prevQuantity: 2 }), quote()).unrealized, 600);
});

test('「今天」只算昨天就有、現在還在的：昨天 3,000 今天賣 1,000 只算 2,000；今天才買的、加碼的那些不算', () => {
  assert.equal(holdingValue(row({ quantity: 2000, prevQuantity: 3000 }), quote()).today, 1_000);
  assert.equal(holdingValue(row({ prevQuantity: 0 }), quote()).today, 0);
  assert.equal(holdingValue(row({ quantity: 5000, prevQuantity: 1000 }), quote()).today, 500);
});

test('「今天」算不出來就是沒有，不是 0：前一天沒存到、今天有公司行動、沒有參考價', () => {
  for (const [p, q] of [[row({ prevQuantity: null }), quote()], [row({ dayBlocked: true }), quote()], [row(), quote({ referencePrice: undefined })]] as const) {
    const v = holdingValue(p, q);
    assert.equal(v.today, undefined);
    assert.equal(v.unrealized, 2_300, '未實現照算');
  }
});

test('今天還沒成交：用參考價算，「今天」是 0；連參考價都沒有、券商沒給現價或損益的算不出來', () => {
  const v = holdingValue(row(), quote({ last: undefined }));
  assert.deepEqual([v.unrealized, v.today], [1_800, 0]);
  for (const [p, q] of [[row(), quote({ last: undefined, referencePrice: undefined })], [row(), undefined], [row({ lastPrice: null }), quote()], [row({ unrealizedPnl: null }), quote()], [row(), quote({ last: 0 })]] as const) assert.deepEqual(holdingValue(p, q), { blocked: 'price' });
  for (const blocked of ['corporateAction', 'actionsUnknown', 'venue'] as const) assert.deepEqual(holdingValue(row({ blocked }), quote()), { blocked });
  assert.deepEqual(holdingValue(row({ instrument: null }), quote()), { blocked: 'venue' });
  // 報價已經是新的一天，伺服器還沒看過那天有沒有除權息
  for (const day of ['2026-03-04', null]) assert.deepEqual(holdingValue(row({ day }), quote()), { blocked: 'actionsUnknown' });
});

test('均價是 0（配股）沒有百分比；負的四捨五入、不會出現 -0', () => {
  assert.equal(holdingValue(row({ avgPrice: 0 }), quote()).ratio, undefined);
  assert.equal(holdingValue(row({ quantity: 1, unrealizedPnl: 0, lastPrice: 53_000_000, prevQuantity: 1 }), quote()).unrealized, -1);
  assert.ok(Object.is(holdingValue(row({ unrealizedPnl: 0, lastPrice: 52_500_000 }), quote({ last: 5250, referencePrice: 5250 })).today, 0));
});

test('合計只加算得出來的、同一種幣別的；沒算進去的有幾列、「今天」缺幾列都數得對', () => {
  const rows = [
    row(), row({ symbol: '9102', prevQuantity: null }), row({ symbol: '9103', blocked: 'corporateAction' }), row({ symbol: '9104', currency: 'USD' }), row({ symbol: '9105', kind: 'short', side: 'short' }),
  ].map((position) => ({ position, value: holdingValue(position, quote()) }));
  const { ratio, todayRatio, ...rest } = holdingTotal(rows)!;
  assert.deepEqual(rest, { currency: 'TWD', counted: 3, excluded: 2, unrealized: 2_300 + 2_300 - 700, cost: 150_000, market: 157_500, today: 0, todayMissing: 1 });
  assert.equal(ratio, 3_900 / 150_000);
  assert.equal(todayRatio, 0);
  assert.equal(holdingTotal([]), undefined);
  const none = holdingTotal([rows[2]!])!;
  assert.deepEqual([none.counted, none.excluded, none.today, none.ratio], [0, 1, undefined, undefined]);
});

test('「今天」的百分比和昨天收盤的市值比：空方今天賺錢，是昨天的市值比較大', () => {
  const position = row({ kind: 'short', side: 'short' });
  const value = holdingValue(position, quote({ last: 5000, referencePrice: 5250 }));
  const total = holdingTotal([{ position, value }])!;
  assert.deepEqual([value.today, value.market], [2_500, 50_000]);
  assert.equal(total.todayRatio, 2_500 / 52_500);
});

test('「今天」的百分比只和昨天就有的那些比：今天加碼很多，百分比不會變小；全部今天才買的沒有百分比', () => {
  const total = (over: Partial<Position>) => { const position = row(over); return holdingTotal([{ position, value: holdingValue(position, quote()) }])!; };
  assert.deepEqual([total({ quantity: 5000, prevQuantity: 1000 }).today, total({ quantity: 5000, prevQuantity: 1000 }).todayRatio], [500, 500 / 52_000]);
  assert.equal(total({ quantity: 2000, prevQuantity: 3000 }).todayRatio, 1_000 / 104_000);
  assert.deepEqual([total({ prevQuantity: 0 }).today, total({ prevQuantity: 0 }).todayRatio], [0, undefined]);
});
