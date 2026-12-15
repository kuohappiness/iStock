// 手機個股頁上下兩層拖拉改高度的計算（草稿 P10，使用者 2026-12-15）：不碰 DOM，Node 的測試直接用；畫面在 phone-panes.ts。

/** 預設上層佔的比例（上層稍高：1.25 比 1）。 */
export const DEFAULT_SPLIT = 1.25 / 2.25;
/** 兩層各自最少留多高（px，含分頁列）：上層看得到幾根 K 棒、下層看得到幾列五檔。 */
export const MIN_UPPER = 150;
export const MIN_LOWER = 120;
/** 拖到這裡時上層佔的比例：total 是兩層加起來的高度；放不下兩個最小高度時照預設。 */
export function dragSplit(startUpper: number, dy: number, total: number): number {
  if (total < MIN_UPPER + MIN_LOWER) return DEFAULT_SPLIT;
  const upper = Math.min(Math.max(startUpper + dy, MIN_UPPER), total - MIN_LOWER);
  return upper / total;
}

/** 照存的比例排時守住兩個最小高度（總高度會變：換檔列打開、換一台螢幕）；放不下兩個最小高度時照存的。只影響畫面，不改存的。 */
export function fitSplit(split: number, total: number): number {
  if (total < MIN_UPPER + MIN_LOWER) return split;
  return Math.min(Math.max(split, MIN_UPPER / total), 1 - MIN_LOWER / total);
}
