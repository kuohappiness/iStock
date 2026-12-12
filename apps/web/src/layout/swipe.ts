// 個股頁往右滑回自選股（使用者 2026-12-12）：純函式，判斷一次手指的移動算不算「往右滑」。
// 接手指事件的在 phone.ts；這裡不碰畫面，給沒有 DOM 的測試用。

/** 往右至少滑這麼遠（px）。 */
export const SWIPE_MIN_DX = 70;
/** 最久這麼久（ms）：慢慢拖的是在看東西，不算。 */
export const SWIPE_MAX_MS = 800;

/** dx、dy：手指從按下到放開移動的距離（往右、往下是正）；ms：經過的時間。 */
export function isBackSwipe(dx: number, dy: number, ms: number): boolean {
  // 大致水平：上下移動不到左右的一半（斜著捲頁面的不算）
  return dx >= SWIPE_MIN_DX && Math.abs(dy) < dx / 2 && ms <= SWIPE_MAX_MS;
}
