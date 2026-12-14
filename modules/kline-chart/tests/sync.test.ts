// 兩張以上的 K 線一起看（docs/tasks/desktop-layout.md 第 5 段，src/sync.ts）：用假的幾張圖測對齊的時間、週期與範圍怎麼跟。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncGroup, keepDates, unionTimes } from '../src/sync.ts';
import type { SyncMember } from '../src/sync.ts';

interface Fake extends SyncMember {
  mode: string;
  /** 選了、資料還在路上的週期（undefined 是和 mode 一樣）。 */
  chosen: string | undefined;
  /** 正在捲到最新。 */
  latest: boolean;
  /** 叫它捲到最新的次數。 */
  scrolled: number;
  own: number[];
  pad: readonly number[] | undefined;
  view: { from: number; to: number } | null;
  followed: string[];
  crosshair: (number | undefined)[];
  refreshed: number;
  axis: number;
  axisMin: number;
}
const fake = (mode: string, own: number[], view: { from: number; to: number } | null = { from: 0, to: 10 }): Fake => {
  const m: Fake = {
    mode, own, chosen: undefined, latest: false, scrolled: 0, pad: undefined, view, followed: [], crosshair: [], refreshed: 0, axis: 50, axisMin: 0,
    shownMode: () => m.mode,
    chosenMode: () => m.chosen ?? m.mode,
    times: () => m.own,
    setPad: (p) => { m.pad = p; },
    range: () => m.view,
    showRange: (r) => { m.view = { ...r }; m.latest = false; },
    toLatest: () => m.latest,
    scrollToLatest: () => { m.scrolled++; m.latest = true; },
    follow: (k) => { m.followed.push(k); m.mode = k; },
    crosshairAt: (t) => { m.crosshair.push(t); },
    refresh: () => { m.refreshed++; },
    axisWidth: () => Math.max(m.axis, m.axisMin),
    setAxisWidth: (w) => { m.axisMin = w; },
  };
  return m;
};
const store = (initial = true) => { const saved: boolean[] = []; return { saved, load: () => initial, save: (on: boolean) => { saved.push(on); } }; };

test('unionTimes：合起來、升冪、不重複', () => {
  assert.deepEqual(unionTimes([[1, 3, 5], [2, 3, 6], []]), [1, 2, 3, 5, 6]);
  assert.deepEqual(unionTimes([]), []);
});

test('一張時不對齊、沒有同步；第二張加進來時兩張都拿到合起來的時間（停牌的日子另一張補空格），週期跟著第一張', () => {
  const g = createSyncGroup(store());
  const a = fake('1d+adj', [10, 20, 30, 40, 50]);
  g.join(a);
  assert.equal(g.active(), false);
  assert.equal(a.pad, undefined);
  // 第二張中間停了 20、30 兩天
  const b = fake('5m', [10, 40, 50]);
  g.join(b);
  assert.equal(g.active(), true);
  assert.deepEqual(b.followed, ['1d+adj'], '新加的跟著第一張的週期');
  assert.deepEqual(a.pad, [10, 20, 30, 40, 50]);
  assert.deepEqual(b.pad, [10, 20, 30, 40, 50]);
  assert.ok(a.refreshed >= 1 && b.refreshed >= 1, '張數變了，標題列重畫');
});

test('週期不同的不互相對齊；換成同一個週期才對齊', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1, 2, 3]);
  const b = fake('', []);
  g.join(a);
  g.join(b);
  b.mode = '1w'; b.own = [7];
  g.dataChanged(b);
  assert.equal(b.pad, undefined, '只有它一張是 1w');
  assert.equal(a.pad, undefined, '只有它一張是 1d');
  b.mode = '1d'; b.own = [2, 4];
  g.dataChanged(b);
  assert.deepEqual(a.pad, [1, 2, 3, 4]);
});

