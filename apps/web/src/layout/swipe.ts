// 個股頁往右滑回自選股（使用者 2026-12-12）：純函式，判斷手指的移動。接手指事件、讓畫面跟著手指走的在 swipe-back.ts；
// 這裡不碰畫面，給沒有 DOM 的測試用。

/** 快速一撥：往右至少這麼遠（px）。 */
export const SWIPE_MIN_DX = 70;
/** 快速一撥：最久這麼久（ms）。 */
export const SWIPE_MAX_MS = 800;
/** 手指動了這麼遠（px）才決定是左右還是上下。 */
export const SWIPE_DECIDE_PX = 10;
/** 慢慢拖：拖過畫面寬度的這個比例，放開也算回去。 */
export const SWIPE_FAR = 0.4;

/** 手指剛開始動的方向：還分不出來是 undefined；往右（大致水平）才是 back，其他（上下捲、往左）是 other。 */
export function swipeStart(dx: number, dy: number): 'back' | 'other' | undefined {
  if (Math.abs(dx) < SWIPE_DECIDE_PX && Math.abs(dy) < SWIPE_DECIDE_PX) return undefined;
  return dx > 0 && Math.abs(dy) < dx ? 'back' : 'other';
}

/** 快速往右一撥：大致水平（上下不到左右的一半）、夠遠、夠快。dx、dy 往右、往下是正；ms 是經過的時間。 */
export function isBackSwipe(dx: number, dy: number, ms: number): boolean {
  return dx >= SWIPE_MIN_DX && Math.abs(dy) < dx / 2 && ms <= SWIPE_MAX_MS;
}

/** 放開時回不回去：快速一撥，或拖過畫面寬度的 4 成。 */
export function releaseGoesBack(dx: number, dy: number, ms: number, width: number): boolean {
  return isBackSwipe(dx, dy, ms) || dx >= width * SWIPE_FAR;
}

/** 回自選股只從畫面最左邊這麼寬（px）的地方起手（草稿 P10：價格那一塊中間往右滑是換上一檔，使用者 2026-12-15）。 */
export const EDGE_PX = 28;

/** 從左邊緣起手（回自選股）。 */
export function fromEdge(x: number): boolean {
  return x <= EDGE_PX;
}

/** 價格那一塊左右滑換檔：手指剛開始動時，大致水平（左右都算）才是 switch。 */
export function switchStart(dx: number, dy: number): 'switch' | 'other' | undefined {
  if (Math.abs(dx) < SWIPE_DECIDE_PX && Math.abs(dy) < SWIPE_DECIDE_PX) return undefined;
  return Math.abs(dy) < Math.abs(dx) ? 'switch' : 'other';
}

/**
 * 放開時換不換檔：快速一撥（和回自選股同一個標準，左右都算）或拖過寬度的 3 成。
 * 往左（dx < 0）是下一檔、往右是上一檔；不換是 undefined。
 */
export function releaseSwitches(dx: number, dy: number, ms: number, width: number): 'next' | 'prev' | undefined {
  const far = Math.abs(dx) >= width * 0.3;
  if (!isBackSwipe(Math.abs(dx), dy, ms) && !far) return undefined;
  return dx < 0 ? 'next' : 'prev';
}
