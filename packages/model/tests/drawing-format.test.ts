// 畫線第 1 段：線的格式與檢查（DR-1-6），範例清單的往返與冪等，與個人資料不外流（docs/tasks/drawing.md 3.2）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros, venueSchedule } from '@istock/model';
import { basisConverter, checkDrawing, checkStyle, DRAWING_KINDS, DRAWING_POINTS, drawingPricesAt, isFixedPrice, placeDrawing, slotView, STROKES, strokeOf, tradingMinuteAxis, withStroke } from '@istock/model/drawing';
import type { Drawing } from '@istock/model/drawing';
import { DRAWING_EXAMPLES } from './drawing-examples.ts';

const good = (): Record<string, unknown> => structuredClone(DRAWING_EXAMPLES[0]) as unknown as Record<string, unknown>;
const code = (value: unknown) => {
  const r = checkDrawing(value);
  return r.ok ? 'ok' : r.code;
};

test('範例清單：每一種線都有，每一份都合格；寫成 JSON 再讀回來一樣，檢查兩次一樣（往返與冪等）', () => {
  assert.deepEqual([...new Set(DRAWING_EXAMPLES.map((d) => d.kind))].sort(), [...DRAWING_KINDS].sort());
  for (const example of DRAWING_EXAMPLES) {
    const copy = JSON.parse(JSON.stringify(example));
    const first = checkDrawing(copy);
    assert.ok(first.ok, `${example.id}：${first.ok ? '' : first.code}`);
    assert.deepEqual(first.drawing, example);
    const again = checkDrawing(JSON.parse(JSON.stringify(first.drawing)));
    assert.ok(again.ok);
    assert.deepEqual(again.drawing, first.drawing);
    assert.equal(example.points.length, DRAWING_POINTS[example.kind]);
  }
});

test('DR-1-6 擋下：錨點數不對、顏色是色碼、文字超過 200 字、未知的 kind 與 basis', () => {
  const trend = good();
  assert.equal(code({ ...trend, points: [(trend.points as unknown[])[0]] }), 'badPoints', '趨勢線只有一個錨點');
  assert.equal(code({ ...trend, points: [...(trend.points as unknown[]), (trend.points as unknown[])[0]] }), 'badPoints', '趨勢線三個錨點');
  assert.equal(code({ ...trend, kind: 'channel' }), 'badPoints', '通道要三個錨點');
  for (const color of ['#ff0000', '#F00', 'rgb(255,0,0)', 'red', 'c0', 'c100', 'C1', 'var(--up)']) {
    assert.equal(code({ ...trend, style: { color, width: 1, dash: 'solid' } }), 'badColor', color);
  }
  assert.equal(code({ ...trend, text: '字'.repeat(200) }), 'ok', '200 個字可以');
  assert.equal(code({ ...trend, text: '😀'.repeat(200) }), 'ok', '200 個表情符號（每個佔兩個 UTF-16 單位）也是 200 字');
  assert.equal(code({ ...trend, text: '字'.repeat(201) }), 'textTooLong');
  assert.equal(code({ ...trend, text: '😀'.repeat(201) }), 'textTooLong');
  assert.equal(code({ ...trend, kind: 'fibonacci' }), 'unknownKind');
  assert.equal(code({ ...trend, kind: 'Trend' }), 'unknownKind');
  assert.equal(code({ ...trend, basis: 'adjust' }), 'unknownBasis');
  assert.equal(code({ ...trend, basis: undefined }), 'unknownBasis');
});

