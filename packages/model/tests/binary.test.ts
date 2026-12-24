// 1-3 二進位（docs/tasks/skeleton.md 第 1 段、docs/plans/core-formats.md 6.4）。
// 預期的位元組由另一支程式（Python 的 struct 與 json）照 binary.ts 開頭寫的排法產生，貼在這裡；不是用同一支編碼器再算一次。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeBars, decodeSnapshots, decodeTable, encodeBars, encodeSnapshots, encodeTable } from '@istock/model';
import type { Bar, Snapshot } from '@istock/model';

const START = 1796086800000000;
const bar = (i: number, o: Partial<Bar>): Bar => ({
  type: 'bar', v: 0, source: 'sim', instrument: 'SIM:A001', interval: '1m', final: true,
  start: START + i * 60_000_000, tradingDay: '2026-12-01', ts: 0, open: 0, high: 0, low: 0, close: 0, volume: 0, ...o,
});
const BARS: Bar[] = [
  bar(0, { open: 4800, high: 4815, low: 4795, close: 4810, volume: 12000, turnover: 577500, ts: START + 59_000_000 }),
  bar(1, { open: 4810, high: 4820, low: 4805, close: 4805, volume: 5000, turnover: 240600, ts: START + 119_500_000 }),
  bar(2, { open: 4805, high: 4810, low: 4800, close: 4810, volume: 3000, ts: START + 179_999_999 }),
];
const EXPECTED = [
  '4953544b930100007b22666f726d6174223a302c2274797065223a22626172222c2276223a302c22726f7773223a332c',
  '22636f6d6d6f6e223a7b22736f75726365223a2273696d222c22696e737472756d656e74223a2253494d3a4130303122',
  '2c22696e74657276616c223a22316d222c2266696e616c223a747275657d2c22636f6c756d6e73223a5b7b226e616d65',
  '223a227374617274222c2274797065223a22663634227d2c7b226e616d65223a2274726164696e67446179222c227479',
  '7065223a22663634227d2c7b226e616d65223a226f70656e222c2274797065223a22663634227d2c7b226e616d65223a',
  '2268696768222c2274797065223a22663634227d2c7b226e616d65223a226c6f77222c2274797065223a22663634227d',
  '2c7b226e616d65223a22636c6f7365222c2274797065223a22663634227d2c7b226e616d65223a22766f6c756d65222c',
  '2274797065223a22663634227d2c7b226e616d65223a227475726e6f766572222c2274797065223a22663634227d2c7b',
  '226e616d65223a227473222c2274797065223a22663634227d5d7d00000000000090cc2e2086194300ac1a3d20861943',
  '00c8684b208619430000001095527341000000109552734100000010955273410000000000c0b2400000000000cab240',
  '0000000000c5b2400000000000cfb2400000000000d4b2400000000000cab2400000000000bbb2400000000000c5b240',
  '0000000000c0b2400000000000cab2400000000000c5b2400000000000cab240000000000070c740000000000088b340',
  '000000000070a74000000000b89f214100000000c05e0d41000000000000f87f00a3dd3c2086194380434a4b20861943',
  'fce3b65920861943',
].join('');

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

test('3 根 K 棒、其中一格沒有值：編出來的位元組和寫死的逐位元組相同', () => {
  assert.equal(hex(encodeBars(BARS)), EXPECTED);
});

test('解回來和原本的一樣；沒有值的那一格是 NaN、物件裡沒有那個欄位', () => {
  const bytes = Uint8Array.from(Buffer.from(EXPECTED, 'hex'));
  assert.deepEqual(decodeBars(bytes), BARS);
  const table = decodeTable(bytes);
  assert.equal(table.rows, 3);
  assert.ok(table.columns.turnover instanceof Float64Array);
  assert.ok(Number.isNaN((table.columns.turnover as Float64Array)[2]));
  assert.equal((table.columns.close as Float64Array)[1], 4805);
});

test('沒對齊的輸入也解得開（會複製）', () => {
  const bytes = encodeBars(BARS);
  const shifted = new Uint8Array(bytes.length + 3);
  shifted.set(bytes, 3);
  assert.deepEqual(decodeBars(shifted.subarray(3)), BARS);
});

