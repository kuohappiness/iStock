// 線擺到圖上與畫（畫線第 4 段，modules/drawing/src/core/scene.ts）：同步空格的畫法、一條壞線只跳過那一條、同樣子的一次畫。
// 圖面的畫面（SurfaceView）與畫布都是假的；代號是虛構的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SurfaceView } from '@istock/sdk';
import { Batches, distanceTo, projectSeg, projection } from '../src/core/scene.ts';
import type { Seg } from '../src/core/scene.ts';

/** 每根 10 點寬；gaps 裡的 i 表示第 i 根和第 i+1 根之間多空 30 點（兩張同步、別檔有交易這一檔沒有）。價格 100～200 對到縱座標 400～0。 */
function view(gaps: number[] = [], width = 400): SurfaceView {
  const shift = (i: number) => gaps.filter((g) => g < i).length * 30;
  const xOf = (s: number) => s * 10 + shift(Math.ceil(s)) + 5;
  return {
    width, height: 400, barSpacing: 10, visible: { from: 0, to: 19 },
    xOf,
    slotAt: (x) => {
      for (let i = -50; i < 100; i++) {
        if (x < xOf(i) + 5) return Math.max(i - 0.5, (x - xOf(i)) / 10 + i);
        if (x < xOf(i + 1) - 5) return i + 0.5;
      }
      return 100;
    },
    yOf: (p) => 400 - (p - 100) * 4,
    priceAt: (y) => 100 + (400 - y) / 4,
  };
}