test('DR-1-6 其他欄位：每一種錯各擋在自己的原因', () => {
  const trend = good();
  const pts = trend.points as Record<string, unknown>[];
  const cases: [string, unknown, string][] = [
    ['不是物件', 'trend', 'badShape'],
    ['陣列', [trend], 'badShape'],
    ['type', { ...trend, type: 'bar' }, 'badType'],
    ['v', { ...trend, v: 1 }, 'badVersion'],
    ['id 太短', { ...trend, id: 'a1' }, 'badId'],
    ['id 有空白', { ...trend, id: 'abc def ghi' }, 'badId'],
    ['代號', { ...trend, instrument: '9101' }, 'badInstrument'],
    ['市場不認得', { ...trend, instrument: 'XX:9101' }, 'badInstrument'],
    ['錨點不是物件', { ...trend, points: [1, 2] }, 'badPoints'],
    ['趨勢線沒有時間', { ...trend, points: [{ p: 1 }, pts[1]] }, 'badTime'],
    ['時間是小數', { ...trend, points: [{ ...pts[0], t: 1.5 }, pts[1]] }, 'badTime'],
    ['時間是負的', { ...trend, points: [{ ...pts[0], t: -1 }, pts[1]] }, 'badTime'],
    ['時間太大', { ...trend, points: [{ ...pts[0], t: 2 ** 52 }, pts[1]] }, 'badTime'],
    ['價格是 0', { ...trend, points: [{ ...pts[0], p: 0 }, pts[1]] }, 'badPrice'],
    ['價格是 NaN', { ...trend, points: [{ ...pts[0], p: Number.NaN }, pts[1]] }, 'badPrice'],
    ['價格是文字', { ...trend, points: [{ ...pts[0], p: '100' }, pts[1]] }, 'badPrice'],
    ['吸附的週期不對', { ...trend, points: [{ ...pts[0], snap: { at: 'high', span: '2h' } }, pts[1]] }, 'badSnap'],
    ['吸附的價位不對', { ...trend, points: [{ ...pts[0], snap: { at: 'mid', span: '1d' } }, pts[1]] }, 'badSnap'],
    ['固定價格的水平線不能吸附', { ...trend, kind: 'hline', points: [{ p: 100, snap: { at: 'high', span: '1d' } }] }, 'badTime'],
    ['粗細 0', { ...trend, style: { color: 'c1', width: 0, dash: 'solid' } }, 'badStyle'],
    ['粗細 5', { ...trend, style: { color: 'c1', width: 5, dash: 'solid' } }, 'badStyle'],
    ['線型', { ...trend, style: { color: 'c1', width: 1, dash: 'wavy' } }, 'badStyle'],
    ['延伸', { ...trend, style: { color: 'c1', width: 1, dash: 'solid', extend: 'up' } }, 'badStyle'],
    ['沒有樣式', { ...trend, style: undefined }, 'badStyle'],
    ['文字不是字串', { ...trend, text: 5 }, 'badText'],
    ['文字有控制字元', { ...trend, text: 'a\u0007b' }, 'badText'],
    ['文字有半個字', { ...trend, text: 'a\ud800b' }, 'badText'],
    ['文字註記沒有字', { ...trend, kind: 'text', points: [pts[0]], text: '  ' }, 'badText'],
    ['買賣點沒有買賣', { ...trend, kind: 'mark', points: [pts[0]] }, 'badSide'],
    ['買賣點寫錯', { ...trend, kind: 'mark', points: [pts[0]], side: 'long' }, 'badSide'],
    ['週期空的', { ...trend, intervals: [] }, 'badIntervals'],
    ['週期重複', { ...trend, intervals: ['1d', '1d'] }, 'badIntervals'],
    ['週期不認得', { ...trend, intervals: ['3h'] }, 'badIntervals'],
    ['週期 241 分', { ...trend, intervals: ['241m'] }, 'badIntervals'],
    ['鎖定不是真假', { ...trend, locked: 'no' }, 'badFlags'],
    ['隱藏沒寫', { ...trend, hidden: undefined }, 'badFlags'],
    ['版本是負的', { ...trend, revision: -1 }, 'badRevision'],
    ['更新時間', { ...trend, updatedAt: 'now' }, 'badRevision'],
    ['太大', { ...trend, extra: 'x'.repeat(5000) }, 'tooLarge'],
  ];
  for (const [what, value, expected] of cases) assert.equal(code(value), expected, what);
  // 文字可以換行；固定價格的水平線沒有時間可以
  assert.equal(code({ ...trend, text: '第一行\n第二行' }), 'ok');
  assert.equal(code({ ...trend, kind: 'hline', points: [{ p: 55000 }] }), 'ok');
  assert.ok(isFixedPrice({ kind: 'hline', points: [{ p: 55000 }] }));
  assert.ok(!isFixedPrice({ kind: 'hline', points: [{ t: 1, p: 55000 }] }));
  assert.ok(!isFixedPrice({ kind: 'text', points: [{ p: 55000 }] }), '只有水平線有固定價格');
});