test('使用者拖了 b：a 看同一段；之後 a 拿到資料時跟著 b（最後動過的那一張）', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1, 2, 3], { from: 0, to: 2 });
  const b = fake('1d', [1, 2, 3], { from: 0, to: 2 });
  g.join(a);
  g.join(b);
  b.view = { from: -5, to: 1 };
  g.moved(b, true);
  assert.deepEqual(a.view, { from: -5, to: 1 });
  // a 換了一檔、捲到最新：不是使用者動的，跟著 b
  a.view = { from: 5, to: 9 };
  assert.equal(g.dataChanged(a), true, 'a 跟著 b，不用捲到最新');
  assert.deepEqual(a.view, { from: -5, to: 1 });
  a.view = { from: 3, to: 9 };
  g.moved(a, false);
  assert.deepEqual(a.view, { from: -5, to: 1 }, '不是使用者動的範圍改回 b 的');
  // b 自己拿到資料：它就是準的，別張跟著它，它自己照平常捲
  assert.equal(g.dataChanged(b), false);
});

test('使用者的十字線：同一個週期的別張停在同一個時間；離開時收起來', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1, 2]);
  const b = fake('1d', [1, 2]);
  const c = fake('1d', [1]);
  g.join(a); g.join(b); g.join(c);
  c.mode = '5m';
  g.crosshairMoved(a, 2);
  g.crosshairMoved(a, undefined);
  assert.deepEqual(b.crosshair, [2, undefined]);
  assert.deepEqual(c.crosshair, [], '週期不同的不跟');
  assert.deepEqual(a.crosshair, [], '自己不叫');
});

test('週期一起換；關掉同步後各自換、不對齊、範圍不跟；打開時別張換成按的那一張的週期與範圍', () => {
  const s = store();
  const g = createSyncGroup(s);
  const a = fake('1d', [1, 2, 3], { from: 0, to: 2 });
  const b = fake('1d', [1, 3], { from: 0, to: 2 });
  g.join(a); g.join(b);
  g.modeChanged(a, '5m');
  assert.deepEqual(b.followed.at(-1), '5m');
  a.mode = '1d'; b.mode = '1d';
  g.dataChanged(a);
  g.setOn(false, b);
  assert.deepEqual(s.saved, [false], '整台裝置一份，存起來');
  assert.equal(a.pad, undefined);
  assert.equal(b.pad, undefined);
  const before = b.followed.length;
  g.modeChanged(a, '1w');
  assert.equal(b.followed.length, before, '關掉時不跟著換週期');
  // 關掉時 b 換回只有自己的時間、停在最新照樣停在最新（查核 R5-M1）
  assert.deepEqual(b.view, { from: -1, to: 1 });
  a.view = { from: -3, to: 2 };
  g.moved(a, true);
  assert.deepEqual(b.view, { from: -1, to: 1 }, '關掉時不跟著拖');
  a.mode = '1w';
  b.view = { from: 7, to: 9 };
  g.setOn(true, b);
  assert.deepEqual(a.followed.at(-1), '1d', '打開時別張換成按的那一張的週期');
  a.mode = '1d';
  g.dataChanged(a);
  // b 停在最新（右邊留空）：對齊的時間多了一格（a 有 2），照樣停在最新、右邊留一樣多的空
  assert.deepEqual(b.view, { from: 8, to: 10 });
  assert.deepEqual(a.view, { from: 8, to: 10 }, '看按的那一張的範圍');
  assert.deepEqual(a.pad, [1, 2, 3]);
});

test('沒存過是開著；存的是關著就照存的；剩一張時不對齊、不叫十字線', () => {
  assert.equal(createSyncGroup(store(true)).on(), true);
  const g = createSyncGroup(store(false));
  assert.equal(g.on(), false);
  const on = createSyncGroup(store());
  const a = fake('1d', [1, 2]);
  const b = fake('1d', [2, 3]);
  on.join(a); on.join(b);
  assert.deepEqual(a.pad, [1, 2, 3]);
  on.leave(b);
  assert.equal(on.count(), 1);
  assert.equal(a.pad, undefined, '剩一張：只畫自己的');
  on.crosshairMoved(a, 1);
  assert.deepEqual(b.crosshair, []);
});

