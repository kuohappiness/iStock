// 畫線第 1 段：交易分鐘軸、市場的時段介面、一張圖的橫軸（docs/tasks/drawing.md 第 1 段）。
// 預期值都是手算寫死的：台股一天 09:00～13:30 是 270 分鐘；休市日照 holidays-tw.ts（2026 年 2 月的春節連假、2/27 補假）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros, venueSchedule } from '@istock/model';
import type { SessionSpan, TradingSchedule } from '@istock/model';
import { slotView, splitSlot, tradingMinuteAxis } from '@istock/model/drawing';

const at = (day: string, h: number, m = 0, s = 0) => localToMicros('SIM', day, h, m, s);
const sim = () => tradingMinuteAxis(venueSchedule('SIM'));
const tw = () => tradingMinuteAxis(venueSchedule('TWSE'));
const near = (actual: number, expected: number, what: string, eps = 1e-9) => assert.ok(Math.abs(actual - expected) <= eps, `${what}：${actual} 不是 ${expected}`);

test('交易分鐘：只數盤中，晚上、週末、休市日不算', () => {
  const axis = sim();
  const d = (a: number, b: number) => axis.minutesAt(b) - axis.minutesAt(a);
  // 2026-03-02 是星期一
  assert.equal(d(at('2026-03-02', 9), at('2026-03-02', 13, 30)), 270, '一整天');
  assert.equal(d(at('2026-03-02', 10), at('2026-03-03', 10)), 270, '隔天同一時間');
  assert.equal(d(at('2026-03-02', 13, 30), at('2026-03-03', 9)), 0, '收盤到隔天開盤');
  assert.equal(d(at('2026-03-06', 10), at('2026-03-09', 10)), 270, '星期五到星期一');
  assert.equal(d(at('2026-03-02', 9, 0, 30), at('2026-03-02', 9, 1)), 0.5, '半分鐘');
  // 盤後、清晨都停在前一段收盤
  assert.equal(axis.minutesAt(at('2026-03-02', 20)), axis.minutesAt(at('2026-03-02', 13, 30)));
  assert.equal(axis.minutesAt(at('2026-03-03', 8)), axis.minutesAt(at('2026-03-02', 13, 30)));
  assert.equal(axis.minutesAt(at('2026-03-07', 12)), axis.minutesAt(at('2026-03-09', 9)), '星期六');
  // 台股的表：2026-02-12～02-20 春節休市，02-11 10:00 到 02-23 10:00 只有 270 分鐘
  const t = tw();
  assert.equal(t.minutesAt(at('2026-02-23', 10)) - t.minutesAt(at('2026-02-11', 10)), 270);
});

test('交易分鐘 → 時刻：反過來；剛好收盤那一刻是下一段開盤；離起點很遠也算得到', () => {
  const axis = sim();
  for (const t of [at('2026-03-02', 9), at('2026-03-02', 10, 17, 3), at('2026-03-04', 13, 29, 59), at('2025-07-01', 11), at('2027-05-04', 12, 1)]) {
    assert.equal(axis.timeAt(axis.minutesAt(t)), t);
  }
  assert.equal(axis.timeAt(axis.minutesAt(at('2026-03-06', 13, 30))), at('2026-03-09', 9), '星期五收盤 → 星期一開盤');
  const a = tw();
  assert.equal(a.timeAt(a.minutesAt(at('2026-02-11', 13, 30))), at('2026-02-23', 9), '春節前最後一天收盤 → 連假後開盤');
  // 先問近的再問很遠的（軸往前、往後長），差值不變：2016-03-07（星期一）到 2026-03-02（星期一）
  const b = sim();
  const near1 = b.minutesAt(at('2026-03-02', 9));
  const far = b.minutesAt(at('2016-03-07', 9));
  const c = sim();
  assert.equal(c.minutesAt(at('2026-03-02', 9)) - c.minutesAt(at('2016-03-07', 9)), near1 - far);
  // SIM 沒有休市日：兩個星期一之間剛好 3,647 天 = 521 週，每週 5 天 × 270 分鐘
  assert.equal(near1 - far, 521 * 5 * 270);
});