test('壞掉的資料丟出錯誤', () => {
  const bytes = encodeBars(BARS);
  assert.throws(() => decodeTable(bytes.subarray(0, bytes.length - 8)), /超出長度/);
  assert.throws(() => decodeTable(Uint8Array.from([...bytes, 0])), /多的位元組/);
  const wrong = Uint8Array.from(bytes); wrong[0] = 0;
  assert.throws(() => decodeTable(wrong), /ISTK/);
  assert.throws(() => encodeBars([BARS[0]!, { ...BARS[1]!, source: 'core' }]), /source/);
});

/** 測試用的亂數：固定種子，只用整數運算。 */
function rng(seed: number) {
  let s = seed >>> 0;
  return (n: number) => { s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return s % n; };
}

test('隨機的 1,000 份編了再解都一樣（K 棒與快照）', () => {
  const r = rng(20261201);
  for (let k = 0; k < 1000; k++) {
    const rows = r(6);
    const instrument = `SIM:A` + String(1 + r(999)).padStart(3, '0');
    const bars: Bar[] = Array.from({ length: rows }, (_, i) => {
      const b: Bar = {
        type: 'bar', v: 0, source: 'sim', instrument, interval: '1m', final: true, start: START + i * 60_000_000,
        tradingDay: '2026-12-01', ts: START + i * 60_000_000 + r(60_000_000), open: 1 + r(200000), high: 1 + r(200000),
        low: 1 + r(200000), close: 1 + r(200000), volume: r(2 ** 31) * 1000,
      };
      if (r(4)) b.turnover = r(2 ** 31) * 2 ** 20 + r(2 ** 20);
      return b;
    });
    assert.deepEqual(decodeBars(encodeBars(bars)), bars);
    const snapshots: Snapshot[] = Array.from({ length: rows }, (_, i) => {
      const s: Snapshot = { type: 'snapshot', v: 0, source: 'sim', instrument: `SIM:模擬` + i + 'x'.repeat(r(4)), ts: START + r(1e9), tradingDay: '2026-12-01', referencePrice: 1 + r(1e6), volume: r(1e9) };
      for (const f of ['last', 'open', 'high', 'low', 'turnover', 'bidPrice', 'bidSize', 'askPrice', 'askSize', 'trialPrice'] as const) if (r(2)) s[f] = r(1e9);
      return s;
    });
    assert.deepEqual(decodeSnapshots(encodeSnapshots(snapshots)), snapshots);
  }
});

test('快照少了選填的欄（加 trialPrice 之前的伺服器編的）照樣解得開，那一欄當成沒有', () => {
  const bytes = encodeTable({
    type: 'snapshot', v: 0, common: { source: 'core' }, columns: [
      { name: 'instrument', type: 'str', values: ['SIM:A001'] },
      ...(['ts', 'tradingDay', 'referencePrice', 'last', 'volume'] as const).map((name) => ({ name, type: 'f64' as const, values: [name === 'tradingDay' ? 20261201 : name === 'last' ? 4835 : 1000] })),
    ],
  });
  assert.deepEqual(decodeSnapshots(bytes), [{ type: 'snapshot', v: 0, source: 'core', instrument: 'SIM:A001', ts: 1000, tradingDay: '2026-12-01', referencePrice: 1000, volume: 1000, last: 4835 }]);
});

test('字串欄與空的表', () => {
  const bytes = encodeTable({ type: 'x', v: 0, common: {}, columns: [{ name: 's', type: 'str', values: ['', '模擬一號', 'a'] }, { name: 'n', type: 'f64', values: [1, NaN, -2.5] }] });
  assert.equal(bytes.length % 8, 0);
  const table = decodeTable(bytes);
  assert.deepEqual(table.columns.s, ['', '模擬一號', 'a']);
  assert.deepEqual([...(table.columns.n as Float64Array)], [1, NaN, -2.5]);
  assert.deepEqual(decodeBars(encodeBars([])), []);
});

test('regularLast（美股的正規盤收盤價）：有值才多一欄；整批都沒有時不放那一欄', () => {
  const plain: Snapshot = { type: 'snapshot', v: 0, source: 'core', instrument: 'SIM:A001', ts: 1000, tradingDay: '2026-12-01', referencePrice: 1000, volume: 1000, last: 4835 };
  const us: Snapshot = { ...plain, instrument: 'US:SPY', regularLast: 4800 };
  assert.deepEqual(decodeSnapshots(encodeSnapshots([plain, us])), [plain, us]);
  assert.ok(Buffer.from(encodeSnapshots([us])).includes('regularLast'));
  assert.ok(!Buffer.from(encodeSnapshots([plain])).includes('regularLast'));
});