test('價格軸：同步中每張放到最寬那一張的寬度；關掉同步、剩一張時改回照自己的字', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1]);
  const b = fake('1d', [1]);
  a.axis = 48; b.axis = 64;
  g.join(a); g.join(b);
  g.axes();
  assert.deepEqual([a.axisMin, b.axisMin], [64, 64]);
  g.setOn(false, a);
  assert.deepEqual([a.axisMin, b.axisMin], [0, 0]);
  g.setOn(true, a);
  g.axes();
  g.leave(b);
  assert.equal(b.axisMin, 0, '離開的那一張改回');
  g.axes();
  assert.equal(a.axisMin, 0, '剩一張');
});

test('範圍只套給同一個週期的：別張還在舊週期時不動它', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1, 2, 3]);
  const b = fake('1d', [1, 2, 3]);
  const c = fake('1d', [1, 2, 3]);
  g.join(a);
  g.join(b);
  g.join(c);
  // c 換到 5m 還沒拿到資料前，a 被拖了：b 跟著、c 不跟（c 的格子是另一串時間）
  c.mode = '5m';
  a.view = { from: 4, to: 9 };
  g.moved(a, true);
  assert.deepEqual(b.view, { from: 4, to: 9 });
  assert.deepEqual(c.view, { from: 0, to: 10 });
});

test('換週期的那一張是之後的準：別張拿到新週期的資料時照它的範圍', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1, 2, 3]);
  const b = fake('1d', [1, 2, 3]);
  g.join(a);
  g.join(b);
  // 原本最後拖的是 a
  a.view = { from: 1, to: 5 };
  g.moved(a, true);
  // 在 b 按了 5m：a 跟著換
  b.mode = '5m';
  g.modeChanged(b, '5m');
  assert.deepEqual(a.followed, ['5m']);
  b.view = { from: 7, to: 12 };
  assert.equal(g.dataChanged(a), true, 'a 跟著 b');
  assert.deepEqual(a.view, { from: 7, to: 12 });
});

test('以誰為準的那一張自己捲動（捲到最新、大小變了，不是使用者拖的）：別張也跟著', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1, 2, 3]);
  const b = fake('1d', [1, 2, 3]);
  g.join(a);
  g.join(b);
  a.view = { from: 2, to: 6 };
  g.moved(a, false);
  assert.deepEqual(b.view, { from: 2, to: 6 }, 'a 是先放的那一張，b 跟著');
  // b 自己動了（不是使用者）：b 不是準，回到 a 的範圍
  b.view = { from: 9, to: 13 };
  g.moved(b, false);
  assert.deepEqual(b.view, { from: 2, to: 6 });
});

test('換股票（週期沒變）：這一次以別張為準，看的日期留著；原本就以別張為準的不變', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1, 2, 3]);
  const b = fake('1d', [1, 2, 3]);
  g.join(a);
  g.join(b);
  // 最後拖的是 a；a 換股：改以 b 為準，a 拿到資料後看 b 的範圍
  a.view = { from: 1, to: 5 };
  g.moved(a, true);
  b.view = { from: 3, to: 8 };
  g.instrumentChanged(a);
  assert.equal(g.dataChanged(a), true, 'a 跟著 b');
  assert.deepEqual(a.view, { from: 3, to: 8 });
  // b 換股：b 現在是準的，改以 a 為準
  g.instrumentChanged(b);
  a.view = { from: 4, to: 9 };
  assert.equal(g.dataChanged(b), true);
  assert.deepEqual(b.view, { from: 4, to: 9 });
});

test('以誰為準的那一張還沒有範圍（藏在分頁後面、還沒有 K 棒）：不跟，照平常捲', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [1, 2, 3], null);
  const b = fake('1d', [1, 2, 3]);
  g.join(a);
  g.join(b);
  assert.equal(g.dataChanged(b), false);
});

test('剩一張時價格軸改回照自己的字；開關第一次用到才讀存的', () => {
  let loads = 0;
  const g = createSyncGroup({ load: () => { loads++; return true; }, save: () => {} });
  assert.equal(loads, 0, '建好時不讀');
  const a = fake('1d', [1, 2]);
  const b = fake('1d', [1, 2]);
  g.join(a);
  g.join(b);
  b.axis = 80;
  g.axes();
  assert.equal(a.axisMin, 80);
  g.leave(b);
  assert.equal(a.axisMin, 0);
  assert.equal(loads, 1, '只讀一次');
});