test('交易日：盤中的是那一天；盤後算當天，週末、清晨算前一個交易日', () => {
  const axis = tw();
  assert.equal(axis.tradingDayOf(at('2026-03-02', 10)), '2026-03-02');
  assert.equal(axis.tradingDayOf(at('2026-03-02', 20)), '2026-03-02');
  assert.equal(axis.tradingDayOf(at('2026-03-03', 8, 59)), '2026-03-02');
  assert.equal(axis.tradingDayOf(at('2026-03-08', 12)), '2026-03-06', '星期日');
  assert.equal(axis.tradingDayOf(at('2026-02-16', 10)), '2026-02-11', '春節連假中');
});

test('時段由市場提供：跨午夜的夜盤（模擬台指期的排法）也照交易分鐘算，夜盤算進下一個交易日', () => {
  const MIN = 60_000_000;
  const midnight = (day: string) => localToMicros('SIM', day);
  const base = venueSchedule('SIM');
  // 交易日 D 的時段：前一個交易日 15:00 到隔天 05:00 的夜盤 + D 的 08:45～13:45 日盤（星期一的夜盤從上星期五 15:00 開始）
  const prevTrading = (day: string) => {
    let d = day;
    do { const [y, m, dd] = d.split('-').map(Number) as [number, number, number]; const x = new Date(Date.UTC(y, m - 1, dd - 1)); d = x.toISOString().slice(0, 10); } while (!base.isTradingDay(d));
    return d;
  };
  const night: TradingSchedule = {
    localDay: base.localDay,
    isTradingDay: base.isTradingDay,
    sessions(day) {
      if (!base.isTradingDay(day)) return [];
      const prev = prevTrading(day);
      const spans: SessionSpan[] = [
        { start: midnight(prev) + 15 * 60 * MIN, end: midnight(prev) + (24 + 5) * 60 * MIN },
        { start: midnight(day) + (8 * 60 + 45) * MIN, end: midnight(day) + (13 * 60 + 45) * MIN },
      ];
      return spans;
    },
  };
  const axis = tradingMinuteAxis(night);
  // 星期五 15:00 的夜盤到星期六 04:00：13 小時；到星期一 09:00：夜盤 14 小時 + 15 分鐘
  assert.equal(axis.minutesAt(at('2026-03-07', 4)) - axis.minutesAt(at('2026-03-06', 15)), 780);
  assert.equal(axis.minutesAt(at('2026-03-09', 9)) - axis.minutesAt(at('2026-03-06', 15)), 855);
  assert.equal(axis.tradingDayOf(at('2026-03-06', 20)), '2026-03-09', '星期五晚上的夜盤算星期一');
  assert.equal(axis.tradingDayOf(at('2026-03-06', 14)), '2026-03-06', '日盤收盤後、夜盤前');
  // 夜盤收了、日盤還沒開：已經是這個交易日（夜盤算進它了）
  assert.equal(axis.tradingDayOf(at('2026-03-03', 6)), '2026-03-03', '星期二清晨，夜盤收了、日盤前');
  assert.equal(axis.tradingDayOf(at('2026-03-07', 6)), '2026-03-09', '星期六清晨，星期五的夜盤算星期一');
  // 夜盤收盤（星期六 05:00）那一刻是下一段（星期一 08:45 日盤）開盤
  assert.equal(axis.timeAt(axis.minutesAt(at('2026-03-07', 5))), at('2026-03-09', 8, 45));
  // 日 K 一根是 14 + 5 小時 = 1140 分鐘
  assert.equal(axis.day('2026-03-09').total, 1140);
  const view = slotView(axis, '1d', [midnight('2026-03-06'), midnight('2026-03-09')]);
  near(view.slotOf(at('2026-03-06', 22)), 1 - 0.5 + 420 / 1140, '星期五 22:00 在星期一那一根');
});

test('一天兩段時段：午休算那一天，盤前算前一個交易日', () => {
  const axis = tradingMinuteAxis(venueSchedule('SIM', { sessions: [{ open: 540, close: 720 }, { open: 810, close: 1050 }] }));
  assert.equal(axis.tradingDayOf(at('2026-03-03', 12, 30)), '2026-03-03', '午休');
  assert.equal(axis.tradingDayOf(at('2026-03-03', 13, 30)), '2026-03-03', '下午開盤那一刻');
  assert.equal(axis.tradingDayOf(at('2026-03-03', 8)), '2026-03-02', '盤前');
  assert.equal(axis.tradingDayOf(at('2026-03-03', 18)), '2026-03-03', '盤後');
  assert.equal(axis.minutesAt(at('2026-03-03', 13, 30)) - axis.minutesAt(at('2026-03-03', 9)), 180, '午休不算');
});

