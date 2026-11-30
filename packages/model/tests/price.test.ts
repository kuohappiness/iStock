// 1-1 價格（docs/tasks/skeleton.md 第 1 段）。升降單位與漲跌停的預期值照證交所〈集中市場交易制度介紹〉的升降單位表
// 與「每日有價證券漲跌停價格計算範例」（https://www.twse.com.tw/zh/products/system/trading.html，2026-11-30 讀）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addTicks, formatPrice, isOnTick, limitPrices, normalizePrice, parsePrice, roundToTick, tickRule, tickSize } from '@istock/model';

const stock = tickRule('tw-stock');
const etf = tickRule('tw-etf');

test('草案 1.2 的例子：文字 "48.35" 與小數 48.35 都換成 4835', () => {
  assert.deepEqual(parsePrice('48.35', 2), { value: 4835, warnings: [] });
  assert.deepEqual(parsePrice(48.35, 2), { value: 4835, warnings: [] });
  assert.deepEqual(parsePrice('48.3', 2), { value: 4830, warnings: [] });
  assert.deepEqual(parsePrice('1050', 2), { value: 105000, warnings: [] });
  assert.deepEqual(parsePrice(0.29, 2), { value: 29, warnings: [] }); // 0.29 × 100 = 28.999…
});

test('沒有價格時沒有 value 這個欄位；來源用 0 代表沒有價格時也一樣，不是 0', () => {
  for (const input of [undefined, null, '', 0, '0', '0.00']) {
    const result = parsePrice(input, 2);
    assert.equal('value' in result, false, `輸入 ${JSON.stringify(input)}`);
  }
  for (const input of ['abc', '-1', '1.2.3', -5, Number.NaN, Infinity]) {
    const result = parsePrice(input, 2);
    assert.equal('value' in result, false);
    assert.equal(result.warnings[0]?.code, 'price.invalid');
  }
});

test('小數位數超過的四捨五入並警告', () => {
  const a = parsePrice('48.355', 2);
  assert.equal(a.value, 4836);
  assert.equal(a.warnings[0]?.code, 'price.precision');
  assert.deepEqual(parsePrice('48.3500', 2), { value: 4835, warnings: [] });
  assert.equal(parsePrice(48.354, 2).value, 4835);
  assert.equal(parsePrice(48.354, 2).warnings[0]?.code, 'price.precision');
});

test('不在升降單位上的價格（tw-stock 的 48.33）回警告，價格照樣回傳', () => {
  const result = normalizePrice(48.33, stock);
  assert.equal(result.value, 4833);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0]!.code, 'price.offTick');
  assert.deepEqual(normalizePrice('48.35', stock), { value: 4835, warnings: [] });
});

test('tw-stock 在 10、50、100、500、1000 元的上下', () => {
  const cases: [number, number][] = [
    [999, 1], [1000, 5], [4995, 5], [5000, 10], [9990, 10], [10000, 50], [49950, 50], [50000, 100], [99900, 100], [100000, 500],
  ];
  for (const [price, tick] of cases) assert.equal(tickSize(stock, price), tick, formatPrice(price, 2));
  const steps: [number, number, number][] = [
    [999, 1, 1000], [1000, -1, 999], [4995, 1, 5000], [5000, -1, 4995], [9990, 1, 10000], [10000, -1, 9990],
    [49950, 1, 50000], [50000, -1, 49950], [99900, 1, 100000], [100000, -1, 99900], [100000, 1, 100500], [998, 3, 1005],
  ];
  for (const [from, n, to] of steps) assert.equal(addTicks(stock, from, n), to, `${formatPrice(from, 2)} 走 ${n} 檔`);
  assert.equal(isOnTick(stock, 1003), false);
  assert.equal(isOnTick(stock, 1005), true);
  assert.equal(isOnTick(stock, 100250), false);
  assert.equal(roundToTick(stock, 4833, 'down'), 4830);
  assert.equal(roundToTick(stock, 4833, 'up'), 4835);
});

test('tw-etf 在 50 元的上下', () => {
  assert.equal(tickSize(etf, 4999), 1);
  assert.equal(tickSize(etf, 5000), 5);
  assert.equal(addTicks(etf, 4999, 1), 5000);
  assert.equal(addTicks(etf, 5000, 1), 5005);
  assert.equal(addTicks(etf, 5000, -1), 4999);
  assert.equal(isOnTick(etf, 4997), true);
  assert.equal(isOnTick(etf, 5001), false);
});

test('漲跌停：證交所的例子與跨過升降單位級距的例子', () => {
  // 證交所的例子：參考價 40.60 元，44.66 調成 44.65、36.54 調成 36.55。
  assert.deepEqual(limitPrices(stock, 4060), { limitUp: 4465, limitDown: 3655 });
  // 參考價 95.5：漲停 105.05 在 100 元以上那段（升降單位 0.5），往下調成 105.0；跌停 85.95（升降單位 0.1）往上調成 86.0。
  assert.deepEqual(limitPrices(stock, 9550), { limitUp: 10500, limitDown: 8600 });
  // 參考價 46.0：漲停 50.6 在 50 元以上那段（0.1），剛好在上面；跌停 41.4。
  assert.deepEqual(limitPrices(stock, 4600), { limitUp: 5060, limitDown: 4140 });
  assert.deepEqual(limitPrices(stock, 4800), { limitUp: 5280, limitDown: 4320 });
  assert.deepEqual(limitPrices(etf, 4800), { limitUp: 5280, limitDown: 4320 });
  // ETF 參考價 46.33：漲停 50.963 在 50 元以上那段（0.05）往下調成 50.95；跌停 41.697 往上調成 41.70。
  assert.deepEqual(limitPrices(etf, 4633), { limitUp: 5095, limitDown: 4170 });
  // 幅度未滿一分時以一分計，跌停最低到一分（同一頁的註 1）。
  assert.deepEqual(limitPrices(stock, 5), { limitUp: 6, limitDown: 4 });
  assert.deepEqual(limitPrices(stock, 1), { limitUp: 2, limitDown: 1 });
});

test('formatPrice', () => {
  assert.equal(formatPrice(4835, 2), '48.35');
  assert.equal(formatPrice(5, 2), '0.05');
  assert.equal(formatPrice(105000, 2), '1050.00');
});
