// 期貨一個交易日的累計量（src/day-totals.ts）：日盤從 0 重算與沒有重算兩種來源。數字是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros, marketDays } from '@istock/sdk';
import { createDayTotals } from '../src/day-totals.ts';

const days = marketDays('TAIFEX');
const at = (day: string, hour: number, minute = 0) => localToMicros('TAIFEX', day, hour, minute);
const all = (steps: [number, number][]) => {
  const totals = createDayTotals(days);
  return steps.map(([ts, volume]) => totals.add(ts, { volume, turnover: undefined }).volume);
};

test('沒有重算的照來源；重算的加上夜盤最後的（夜盤裡晚到、比較小的不算最後的）', () => {
  assert.deepEqual(all([[at('2026-12-15', 21), 500], [at('2026-12-16', 4), 700], [at('2026-12-16', 8, 45), 720]]), [500, 700, 720]);
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 3), 600], [at('2026-12-16', 8, 45), 20], [at('2026-12-16', 9), 30]]), [700, 600, 720, 730]);
});

test('日盤開了才晚到的夜盤成交照原樣，不影響日盤的合計；前一天晚到的也是', () => {
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 8, 45), 20], [at('2026-12-16', 4, 59), 710], [at('2026-12-16', 8, 46), 25]]), [700, 720, 710, 725]);
  assert.deepEqual(all([[at('2026-12-16', 13), 900], [at('2026-12-16', 15), 5], [at('2026-12-16', 13, 44), 950], [at('2026-12-16', 15, 1), 8]]), [900, 5, 950, 8]);
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 8, 45), 20], [at('2026-12-15', 13, 44), 950], [at('2026-12-16', 8, 46), 25]]), [700, 720, 950, 725]);
});

test('換日之後從頭算，不加昨天的；不在盤中的時間照原樣', () => {
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 8, 45), 20], [at('2026-12-16', 14, 20), 3], [at('2026-12-16', 15), 5], [at('2026-12-17', 8, 45), 2]]), [700, 720, 3, 5, 7]);
});

test('成交金額一起加；來源沒給的那一段當成 0', () => {
  const totals = createDayTotals(days);
  totals.add(at('2026-12-16', 4), { volume: 700, turnover: 7000 });
  assert.deepEqual(totals.add(at('2026-12-16', 8, 45), { volume: 20, turnover: undefined }), { volume: 720, turnover: 7000, restarted: true });
  assert.deepEqual(totals.add(at('2026-12-16', 8, 46), { volume: 30, turnover: 300 }), { volume: 730, turnover: 7300, restarted: true });
});