test('時段可以跨到隔天、算進開始的那一天（例如時區差很多的市場）：隔天清晨的那一刻算前一天的時段', () => {
  const base = venueSchedule('SIM');
  const late: TradingSchedule = {
    localDay: base.localDay,
    isTradingDay: base.isTradingDay,
    sessions: (day) => (base.isTradingDay(day) ? [{ start: localToMicros('SIM', day, 21), end: localToMicros('SIM', day, 21) + 6 * 60 * 60_000_000 }] : []),
  };
  const axis = tradingMinuteAxis(late);
  // 星期一 21:00 開到星期二 03:00；星期二 01:00 是星期一那段的第 240 分鐘
  assert.equal(axis.minutesAt(at('2026-03-03', 1)) - axis.minutesAt(at('2026-03-02', 21)), 240);
  assert.equal(axis.tradingDayOf(at('2026-03-03', 1)), '2026-03-02');
});

test('還沒有休市日表的年份照交易日（和伺服器一樣，不自己判定成休市）', () => {
  const schedule = venueSchedule('TWSE');
  assert.equal(schedule.isTradingDay('2025-01-01'), true, '2025 年不在表上：元旦也當成開盤');
  assert.equal(schedule.isTradingDay('2026-01-01'), false, '2026 年在表上');
  assert.equal(schedule.isTradingDay('2025-01-04'), false, '週末一律不是');
});

test('分 K 的橫軸：比例照交易分鐘；60 分 K 最後一根只有半小時', () => {
  const axis = sim();
  const five = Array.from({ length: 54 }, (_, k) => at('2026-03-02', 9) + k * 5 * 60_000_000);
  const v5 = slotView(axis, '5m', five);
  near(v5.slotOf(at('2026-03-02', 9)), -0.5, '09:00');
  near(v5.slotOf(at('2026-03-02', 9, 7)), 0.9, '09:07 在第 1 根的 2/5');
  near(v5.slotOf(at('2026-03-02', 13, 29, 30)), 53.4, '最後一根');
  const sixty = [9, 10, 11, 12, 13].map((h) => at('2026-03-02', h));
  const v60 = slotView(axis, '60m', sixty);
  near(v60.slotOf(at('2026-03-02', 13, 15)), 4, '13:15 在半小時那一根的中間');
  near(v60.slotOf(at('2026-03-03', 9, 30)), 5, '隔天 09:30 是下一根（還沒載入）的中間');
  assert.equal(v60.timeOf(4), at('2026-03-02', 13, 15));
  assert.equal(v60.timeOf(9), at('2026-03-03', 13, 15), '還沒載入的隔天最後一根也只有半小時');
  assert.deepEqual(v60.span(9).end - v60.span(9).start, 30);
  assert.deepEqual(splitSlot(4.25), { index: 4, fraction: 0.75 });
});

test('已載入的 K 棒之間少了幾根：那段時間縮成兩根之間；之外照時段往前、往後排', () => {
  const axis = sim();
  const m = (h: number, mm: number) => at('2026-03-02', h, mm);
  const view = slotView(axis, '1m', [m(9, 0), m(9, 1), m(9, 3)]);
  near(view.slotOf(m(9, 2) + 30_000_000), 1.5, '09:02:30 沒有 K 棒');
  near(view.slotOf(m(9, 3) + 30_000_000), 2, '09:03:30');
  near(view.slotOf(m(9, 10)), 2 + 7 - 0.5, '還沒有的 09:10');
  near(view.slotOf(at('2026-02-27', 13, 29)), -1 - 0.5, '上一個交易日的最後一分鐘');
  // 很遠：一年前的 1 分 K（SIM 沒有休市日）：2025-03-03 是星期一，到 2026-03-02 剛好 52 週 = 260 個交易日
  near(view.slotOf(at('2025-03-03', 9, 0, 30)), -260 * 270, '260 天前的第一分鐘的中間');
  assert.equal(view.timeOf(-260 * 270), at('2025-03-03', 9, 0, 30));
});