/** 折線在橫座標 x 的縱座標（線性內插）。 */
function yAt(line: number[], x: number): number {
  for (let k = 0; k + 3 < line.length; k += 2) {
    const [x0, y0, x1, y1] = [line[k]!, line[k + 1]!, line[k + 2]!, line[k + 3]!];
    if (x >= x0 - 1e-9 && x <= x1 + 1e-9) return x1 === x0 ? y0 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return NaN;
}

test('沒有空格：一段就是兩個點（不一根一根看）', () => {
  const pr = projection(view())!;
  assert.deepEqual(pr.kinks, []);
  const seg: Seg = { a: 120, b: 2, from: 2, to: 8, ext: false };
  const line = projectSeg(seg, pr)!;
  assert.equal(line.length, 4);
  assert.deepEqual(line, [25, 400 - (124 - 100) * 4, 85, 400 - (136 - 100) * 4]);
});

test('backlog 第 3 段 同步空格：每一根 K 棒中心上的線價和底層算的一樣（空格裡畫一小段水平線）', () => {
  const v = view([4, 9]);
  const pr = projection(v)!;
  assert.deepEqual(pr.kinks.map((k) => k.s), [4.5, 9.5], '兩個空格');
  const seg: Seg = { a: 120, b: 2, from: 1, to: 15, ext: false };
  const line = projectSeg(seg, pr)!;
  for (let i = 1; i <= 15; i++) {
    const want = v.yOf(120 + 2 * i)!;
    assert.ok(Math.abs(yAt(line, v.xOf(i)) - want) < 1e-9, `第 ${i} 根：${yAt(line, v.xOf(i))} / ${want}`);
  }
  // 空格裡是水平的（那段時間這一檔沒有交易，線價不變）
  const k = pr.kinks[0]!;
  assert.equal(yAt(line, k.left), yAt(line, k.right));
  assert.equal(yAt(line, (k.left + k.right) / 2), v.yOf(120 + 2 * 4.5));
  // 直接連兩端的話，第 3 根會差（這一列要修的就是這個）
  const straight = [v.xOf(1), v.yOf(122)!, v.xOf(15), v.yOf(150)!];
  assert.ok(Math.abs(yAt(straight, v.xOf(3)) - v.yOf(126)!) > 1, '不照空格畫時第 3 根的線價不對');
});

test('整段在畫面外不畫；線上的點到線的距離是 0', () => {
  const pr = projection(view())!;
  assert.equal(projectSeg({ a: 500, b: 0, from: 0, to: 10, ext: false }, pr), undefined, '整段在畫面上面');
  assert.equal(projectSeg({ a: 120, b: 0, from: 60, to: 80, ext: false }, pr), undefined, '整段在畫面右邊外面');
  const line = projectSeg({ a: 120, b: 2, from: 2, to: 8, ext: false }, pr)!;
  assert.equal(distanceTo(line, 55, yAt(line, 55)), 0);
  assert.ok(Math.abs(distanceTo(line, 55, yAt(line, 55) + 10) - 10 / Math.hypot(1, 0.8)) < 1e-9);
});

test('一個實際的點寬：同樣的顏色、粗細、線型、透明度合成一筆路徑（一次 stroke）；水平、垂直線對齊實際的點', () => {
  const calls: string[] = [];
  const ctx = new Proxy({}, {
    get: (_t, name: string) => (name === 'save' || name === 'restore' || name === 'beginPath' || name === 'stroke' || name === 'moveTo' || name === 'lineTo' || name === 'setLineDash'
      ? (...args: unknown[]) => { calls.push(`${name}(${args.map((a) => (Array.isArray(a) ? `[${a.join(',')}]` : String(a))).join(',')})`); }
      : undefined),
    set: (_t, name: string, value: unknown) => { calls.push(`${name}=${String(value)}`); return true; },
  });
  const b = new Batches();
  b.begin();
  b.add('#111', 1, 'solid', 1, [0, 10, 100, 10]);
  b.add('#111', 1, 'solid', 1, [0, 20, 100, 30]);
  b.add('#222', 2, 'dash', 0.5, [0, 40, 100, 40]);
  b.add('#111', 1, 'solid', 1, [50, 0, 50, 100]);
  b.flush({ context: ctx as CanvasRenderingContext2D, pixelRatio: { x: 1.5, y: 1.5 }, width: 300, height: 600, view: view() });
  assert.equal(calls.filter((c) => c === 'stroke()').length, 2, '兩種樣子、兩次 stroke（粗的那一種只有一條）');
  // 1.5 倍、1 點寬 → 實際 1 點寬（bitmapWidth 和圖表一樣取整）；水平線的縱座標對齊到那一列的中間（奇數寬是 .5）
  assert.ok(calls.includes('moveTo(0,15.5)') && calls.includes('lineTo(150,15.5)'), `水平線在實際的點上：${calls.join(' ')}`);
  assert.ok(calls.includes('moveTo(0,30)') && calls.includes('lineTo(150,45)'), '斜線照乘像素比');
  assert.ok(calls.includes('setLineDash([9,6])'), '虛線照像素比放大');
  assert.ok(calls.includes('moveTo(75.5,0)') && calls.includes('lineTo(75.5,150)'), '垂直線也對齊實際的點');
});

test('比較粗的線一條一條畫（合成一筆時瀏覽器算重疊很慢）', () => {
  let strokes = 0;
  const ctx = new Proxy({}, { get: (_t, name: string) => (name === 'stroke' ? () => { strokes++; } : () => undefined), set: () => true });
  const b = new Batches();
  b.begin();
  for (let i = 0; i < 5; i++) b.add('#111', 2, 'solid', 1, [0, i * 10, 100, i * 10 + 5]);
  for (let i = 0; i < 5; i++) b.add('#111', 1, 'solid', 1, [0, i * 10, 100, i * 10 + 5]);
  assert.equal(b.flush({ context: ctx as CanvasRenderingContext2D, pixelRatio: { x: 1.5, y: 1.5 }, width: 300, height: 600, view: view() }), 6, '2 點寬（實際 3 點）五條各一次、1 點寬五條一次');
});

test('第 5 段：通道兩條邊之間填色的多邊形（上面那條由左到右、下面那條由右到左）；只有一條邊時沒有', async () => {
  const { fillPolygon } = await import('../src/core/scene.ts');
  const parts = [
    { line: [0, 10, 100, 20], ext: false, edge: 0, mid: false },
    { line: [0, 50, 100, 60], ext: false, edge: 1, mid: false },
    { line: [0, 30, 100, 40], ext: false, edge: -1, mid: true },
  ];
  assert.deepEqual(fillPolygon(parts), [0, 10, 100, 20, 100, 60, 0, 50]);
  assert.equal(fillPolygon(parts.slice(0, 1)), undefined);
});

test('比實際的一個點還細的線畫淡一點（最淡 60%）；2 倍螢幕上 0.5 點剛好是一個點，不變淡', () => {
  const alphas = (ratio: number, width: number, alpha: number) => {
    const set: number[] = [];
    const ctx = new Proxy({}, { get: () => () => undefined, set: (_t, name, value) => { if (name === 'globalAlpha') set.push(value as number); return true; } });
    const b = new Batches();
    b.begin();
    b.add('#111', width, 'solid', alpha, [0, 10, 100, 30]);
    b.flush({ context: ctx as CanvasRenderingContext2D, pixelRatio: { x: ratio, y: ratio }, width: 300, height: 600, view: view() });
    return set;
  };
  assert.deepEqual(alphas(1, 0.5, 1), [0.6, 1], '100% 縮放：畫完把透明度放回 1');
  assert.deepEqual(alphas(1.5, 0.5, 1), [0.75, 1], '150% 縮放');
  assert.deepEqual(alphas(2, 0.5, 0.5), [0.5, 1], '200% 縮放：只有原本的透明度');
  assert.deepEqual(alphas(1, 2, 1), [1, 1], '粗線不變');
});
