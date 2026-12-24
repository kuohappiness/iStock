// 畫面上寫的代號與量那一格（src/display.ts）：預期值是手寫的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chartTime, formatClock, formatLots, formatQuoteVolume, formatYi, localToMicros, shownSymbol, volumeUnit } from '../src/index.ts';
import type { InstrumentId } from '../src/index.ts';

test('shownSymbol：有商品資料照 symbol（指數 TAIEX），沒有或空的退回代碼冒號後面那段', () => {
  const id = 'SIM:IX0001' as InstrumentId;
  assert.equal(shownSymbol(id, { symbol: 'TAIEX' }), 'TAIEX');
  assert.equal(shownSymbol(id, undefined), 'IX0001');
  assert.equal(shownSymbol(id, { symbol: '' }), 'IX0001');
  // 看不懂的代碼不丟例外，照原樣寫
  assert.equal(shownSymbol('garbage' as InstrumentId, undefined), 'garbage');
  assert.equal(shownSymbol('SIM:' as InstrumentId, undefined), 'SIM:');
});

test('成交金額寫成億（大盤指數的量欄）：100 億以上整數、以下一位小數、千分位；沒有是 —', () => {
  assert.equal(formatYi(345_678_000_000), '3,457億');
  assert.equal(formatYi(1_234_000_000), '12.3億');
  assert.equal(formatYi(0), '0.0億');
  assert.equal(formatYi(65_432_000_000), '654億', '櫃買常見的 100～1,000 億');
  assert.equal(formatYi(9_996_000_000), '100億', '進位到 100 億寫整數');
  assert.equal(formatYi(9_994_000_000), '99.9億');
  assert.equal(formatYi(345_678_000_000, false), '3,457');
  assert.equal(formatYi(undefined), '—');
});

test('量的單位：期貨是口、不換算；其他的（清單還沒到也一樣）一張 1,000 股，不足一張捨去', () => {
  assert.deepEqual([volumeUnit({ kind: 'future' }), volumeUnit({ kind: 'etf' }), volumeUnit(undefined)], [{ name: '口', size: 1 }, { name: '張', size: 1000 }, { name: '張', size: 1000 }]);
  assert.deepEqual(volumeUnit({ kind: 'future', instrument: 'TAIFEX:TXFR1' }), { name: '口', size: 1 }, '期貨的 lotSize 也是 1，還是寫口');
  assert.deepEqual([formatLots(85_321, { kind: 'future' }), formatLots(85_321, { kind: 'stock' }), formatLots(85_321), formatLots(undefined, { kind: 'future' })], ['85,321', '85', '85', '—']);
});

test('量那一格：指數寫成交金額（億），期貨寫口，股票寫張', () => {
  assert.equal(formatQuoteVolume({ volume: 85_321, turnover: 1e12, future: true }), '85,321');
  assert.equal(formatQuoteVolume({ volume: 1_234_000, turnover: 999_000_000_000 }), '1,234');
  assert.equal(formatQuoteVolume({ volume: 1_234_000, turnover: 123_400_000_000, index: true }), '1,234億');
  assert.equal(formatQuoteVolume({ volume: 1_234_000, index: true }), '—');
  assert.equal(formatQuoteVolume(undefined), '—');
});

test('量的單位：美股是股、不換算；商品清單只有種類、台股與看不懂的代碼照舊是張', () => {
  const us = { kind: 'etf', instrument: 'US:SPY' as InstrumentId };
  assert.deepEqual(volumeUnit(us), { name: '股', size: 1 });
  assert.equal(formatLots(1_234, us), '1,234');
  for (const [kind, instrument] of [['stock', 'TWSE:0000A1'], ['etf', 'SIM:A001'], ['index', 'SIM:IX0001'], ['index', 'US:X'], ['warrant', 'US:X'], ['stock', 'garbage']] as const) {
    assert.equal(volumeUnit({ kind, instrument }).name, '張', `${kind} ${instrument}`);
  }
  assert.equal(formatQuoteVolume({ instrument: 'US:SPY', volume: 1_234 }), '1,234');
  assert.equal(formatQuoteVolume({ instrument: 'TWSE:0000A1', volume: 1_234_000 }), '1,234');
  assert.equal(formatQuoteVolume({ instrument: 'TAIFEX:TXFR1', volume: 321, future: true }), '321');
});

test('時間：美股寫台北時間，冬天 22:30、夏天 21:30 開盤；台股照舊', () => {
  const open = (day: string) => localToMicros('US', day, 9, 30);
  assert.deepEqual(['2027-03-12', '2027-03-15', '2027-11-05', '2027-11-08'].map((d) => formatClock(open(d), 'US:SPY')), ['22:30', '21:30', '21:30', '22:30']);
  assert.equal(formatClock(localToMicros('US', '2026-12-15', 16, 0, 3), 'US:SPY', true), '05:00:03');
  assert.equal(formatClock(localToMicros('TWSE', '2026-12-15', 9, 0, 5), 'TWSE:0000A1', true), '09:00:05');
});

test('圖上的時間：分 K 是台北時間，日、週、月 K 是交易日那一天的 00:00（和台股的同一格）', () => {
  const shown = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 16);
  const midnight = localToMicros('US', '2026-12-15', 0, 0);
  assert.equal(shown(chartTime(localToMicros('US', '2026-12-15', 9, 30), 'US:SPY')), '2026-12-15T22:30');
  assert.equal(shown(chartTime(localToMicros('US', '2027-07-01', 9, 30), 'US:SPY', '5m')), '2027-07-01T21:30');
  // 夜盤裡美東 00:00 的那一根分 K 照樣是台北時間，不會被當成日 K
  assert.equal(shown(chartTime(midnight, 'US:SPY', '1m')), '2026-12-15T13:00');
  const tw = localToMicros('TWSE', '2026-12-15', 0, 0);
  for (const interval of ['1d', '1w', '1mo']) {
    assert.equal(shown(chartTime(midnight, 'US:SPY', interval)), '2026-12-15T00:00', interval);
    assert.equal(chartTime(midnight, 'US:SPY', interval), chartTime(tw, 'TWSE:0000A1', interval), interval);
  }
  assert.equal(chartTime(tw, 'TWSE:0000A1'), chartTime(tw, 'TWSE:0000A1', '1d'));
});
