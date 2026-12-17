// 一張圖的橫軸：時刻 ↔ 第幾根＋那一根裡的比例（docs/tasks/drawing.md 第 1 段第 4 點）。
// 橫座標 x 照 Lightweight Charts 的邏輯座標：第 i 根的中心是 i，[i − 0.5, i + 0.5) 是第 i 根涵蓋的時間，
// 錨點在那一根裡照交易分鐘的比例擺（週 K、月 K 有連假的那一根也一樣，D-014 第 3 點）。
// - 已載入的 K 棒之間少了幾根（冷門股沒成交的分鐘、停止交易的日子）：那段時間縮成兩根之間的一條線（x 是 i + 0.5）。
// - 已載入的 K 棒以外：往前、往未來照市場的時段一根一根排（交易分鐘軸的第幾根），畫面外的錨點也有正確的位置，
//   線在畫面裡的那一段不會因為錨點捲出畫面就變了。
// 只在資料變的時候建一次；每一格畫面只拿 x 乘加成螢幕座標（docs/plans/drawing.md 5.2）。
import type { Micros } from '../types.ts';
import type { Bucket, BucketUnit, TradingMinuteAxis } from './trading-minutes.ts';
import { bucketUnit } from './trading-minutes.ts';

export interface SlotView {
  readonly interval: string;
  readonly unit: BucketUnit;
  /** 已載入的 K 棒有幾根。 */
  readonly count: number;
  /** 時刻 → 橫座標。 */
  slotOf(t: Micros): number;
  /** 累計交易分鐘（交易分鐘軸的）→ 橫座標。 */
  slotAtMinutes(minutes: number): number;
  /** 橫座標 → 時刻（盤中的那一刻）。 */
  timeOf(x: number): Micros;
  /** 第 i 根（可以是負的或 ≥ count：還沒載入或未來的位置）涵蓋的交易分鐘 [start, end)。 */
  span(i: number): { start: number; end: number };
  /** 開頭（交易分鐘）在 [m0, m1) 的已載入 K 棒：[第一根, 最後一根的下一根)。 */
  range(m0: number, m1: number): [number, number];
}

/** 橫座標拆成第幾根與那一根裡的比例（0 是開頭、1 是結尾）。 */
export function splitSlot(x: number): { index: number; fraction: number } {
  const index = Math.floor(x + 0.5);
  return { index, fraction: x + 0.5 - index };
}

/**
 * @param starts 已載入的 K 棒的 start（epoch 微秒），照時間排、不重複，至少一根。日 K 以上的 start 是那一天的 00:00（核心格式 2.5），
 *   夜盤從前一晚開始的交易日也一樣：每一根涵蓋的時間照交易分鐘軸的切法，不看 start 和下一根 start 之間。
 */
export function slotView(axis: TradingMinuteAxis, interval: string, starts: ArrayLike<number>): SlotView {
  const unit = bucketUnit(interval);
  const n = starts.length;
  if (n === 0) throw new RangeError('沒有 K 棒');
  const memo: (Bucket | undefined)[] = new Array(n);
  const bucket = (i: number): Bucket => (memo[i] ??= axis.bucketOf(unit, starts[i]!));
  /** 第一根開頭 ≥ m（strict 時 > m）的位置；都沒有回 n。 */
  const lowerBound = (m: number, strict: boolean): number => {
    let a = 0;
    let b = n;
    while (a < b) {
      const mid = (a + b) >> 1;
      const start = bucket(mid).start;
      if (strict ? start <= m : start < m) a = mid + 1;
      else b = mid;
    }
    return a;
  };
  const fraction = (m: number, b: { start: number; end: number }) => (b.end > b.start ? Math.min(1, Math.max(0, (m - b.start) / (b.end - b.start))) : 0);
  const span = (i: number): { start: number; end: number } => {
    if (i >= 0 && i < n) return bucket(i);
    return i < 0 ? axis.bucketAt(unit, bucket(0).index + i) : axis.bucketAt(unit, bucket(n - 1).index + (i - (n - 1)));
  };
  const slotAtMinutes = (m: number): number => {
    const i = lowerBound(m, true) - 1; // 最後一根開頭 ≤ m 的
    if (i < 0) {
      const b = axis.bucketAtMinutes(unit, m);
      return b.index - bucket(0).index - 0.5 + fraction(m, b);
    }
    const bi = bucket(i);
    if (m < bi.end) return i - 0.5 + fraction(m, bi);
    if (i < n - 1) return i + 0.5;
    const b = axis.bucketAtMinutes(unit, m);
    return n - 1 + (b.index - bi.index) - 0.5 + fraction(m, b);
  };
  return {
    interval,
    unit,
    count: n,
    span,
    slotAtMinutes,
    slotOf: (t) => slotAtMinutes(axis.minutesAt(t)),
    timeOf(x) {
      if (!Number.isFinite(x)) throw new RangeError('橫座標要是有限的數字');
      const { index, fraction: f } = splitSlot(x);
      const s = span(index);
      return axis.timeAt(s.start + f * (s.end - s.start));
    },
    range: (m0, m1) => [lowerBound(m0, false), lowerBound(m1, false)],
  };
}