test('細的線（style.px）：width 留進位的整數給舊裝置；px 和 width 對不起來時照 width；不合的 px 擋下', () => {
  const trend = good();
  const base = { color: 'c1', width: 1, dash: 'solid' } as const;
  for (const px of [0.5, 1, 4]) assert.equal(code({ ...trend, style: { ...base, px } }), 'ok', String(px));
  for (const px of [0, -1, 4.5, Number.NaN, Infinity, '0.5', null]) assert.equal(code({ ...trend, style: { ...base, px } }), 'badStyle', String(px));
  assert.equal(strokeOf({ width: 2 }), 2, '沒有 px 的舊線照原本的粗細');
  assert.equal(strokeOf({ width: 1, px: 0.5 }), 0.5);
  assert.equal(strokeOf({ width: 3, px: 0.5 }), 3, '舊裝置把 width 改成 3：照 3');
  assert.deepEqual(withStroke({ ...base, extend: 'both' }, 0.5), { ...base, width: 1, px: 0.5, extend: 'both' });
  assert.deepEqual(withStroke({ ...base, px: 0.5 }, 3), { ...base, width: 3 }, '換成整數：不留 px');
  assert.deepEqual([...STROKES], [0.5, 1, 1.5, 2, 3, 4]);
  for (const w of STROKES) {
    const style = withStroke(base, w);
    assert.ok(Number.isInteger(style.width) && style.width >= 1 && style.width <= 4, '舊裝置收得下的 width');
    assert.equal(strokeOf(style), w);
    assert.equal(checkStyle(style), undefined);
  }
  assert.equal(checkStyle(undefined), 'badStyle');
  assert.equal(checkStyle({ ...base, color: '#ff0000' }), 'badColor');
});

test('DR-1-6 不認得的新欄位保留不丟（最外層、錨點、樣式、吸附裡的都一樣）', () => {
  const value = { ...good(), glow: { strength: 2 }, future: [1, 2, 3] } as Record<string, unknown>;
  value.style = { ...(value.style as object), shadow: true };
  value.points = [{ ...(value.points as Record<string, unknown>[])[0], note: 'x', snap: { at: 'high', span: '1d', minute: 3 } }, (value.points as unknown[])[1]];
  const result = checkDrawing(JSON.parse(JSON.stringify(value)));
  assert.ok(result.ok);
  const out = JSON.parse(JSON.stringify(result.drawing));
  assert.deepEqual(out.glow, { strength: 2 });
  assert.deepEqual(out.future, [1, 2, 3]);
  assert.equal(out.style.shadow, true);
  assert.equal(out.points[0].note, 'x');
  assert.equal(out.points[0].snap.minute, 3);
});

test('線的文字是個人的資料：檢查、擺到圖上、算線價都不寫 log，結果裡也沒有那段文字', () => {
  const noteText = '自編的私人筆記 9101 停損';
  const calls: unknown[][] = [];
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const k of Object.keys(saved) as (keyof typeof saved)[]) console[k] = (...args: unknown[]) => { calls.push(args); };
  try {
    const drawing = { ...DRAWING_EXAMPLES[0]!, text: noteText } as Drawing;
    const results: unknown[] = [];
    results.push(checkDrawing(drawing));
    results.push(checkDrawing({ ...drawing, text: noteText.repeat(20) }));
    results.push(checkDrawing({ ...drawing, kind: 'bogus' }));
    results.push(checkDrawing({ ...drawing, text: `${noteText}\u0000` }));
    const axis = tradingMinuteAxis(venueSchedule('SIM'));
    const ctx = { axis, basis: basisConverter(axis) };
    results.push(drawingPricesAt(drawing, localToMicros('SIM', '2026-03-03', 10), ctx));
    const view = slotView(axis, '1d', ['2026-03-02', '2026-03-03', '2026-03-04'].map((d) => localToMicros('SIM', d)));
    results.push(placeDrawing(drawing, view, ctx, 'raw'));
    // 換不了基準、錨點數不對這些出錯的路也走一次
    results.push(placeDrawing({ ...drawing, basis: 'futures-continuous' }, view, ctx, 'raw'));
    results.push(drawingPricesAt({ ...drawing, points: [] }, 0, ctx));
    for (const r of results.slice(1)) assert.ok(!JSON.stringify(r ?? null).includes('私人筆記'));
  } finally {
    Object.assign(console, saved);
  }
  assert.deepEqual(calls, [], '沒有任何 log');
});