test('keepDates：停在最新的照樣停在最新；拉回去看的，最右邊那一格的時間對到新的一串（沒有就對到前面最近的一格）', () => {
  const before = [10, 20, 30, 40, 50, 60];
  const after = [10, 15, 20, 25, 30, 40, 50, 60];
  assert.deepEqual(keepDates({ from: 2, to: 5.5 }, before, after), { from: 4, to: 7.5 }, '最新一根看得到：右邊照樣留一樣多的空');
  assert.deepEqual(keepDates({ from: 1, to: 3 }, before, after), { from: 3, to: 5 }, '最右邊是 40：新的一串第 5 格');
  assert.deepEqual(keepDates({ from: 0.5, to: 2.4 }, after, before), { from: -0.5, to: 1.4 }, '最右邊是 20：舊的一串第 1 格');
  assert.deepEqual(keepDates({ from: 0, to: 1 }, after, [10, 20, 30]), { from: -1, to: 0 }, '15 不在新的一串：對到前面的 10');
  assert.deepEqual(keepDates({ from: 1, to: 2 }, [], after), { from: 1, to: 2 }, '沒有時間：不動');
});

test('拉回去看時換股（新的那一檔多了別張沒有的日子）：看的日期留著，來回換幾次也不漂（查核 R3-M1）', () => {
  const g = createSyncGroup(store());
  const base = [10, 20, 30, 40, 50, 60];
  const a = fake('1d', base);
  const b = fake('1d', base);
  g.join(a);
  g.join(b);
  g.dataChanged(a);
  // 使用者把 b 拉回去看到 40
  b.view = { from: 1, to: 3 };
  g.moved(b, true);
  const right = (m: Fake) => m.pad![Math.round(m.view!.to)];
  for (let i = 0; i < 3; i++) {
    // a 換成多了 15、25 的那一檔
    a.own = [10, 15, 20, 25, 30, 40, 50, 60];
    g.instrumentChanged(a);
    assert.equal(g.dataChanged(a), true, 'a 跟著 b');
    assert.equal(right(a), 40);
    assert.equal(right(b), 40, '以它為準的 b 也照時間對回去');
    assert.deepEqual(a.view, b.view);
    // 換回來
    a.own = base;
    g.instrumentChanged(a);
    assert.equal(g.dataChanged(a), true);
    assert.equal(right(a), 40);
    assert.deepEqual(b.view, { from: 1, to: 3 });
  }
});

test('拉回去看時別張多了一根：看的日期不動；停在最新時跟著到最新', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [10, 20, 30]);
  const b = fake('1d', [10, 20, 30]);
  g.join(a);
  g.join(b);
  g.dataChanged(a);
  b.view = { from: 0, to: 1 };
  g.moved(b, true);
  a.own = [10, 20, 30, 40];
  assert.equal(g.dataChanged(a), true);
  assert.deepEqual(b.view, { from: 0, to: 1 });
  assert.deepEqual(a.view, { from: 0, to: 1 });
  b.view = { from: 1, to: 3.5 };
  g.moved(b, true);
  a.own = [10, 20, 30, 40, 50];
  g.dataChanged(a);
  assert.deepEqual(b.view, { from: 2, to: 4.5 });
  assert.deepEqual(a.view, { from: 2, to: 4.5 });
});

test('使用者剛在 b 換了週期（b 正在捲到最新）時 a 的新週期資料到：不照時間對回去，兩張一起捲到最新（查核 R4-M2、R6-M1）', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [10, 20, 30, 40]);
  const b = fake('1d', [10, 20, 30, 40]);
  g.join(a);
  g.join(b);
  g.dataChanged(a);
  b.view = { from: 0, to: 1 };
  g.moved(b, true);
  // 在 b 按了 5m：b 先拿到資料、正在捲到最新
  b.mode = '5m';
  g.modeChanged(b, '5m');
  g.dataChanged(b);
  b.view = { from: 1.5, to: 2.5 };
  b.latest = true;
  // a 的 5m 資料這時才到（多了 25）
  a.mode = '5m';
  a.own = [10, 20, 25, 30, 40];
  assert.equal(g.dataChanged(a), true);
  assert.equal(a.scrolled, 1, 'a 也捲到最新');
  assert.deepEqual(b.view, { from: 1.5, to: 2.5 }, 'b 不被拉回半路');
  assert.equal(b.latest, true, 'b 照樣在捲');
});

