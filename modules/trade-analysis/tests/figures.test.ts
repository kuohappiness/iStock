// 勝率、習慣、成本三頁的圖要的數列：手算得出來的小例子（docs/tasks/trade-analysis.md 3.6、3.8）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayLimit, discountOf, discountText, holds, lanes, meanLine, piles, quantile, rateBins, swarm, swings } from '../src/figures.ts';

type Row = Parameters<typeof swings>[0][number];
const row = (x: Partial<Row>): Row => ({ tradingDays: 3, calendarDays: 5, invested: 1000, pnl: 10, mfe: 50, mae: -20, giveback: 40, ...x }) as Row;

test('中位數：單數取中間那個，雙數取中間兩個的平均；前後的位置照比例', () => {
  assert.equal(quantile([3, 1, 2], 0.5), 2);
  assert.equal(quantile([4, 1, 2, 3], 0.5), 2.5);
  assert.equal(quantile([7], 0.95), 7);
  assert.equal(quantile([0, 10], 0.25), 2.5);
});

test('報酬率分層：賺和賠不在同一層；剛好在分界上的只算一次；打平的不算賺', () => {
  assert.deepEqual(rateBins([]), []);
  assert.deepEqual(rateBins([0.01, 0.02, 0.021, -0.02, -0.021, 0, 0.13, -0.1]).map((b) => [b.from, b.to, b.count]),
    [[-0.1, -0.08, 1], [-0.04, -0.02, 1], [-0.02, 0, 2], [0, 0.02, 2], [0.02, 0.04, 1], [0.12, 0.14, 1]]);
  // 除不準的：0.06 ÷ 0.02 剛好是第 3 層的上緣
  assert.deepEqual(rateBins([0.06, 0.26]).map((b) => [b.from, b.to]), [[0.04, 0.06], [0.24, 0.26]]);
  for (const all of [[0.0001], [-1], [30, -1], [0]]) { const b = rateBins(all); assert.equal(b.reduce((n, x) => n + x.count, 0), all.length); assert.ok(b.every((x) => x.from >= 0 || x.to <= 0)); }
});

test('橫軸到幾天：少數抱特別久的不把其他的擠在左邊；都差不多久就畫到最久的', () => {
  assert.deepEqual(dayLimit([...Array<number>(99).fill(10), 900]), { limit: 12, over: true });
  assert.deepEqual(dayLimit([10, 20, 22]), { limit: 22, over: false });
  assert.deepEqual(dayLimit([0, 0]), { limit: 5, over: false });
  assert.deepEqual(dayLimit([]), { limit: 5, over: false });
});

test('途中最多賺賠與回吐：先除以最多投入再取中位數；當天買賣的不算，回吐只看途中賺過的', () => {
  const list = [...Array.from({ length: 9 }, (_, i) => row({ mfe: 10 * i, mae: -5 * i, giveback: i })), row({ mfe: 1000, mae: -900, giveback: 1000 }), row({ tradingDays: 0, mfe: 9999, mae: -9999 })];
  const x = swings(list);
  assert.equal(x.count, 10);
  assert.ok(Math.abs(x.mfe.value! - 0.045) < 1e-12);
  assert.ok(Math.abs(x.mae.value! + 0.0225) < 1e-12);
  // 途中賺過的九段：1、2、…、8、1000
  assert.ok(Math.abs(x.giveback.value! - 0.005) < 1e-12);
  assert.deepEqual(swings(list.slice(1)).mfe, { value: null, why: 'few' });
  assert.deepEqual(swings(Array.from({ length: 10 }, () => row({ mfe: 0, giveback: 0 }))).giveback, { value: null, why: 'noWin' });
  // 賺過 5% 又變賠：剛好 5% 算，最後沒賠的不算
  assert.equal(swings([row({ pnl: -1, mfe: 50 }), row({ pnl: -1, mfe: 49 }), row({ pnl: 1, mfe: 80 }), row({ pnl: -1, mfe: 80, tradingDays: 0 })]).turned, 1);
});