test('日 K 往未來排：跳過週末與休市日（台股的表）', () => {
  const axis = tw();
  const days = ['2026-02-09', '2026-02-10', '2026-02-11'];
  const view = slotView(axis, '1d', days.map((d) => at(d, 0)));
  near(view.slotOf(at('2026-02-23', 11, 15)), 3, '連假後第一個交易日是下一根');
  near(view.slotOf(at('2026-02-24', 9)), 3.5, '再下一天的開盤');
  assert.equal(view.timeOf(3), at('2026-02-23', 11, 15));
  near(view.slotOf(at('2026-02-06', 13, 30)), -0.5, '前一個交易日收盤 = 第一根的開頭');
});

test('DR-1-8 週 K、月 K：有連假的那一根，錨點照那一根的交易分鐘比例擺', () => {
  const axis = tw();
  // 2026-02-23 那一週：02-27 補假，只有星期一到四（1080 分鐘）；星期三 11:15 之前有 2 天 + 135 分鐘 = 675
  const weeks = ['2026-02-09', '2026-02-23', '2026-03-02'].map((d) => at(d, 0));
  const w = slotView(axis, '1w', weeks);
  near(w.slotOf(at('2026-02-25', 11, 15)), 1 - 0.5 + 675 / 1080, '有補假的那一週');
  near(w.slotOf(at('2026-03-04', 11, 15)), 2 - 0.5 + 675 / 1350, '沒有假的那一週（比例 0.5，在中心）');
  assert.equal(w.timeOf(1 - 0.5 + 675 / 1080), at('2026-02-25', 11, 15));
  // 2026-02-09 那一週：只開 02-09～02-11 三天；春節那一週（02-16）整週休市，沒有那一根
  near(w.slotOf(at('2026-02-10', 9)), 0 - 0.5 + 270 / 810, '春節前那一週只有三天');
  // 月 K：2026 年 2 月 12 個交易日（02-02～06、09～11、23～26）；02-23 開盤之前有 8 天
  const months = ['2026-01-02', '2026-02-02', '2026-03-02'].map((d) => at(d, 0));
  const mo = slotView(axis, '1mo', months);
  near(mo.slotOf(at('2026-02-23', 9)), 1 - 0.5 + (8 * 270) / (12 * 270), '二月');
  // 往未來：四月的月 K（還沒有資料）是三月的下一根，四月一日開盤是它的開頭
  near(mo.slotOf(at('2026-04-01', 9)), 3 - 0.5, '四月一日開盤');
});

test('橫軸來回：時刻 → 橫座標 → 時刻一樣（分 K、日 K、週 K、月 K，已載入與未載入）', () => {
  const axis = tw();
  const day = (d: string) => at(d, 0);
  const views = [
    slotView(axis, '1m', Array.from({ length: 270 }, (_, k) => at('2026-03-04', 9) + k * 60_000_000)),
    slotView(axis, '7m', Array.from({ length: 39 }, (_, k) => at('2026-03-04', 9) + k * 7 * 60_000_000)),
    slotView(axis, '1d', ['2026-03-02', '2026-03-03', '2026-03-04'].map(day)),
    slotView(axis, '1w', ['2026-02-23', '2026-03-02'].map(day)),
    slotView(axis, '1mo', ['2026-02-02', '2026-03-02'].map(day)),
  ];
  const times = [at('2026-01-05', 9, 1), at('2026-02-25', 10, 0, 7), at('2026-03-04', 13, 29), at('2026-03-04', 9, 0, 1), at('2026-03-19', 12, 34, 56), at('2026-06-30', 13, 0)];
  for (const view of views) {
    for (const t of times) {
      const x = view.slotOf(t);
      assert.ok(Math.abs(view.timeOf(x) - t) <= 1, `${view.interval} ${t}：${view.timeOf(x)}`);
    }
  }
});

// ---- 第 1 輪獨立查核補的 ----

