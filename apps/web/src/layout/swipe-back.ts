// 手機個股頁往右滑回自選股（使用者 2026-12-12，判斷在 swipe.ts）：手指往右拖時個股頁跟著手指走、底下露出自選股頁；
// 放開時夠快或夠遠就滑出去回自選股，不然彈回原位。從標了 data-own-gesture 的地方（K 線圖，左右拖是看歷史）開始的不算。
// 個股頁設了 touch-action: pan-y，左右的移動瀏覽器不拿去捲，全部交給這裡。
import { releaseGoesBack, swipeStart } from './swipe.ts';

/** 滑出去、彈回去的時間（ms）。 */
const ANIMATE_MS = 180;

export function attachSwipeBack(board: HTMLElement, page: HTMLElement, back: () => void): () => void {
  let start: { x: number; y: number; t: number } | undefined;
  let mode: 'back' | 'other' | undefined;
  let dx = 0;
  let frame = 0;
  let settling = 0;
  let settlingOut = false;

  const place = () => {
    frame = 0;
    page.style.transform = dx > 0 ? `translate3d(${dx}px, 0, 0)` : '';
  };
  const begin = () => {
    board.classList.add('swiping');
    page.style.transition = 'none';
  };
  /** 放開之後：滑出去（回自選股）或彈回原位，動畫結束才把畫面收拾好。 */
  const settle = (out: boolean) => {
    cancelAnimationFrame(frame);
    frame = 0;
    page.style.transition = `transform ${ANIMATE_MS}ms ease-out`;
    page.style.transform = out ? 'translate3d(100%, 0, 0)' : '';
    clearTimeout(settling);
    settlingOut = out;
    settling = window.setTimeout(() => finish(out), ANIMATE_MS);
  };
  const finish = (out: boolean) => {
    clearTimeout(settling);
    settling = 0;
    page.style.transition = '';
    page.style.transform = '';
    board.classList.remove('swiping');
    if (out) back();
  };

  const onStart = (e: TouchEvent) => {
    const t = e.touches[0];
    const own = e.target instanceof Element && e.target.closest('[data-own-gesture]');
    // 正在彈回去時又按下：直接收好再開始；正在滑出去（要回自選股了）的不接
    if (settling && !settlingOut) finish(false);
    start = e.touches.length === 1 && t && !own && !settling ? { x: t.clientX, y: t.clientY, t: e.timeStamp } : undefined;
    mode = undefined;
    dx = 0;
  };
  const onMove = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!start || !t || e.touches.length > 1) {
      if (mode === 'back') settle(false);
      start = undefined;
      return;
    }
    const x = t.clientX - start.x, y = t.clientY - start.y;
    if (mode === undefined) {
      mode = swipeStart(x, y);
      if (mode === 'back') begin();
    }
    if (mode !== 'back') return;
    dx = Math.max(0, x);
    if (!frame) frame = requestAnimationFrame(place);
  };
  const onEnd = (e: TouchEvent) => {
    const t = e.changedTouches[0];
    const s = start;
    start = undefined;
    if (mode !== 'back' || !s || !t) return;
    mode = undefined;
    settle(releaseGoesBack(t.clientX - s.x, t.clientY - s.y, e.timeStamp - s.t, page.clientWidth));
  };
  const onCancel = () => {
    start = undefined;
    if (mode === 'back') settle(false);
    mode = undefined;
  };
  const passive = { passive: true } as const;
  page.addEventListener('touchstart', onStart, passive);
  page.addEventListener('touchmove', onMove, passive);
  page.addEventListener('touchend', onEnd, passive);
  page.addEventListener('touchcancel', onCancel, passive);
  return () => {
    page.removeEventListener('touchstart', onStart);
    page.removeEventListener('touchmove', onMove);
    page.removeEventListener('touchend', onEnd);
    page.removeEventListener('touchcancel', onCancel);
    cancelAnimationFrame(frame);
    clearTimeout(settling);
  };
}