test('關掉同步時正在捲到最新的那一張：照樣捲到最新，不停在半路（查核 R6-M1）', () => {
  const g = createSyncGroup(store());
  const a = fake('15m', [10, 20, 40]);
  const b = fake('15m', [10, 20, 30, 40]);
  g.join(a);
  g.join(b);
  g.dataChanged(a);
  a.view = { from: 0.4, to: 1.7 };
  a.latest = true;
  g.setOn(false, a);
  assert.equal(a.scrolled, 1);
  assert.deepEqual(a.view, { from: 0.4, to: 1.7 }, '不拿半路的位置套回去');
});

test('關掉其中一張：剩下那張看的日期留著（查核 R6-S2）', () => {
  const g = createSyncGroup(store());
  const a = fake('1d', [10, 20, 40, 50]);
  const b = fake('1d', [10, 20, 30, 40, 50]);
  g.join(a);
  g.join(b);
  g.dataChanged(a);
  a.view = { from: 1, to: 3 };
  g.moved(a, true);
  assert.equal(a.pad![3], 40);
  g.leave(b);
  assert.equal(a.pad, undefined);
  assert.equal(a.own[Math.round(a.view!.to)], 40, '最右邊還是 40');
});

test('關掉同步時拉回去看、再從它打開：別張跟著換週期，按的那一張看的日期留著（查核 R5-M1）', () => {
  const g = createSyncGroup(store(false));
  const a = fake('5m', [10, 20, 40, 50, 60]);
  const b = fake('1d', [1, 2, 3]);
  // 換週期要等資料到才畫好：follow 只記下選了的
  b.follow = (k) => { b.followed.push(k); b.chosen = k; };
  g.join(a);
  g.join(b);
  a.view = { from: 0, to: 2 };
  // a 打開同步：b 換成 5m（資料還在路上）
  g.setOn(true, a);
  assert.deepEqual(b.followed, ['5m']);
  assert.deepEqual(a.view, { from: 0, to: 2 }, 'b 還沒畫好，a 不動');
  // b 的 5m 到了（多了 a 停牌的 30）
  b.mode = '5m';
  b.own = [10, 20, 30, 40, 50, 60];
  assert.equal(g.dataChanged(b), true);
  assert.equal(a.pad![Math.round(a.view!.to)], 40, 'a 最右邊還是 40');
  assert.deepEqual(b.view, a.view);
});

test('同一個週期時打開、關掉同步：每一張看的日期都留著（查核 R5-M1）', () => {
  const g = createSyncGroup(store(false));
  const a = fake('1d', [10, 20, 40, 50]);
  const b = fake('1d', [10, 20, 30, 40, 50]);
  g.join(a);
  g.join(b);
  a.view = { from: 0, to: 2 };
  b.view = { from: 0, to: 1 };
  g.setOn(true, a);
  assert.equal(a.pad![Math.round(a.view!.to)], 40, '打開：a 最右邊還是 40');
  assert.deepEqual(b.view, a.view, 'b 看 a 的那一段');
  b.view = { from: 1, to: 3 };
  g.moved(b, true);
  g.setOn(false, b);
  assert.equal(a.pad, undefined);
  assert.equal(a.own[Math.round(a.view!.to)], 40, '關掉：a 最右邊還是 40');
  assert.equal(b.own[Math.round(b.view!.to)], 40, '關掉：b 最右邊還是 40');
});

test('換週期資料還在路上時打開同步、加第二張：別張照選了的週期換（查核 R5-M2）', () => {
  const g = createSyncGroup(store(false));
  const a = fake('1d', [1, 2, 3]);
  const b = fake('1d', [1, 2, 3]);
  g.join(a);
  g.join(b);
  a.chosen = '15m';
  g.setOn(true, a);
  assert.deepEqual(b.followed, ['15m']);
  const c = fake('1d', [1, 2, 3]);
  g.join(c);
  assert.deepEqual(c.followed, ['15m'], '加進來的跟著第一張選了的週期');
});
