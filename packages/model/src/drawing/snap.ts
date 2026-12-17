// 吸附的語意（D-014 第 2 點，docs/plans/drawing.md 4.4，docs/tasks/drawing.md 第 1 段第 5 點）。
// 錨點記著「span 那個週期裡、包含 t 的那一根的開高低收哪一個」。換到比 span 細的圖（日 K 吸的、看 5 分 K）時，
// 用這張圖自己載入的 K 棒找那一期裡最高（最低）的第一根，錨點落在那一根的中心；不另外向伺服器查 1 分 K。
// 那一期的 K 棒還沒載入時，先落在那一期第一根的位置，載入後重算（畫線模組在資料變時本來就重算）。
// 換到一樣或比較粗的圖時照 t 擺。價格不變（存的原始價格），只換位置。
import type { DrawingPoint } from './format.ts';
import type { SlotView } from './slots.ts';
import type { TradingMinuteAxis } from './trading-minutes.ts';
import { bucketUnit } from './trading-minutes.ts';

/** 看的那張圖每一根的開高低收（和 SlotView 的 K 棒一一對應），價格的單位不拘，只拿來比大小。 */
export interface ViewPrices {
  open?: ArrayLike<number>;
  high?: ArrayLike<number>;
  low?: ArrayLike<number>;
  close?: ArrayLike<number>;
}

/**
 * 吸附過的錨點在這張圖上的橫座標（那一根的中心）；沒有吸附、或這張圖不比 span 細時回 undefined（照 t 用 slotOf 擺）。
 * @param compareFor 給那一期（交易分鐘的範圍），回傳比大小之前怎麼換第 i 根的價格（例如週 K 吸的、那一週中間除息：換回畫的那種基準再比）；
 *   回 undefined 或不給就直接比。只在那一期裡有除權息、換月時才要換（同一個式子不改變大小順序）。
 * @param target 錨點存的價格（換成和 compareFor 換過的同一種基準）：最高、最低找那一期裡「等於它」的第一根，沒有才找最高（最低）的。
 *   吸在還沒收完的那一根（盤中吸今天的最高，之後又創新高）時，錨點留在吸的那一刻的高點那一根，不搬到新高那一根（畫線第 4 段，backlog 第 1 段 S4）。
 */
export function snapSlot(
  point: DrawingPoint, view: SlotView, axis: TradingMinuteAxis, prices: ViewPrices,
  compareFor?: (period: { start: number; end: number }) => ((value: number, index: number) => number) | undefined,
  target?: number,
): number | undefined {
  const snap = point.snap;
  if (!snap || point.t === undefined) return undefined;
  let spanUnit;
  try { spanUnit = bucketUnit(snap.span); } catch { return undefined; }
  const period = axis.bucketOf(spanUnit, point.t);
  const here = axis.bucketOf(view.unit, point.t);
  // 這張圖的那一根要整根在那一期裡、而且比較短，才算比 span 細
  const finer = here.start >= period.start && here.end <= period.end && here.end - here.start < period.end - period.start;
  if (!finer) return undefined;
  const [i0, i1] = view.range(period.start, period.end);
  // 開頭與結尾那一根要整根在那一期裡（資料的切法和這裡不同時不吸）
  const inside: number[] = [];
  for (let i = i0; i < i1; i++) {
    const s = view.span(i);
    if (s.start >= period.start && s.end <= period.end) inside.push(i);
  }
  const values = prices[snap.at];
  // 圖上第一根比那一期的開頭晚（只載入了後半）：那一期前面可能還有沒載入的，還不知道最高在哪，和沒載入一樣
  // （冷門股那一期開頭沒成交時也當成這樣；只影響圖上最早的那一期，往前載入後重算就對了）
  const whole = !(i0 === 0 && view.count > 0 && view.span(0).start > period.start);
  if (whole && inside.length && values) {
    const compare = compareFor?.(period);
    if (snap.at === 'open') return inside[0]!;
    if (snap.at === 'close') return inside[inside.length - 1]!;
    if (target !== undefined && Number.isFinite(target)) {
      const tolerance = Math.abs(target) * 1e-9 + 1e-9;
      for (const i of inside) if (Math.abs(valueAt(values, i, compare) - target) <= tolerance) return i;
    }
    const pick = snap.at === 'high' ? (a: number, b: number) => a > b : (a: number, b: number) => a < b;
    let best = inside[0]!;
    let bestValue = valueAt(values, best, compare);
    for (const i of inside) {
      const v = valueAt(values, i, compare);
      if (!Number.isNaN(v) && (Number.isNaN(bestValue) || pick(v, bestValue))) { best = i; bestValue = v; }
    }
    return best;
  }
  // 那一期在已載入的範圍中間、卻一根都沒有（那段沒有資料）：照 t 擺在缺口上，和沒吸附的一樣
  if (!inside.length && i0 === i1 && i0 > 0 && i1 < view.count) return undefined;
  // 還沒載入（或只載入一部分）：那一期第一根的中心
  return Math.floor(view.slotAtMinutes(period.start) + 0.5);
}

const valueAt = (values: ArrayLike<number>, i: number, compare?: (value: number, index: number) => number) =>
  (compare ? compare(values[i]!, i) : values[i]!);