test('DR-1-6 邊界（第 1 輪獨立查核補的）：編號、價格上限、粗細、控制字元、週期個數、整條的位元組、錨點不是物件', () => {
  const trend = good();
  const pts = trend.points as Record<string, unknown>[];
  // 編號：8～64 個英數、_、-，整串都要合（結尾接換行或斜線不行）
  assert.equal(code({ ...trend, id: 'a'.repeat(64) }), 'ok');
  assert.equal(code({ ...trend, id: 'a'.repeat(65) }), 'badId');
  assert.equal(code({ ...trend, id: 'abcdefgh\n' }), 'badId');
  assert.equal(code({ ...trend, id: 'abcdefgh/x' }), 'badId');
  // 價格：大於 0、小於 2^52，可以有小數
  assert.equal(code({ ...trend, points: [{ ...pts[0], p: 2 ** 52 - 1 }, pts[1]] }), 'ok');
  assert.equal(code({ ...trend, points: [{ ...pts[0], p: 2 ** 52 }, pts[1]] }), 'badPrice');
  assert.equal(code({ ...trend, points: [{ ...pts[0], p: 0.5 }, pts[1]] }), 'ok');
  // 粗細只收整數 1～4
  assert.equal(code({ ...trend, style: { color: 'c1', width: 1.5, dash: 'solid' } }), 'badStyle');
  // 換行以外的控制字元都不收（含 C1 控制字元與 Unicode 的行、段落分隔）
  for (const ch of ['\u0000', '\t', '\r', '\u007f', '\u0085', '\u009f', '\u2028', '\u2029']) {
    assert.equal(code({ ...trend, text: `前高${ch}壓力` }), 'badText', `U+${ch.codePointAt(0)!.toString(16)}`);
  }
  assert.equal(code({ ...trend, text: '前高\n壓力' }), 'ok');
  // 自己勾的週期最多 12 個
  const twelve = ['1m', '2m', '3m', '5m', '10m', '15m', '30m', '60m', '120m', '1d', '1w', '1mo'];
  assert.equal(code({ ...trend, intervals: twelve }), 'ok');
  assert.equal(code({ ...trend, intervals: [...twelve, '240m'] }), 'badIntervals');
  // 整條 4 KB 算的是 UTF-8 的位元組：中文一個字 3 個位元組，字數沒過、位元組過了也擋
  assert.equal(code({ ...trend, future: '字'.repeat(1100) }), 'ok', '1,100 個字、3,300 個位元組加上其他欄位，在 4 KB 以內');
  assert.equal(code({ ...trend, future: '字'.repeat(1400) }), 'tooLarge', '1,400 個字、4,200 個位元組');
  // 寫不成 JSON 的（之後的欄位放了 BigInt、自己指到自己）：回原因的代碼，不丟例外
  assert.equal(code({ ...trend, future: 1n }), 'badShape');
  const loop: Record<string, unknown> = { ...trend };
  loop.self = loop;
  assert.equal(code(loop), 'badShape');
  // 錨點不是物件：回原因的代碼，不丟例外
  for (const bad of [null, 1, 'x', [], undefined]) assert.equal(code({ ...trend, points: [bad, pts[1]] }), 'badPoints', String(bad));
});