test('NaN 的時間、寫錯的日期丟 RangeError，軸不會因此壞掉（第一次查就是壞的也一樣）', () => {
  const axis = sim();
  assert.throws(() => axis.minutesAt(Number.NaN), RangeError);
  assert.throws(() => axis.minutesAt(Infinity), RangeError);
  assert.throws(() => axis.day('NaN-NaN-NaN'), RangeError);
  assert.throws(() => axis.tradingDayOf(Number.NaN), RangeError);
  assert.throws(() => axis.day('x2026-03-02'), RangeError);
  assert.throws(() => axis.day('2026-03-02x'), RangeError);
  assert.throws(() => axis.timeAt(Number.NaN), RangeError);
  assert.equal(axis.minutesAt(at('2026-03-03', 9)) - axis.minutesAt(at('2026-03-02', 9)), 270);
  assert.equal(axis.tradingDayOf(at('2026-03-03', 10)), '2026-03-03');
  // 離第一次查的那天超過約 220 年（80,000 天）的不建，丟 RangeError；軸照樣能用
  assert.throws(() => axis.minutesAt(at('2300-01-03', 10)), RangeError);
  assert.throws(() => axis.minutesAt(at('1750-01-05', 10)), RangeError);
  assert.equal(axis.minutesAt(at('2026-03-04', 9)) - axis.minutesAt(at('2026-03-02', 9)), 540);
});

test('查詢的順序不影響結果：軸往前、往後長過之後，第幾根與分鐘數的差都和一次查完的一樣', () => {
  const units = ['1m', '5m', '60m', '1d', '1w', '1mo'].map((i) => slotView(tw(), i, [at('2026-03-02', 0)]).unit);
  const times = [at('2026-01-05', 9, 1), at('2026-02-25', 10, 7), at('2026-03-04', 13, 29), at('2026-06-30', 13), at('2026-12-31', 9, 30)];
  const ref = at('2026-03-02', 9);
  const snapshot = (axis: ReturnType<typeof tw>) => times.flatMap((t) => [
    axis.minutesAt(t) - axis.minutesAt(ref),
    ...units.map((u) => axis.bucketOf(u, t).index - axis.bucketOf(u, ref).index),
  ]);
  const fresh = snapshot(tw());
  // 先查一輪（記下每個週期的累計），再查很早與很晚的時間讓軸往兩邊長，再查一次
  const grown = tw();
  const first = snapshot(grown);
  grown.minutesAt(at('1990-01-04', 10));
  for (const u of units) grown.bucketOf(u, at('1990-01-04', 10));
  grown.minutesAt(at('2090-01-04', 10));
  for (const u of units) grown.bucketOf(u, at('2090-01-04', 10));
  assert.deepEqual(first, fresh);
  assert.deepEqual(snapshot(grown), fresh);
  // 從很遠的地方開始的軸也一樣
  const far = tw();
  far.minutesAt(at('2090-01-04', 10));
  assert.deepEqual(snapshot(far), fresh);
});

test('slotView 與第幾根的錯誤：沒有 K 棒、橫座標不是有限的數、第幾根不是整數都丟 RangeError', () => {
  const axis = sim();
  assert.throws(() => slotView(axis, '1d', []), RangeError);
  const view = slotView(axis, '1d', [at('2026-03-02', 0)]);
  assert.throws(() => view.timeOf(Number.NaN), RangeError);
  assert.throws(() => axis.bucketAt(view.unit, 1.5), RangeError);
});

test('venueSchedule：時段的檢查與排序；自己給休市日時不用台股的表', () => {
  assert.throws(() => venueSchedule('SIM', { sessions: [{ open: 600, close: 600 }] }), RangeError);
  assert.throws(() => venueSchedule('SIM', { sessions: [{ open: 540, close: 720 }, { open: 700, close: 800 }] }), RangeError);
  const unsorted = venueSchedule('SIM', { sessions: [{ open: 810, close: 900 }, { open: 540, close: 600 }] });
  assert.deepEqual(unsorted.sessions('2026-03-02').map((s) => s.start), [at('2026-03-02', 9), at('2026-03-02', 13, 30)]);
  const own = venueSchedule('TWSE', { holidays: ['2026-03-03'] });
  assert.equal(own.isTradingDay('2026-03-03'), false);
  assert.equal(own.isTradingDay('2026-02-16'), true, '台股表上的春節，自己給的表沒有');
  assert.equal(venueSchedule('TWSE').isTradingDay('2026-02-16'), false);
  // 自己給的表沒有年份的限制：台股表以外的年份也照它
  assert.equal(venueSchedule('TWSE', { holidays: ['2030-03-04'] }).isTradingDay('2030-03-04'), false);
  assert.equal(venueSchedule('TWSE').isTradingDay('2030-03-04'), true, '台股的表沒有 2030 年，照交易日');
});