test('平均的線：剩不到 5 條的那天起不畫', () => {
  assert.deepEqual(meanLine([[1, 2, 3], [1, 2, 3], [1, 2], [1, 2], [6, 7]]), [2, 3]);
  assert.deepEqual(meanLine([[1], [2]]), []);
  assert.deepEqual(meanLine([]), []);
});

test('照抱幾天分組：邊界落在對的那一組，不到 10 段不寫勝率', () => {
  const days = [0, 5, 6, 10, 11, 20, 21, 40, 41, 60, 61, 900];
  const got = holds(days.map((calendarDays, i) => row({ calendarDays, pnl: i % 2 ? 100 : -40 })));
  assert.deepEqual(got.map((g) => [g.count, g.wins, g.losses, g.winRate, g.pnl]), Array(6).fill([2, 1, 1, null, 60]));
  const many = holds(Array.from({ length: 10 }, (_, i) => row({ calendarDays: 3, pnl: i < 3 ? 5 : i < 9 ? -1 : 0 })))[0]!;
  assert.deepEqual([many.wins, many.losses, many.winRate, many.pnl], [3, 6, 0.3, 9]);
});

test('時間軸：同時有好幾段時往下排，前一段賣光的隔天就接在同一條', () => {
  assert.deepEqual(lanes([{ from: 1, to: 5 }, { from: 3, to: 4 }, { from: 5, to: 9 }, { from: 6, to: 7 }]), [0, 1, 1, 0]);
  assert.deepEqual(lanes([{ from: 6, to: 7 }, { from: 1, to: 5 }]), [0, 0]);
  // 同一天開始的，抱得久的在上面
  assert.deepEqual(lanes([{ from: 1, to: 2 }, { from: 1, to: 9 }]), [1, 0]);
  assert.deepEqual(lanes([]), []);
});

test('一排圓點：不疊在一起，賺的和賠的不同邊；太多時疊密一點，不超出範圍', () => {
  const got = swarm([101, 102, 103, 99], 100, 10, 30);
  assert.equal(new Set(got.map((p) => `${p.x},${p.y}`)).size, 4);
  assert.deepEqual(got.map((p) => p.x), [105, 105, 105, 95]);
  assert.deepEqual(got.map((p) => p.y + 0).slice(0, 3).sort((a, b) => a - b), [-10, 0, 10]);
  const many = swarm(Array<number>(200).fill(101), 100, 10, 30);
  assert.equal(new Set(many.map((p) => p.y)).size, 200);
  assert.ok(Math.max(...many.map((p) => Math.abs(p.y))) <= 30.2);
});

test('圓點太多改成一格一根：和圓點同一套格子，賺的和賠的不同格，從左到右，一個都不少', () => {
  assert.deepEqual(piles([101, 99, 112, 100, 103, 89], 100, 10), [{ cell: -2, at: [5] }, { cell: -1, at: [1] }, { cell: 0, at: [0, 3, 4] }, { cell: 1, at: [2] }]);
  assert.deepEqual(piles([], 100, 10), []);
});

test('打幾折：6 是六折、6.5 和 65 是六五折、10 是沒打折；看不懂的不收', () => {
  for (const [text, d] of [['6', 0.6], ['6.5', 0.65], ['65', 0.65], ['６折', 0.6], [' 2.8 折 ', 0.28], ['10', 1], ['100', 1], ['1', 0.1]] as const) assert.equal(discountOf(text), d, text);
  for (const text of ['', '0', '0.6', '0.65', '.6', '65.555', '六折', '-6', '101', '6,5', '1e1', '6.5555', '6 5']) assert.equal(discountOf(text), undefined, text);
  // 存得進去的，按「修改」帶出來的字一定看得懂
  for (const text of ['6.555', '65.55', '1', '99.99', '10']) { const d = discountOf(text)!; assert.equal(discountOf(String(Number((d * 10).toPrecision(6)))), d, text); }
  assert.deepEqual([0.6, 0.65, 0.28, 1].map(discountText), ['6 折', '6.5 折', '2.8 折', '不打折']);
});
