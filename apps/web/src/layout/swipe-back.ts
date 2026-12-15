// 個股頁的左右滑（判斷在 swipe.ts）：
// - 回自選股（使用者 2026-12-12）：從畫面最左邊緣起手往右拖，個股頁跟著手指走、底下露出自選股頁；放開時夠快或夠遠就滑出去，不然彈回原位。
//   草稿 P10 起只認左邊緣起手（使用者 2026-12-15）：價格那一塊中間往右滑是換上一檔，別的地方往右滑不做事。
// - 換檔（草稿 P10，使用者 2026-12-15）：在價格那一塊（標題列、價格框、漲跌、備註）左右滑：往左是下一檔、往右是上一檔
//   （順序照自選股頁畫面上的，頭尾接起來）。那一塊跟著手指走，旁邊露出要換過去的那一檔的股名與幅度；放開時夠快或夠遠就換，不然彈回。
//   手指有左右移動才算滑：點備註、☆、鈴鐺照舊是點（滑過之後放開的那一下點擊不算）。
// 從標了 data-own-gesture 的地方（K 線圖，左右拖是看歷史）開始的都不算。
// 個股頁設了 touch-action: pan-y，左右的移動瀏覽器不拿去捲，全部交給這裡。
// 移動與放開掛在手指按下的那個元素上（不是個股頁）：價格跳動時報價會換掉裡面的字，按下的節點被拿掉後事件就不會冒泡到個股頁，
// 價格那一塊會卡在半路（獨立查核第 1 輪）。觸控事件一直送到按下時的那個元素，拿掉了也一樣。
import { fromEdge, releaseGoesBack, releaseSwitches, swipeStart, switchStart } from './swipe.ts';

/** 滑出去、彈回去的時間（ms）。 */
const ANIMATE_MS = 180;

export interface SwitchTarget {
  /** 上一檔、下一檔；不在自選股裡或不到兩檔時是 undefined（滑不動）。 */
  neighbours(): { prev: string; next: string } | undefined;
  /** 換過去之前露出來的那一塊（股名與幅度）。 */
  fillPeek(peek: HTMLElement, id: string): void;
  /** 換到這一檔。 */
  go(id: string, timeStamp: number): void;
}

export interface SwipeOptions {
  /** 價格那一塊：在這裡左右滑換檔。 */
  header?: HTMLElement;
  switching?: SwitchTarget;
  /** 換過一次檔（第一次的「左右滑可換檔」提示收起來）。 */
  onSwitched?(): void;
}

export function attachSwipeBack(board: HTMLElement, page: HTMLElement, back: () => void, options: SwipeOptions = {}): () => void {
  const { header, switching } = options;
  let start: { x: number; y: number; t: number; edge: boolean; inHeader: boolean } | undefined;
  let mode: 'back' | 'switch' | 'other' | undefined;
  let dx = 0;
  let frame = 0;
  let settling = 0;
  /** 正在播的動畫：回自選股的滑出去／彈回，或換檔的收尾。 */
  let settlingKind: 'back' | 'switch' | undefined;
  let settlingOut = false;
  /** 滑過之後放開的那一下點擊不算（點到備註、☆）。 */
  let swallowClickUntil = 0;
  let target: { prev: string; next: string } | undefined;
  const passive = { passive: true } as const;
  const peek = document.createElement('div');
  peek.className = 'ps-peek';
  peek.hidden = true;
  peek.setAttribute('aria-hidden', 'true');
  page.append(peek);

  // ---- 回自選股 ----
  const placeBack = () => {
    frame = 0;
    page.style.transform = dx > 0 ? `translate3d(${dx}px, 0, 0)` : '';
  };
  const beginBack = () => {
    board.classList.add('swiping');
    page.style.transition = 'none';
  };
  /** 放開之後：滑出去（回自選股）或彈回原位，動畫結束才把畫面收拾好。 */
  const settleBack = (out: boolean) => {
    cancelAnimationFrame(frame);
    frame = 0;
    page.style.transition = `transform ${ANIMATE_MS}ms ease-out`;
    page.style.transform = out ? 'translate3d(100%, 0, 0)' : '';
    clearTimeout(settling);
    settlingOut = out;
    settlingKind = 'back';
    settling = window.setTimeout(() => finishBack(out), ANIMATE_MS);
  };
  const finishBack = (out: boolean) => {
    clearTimeout(settling);
    settling = 0;
    settlingKind = undefined;
    page.style.transition = '';
    page.style.transform = '';
    board.classList.remove('swiping');
    if (out) back();
  };

  // ---- 換檔 ----
  /** 露出來的那一檔（往左拖露出下一檔，往右拖露出上一檔）。 */
  let peekFor: 'next' | 'prev' | undefined;
  const placeSwitch = () => {
    frame = 0;
    if (!header || !target) return;
    const side = dx < 0 ? 'next' : dx > 0 ? 'prev' : undefined;
    if (side !== peekFor) {
      peekFor = side;
      peek.hidden = !side;
      if (side) { peek.dataset.side = side; switching!.fillPeek(peek, target[side]); }
    }
    header.style.transform = dx ? `translate3d(${dx}px, 0, 0)` : '';
    if (side) {
      const w = page.clientWidth;
      peek.style.top = `${header.offsetTop}px`;
      peek.style.height = `${header.offsetHeight}px`;
      peek.style.transform = `translate3d(${side === 'next' ? w + dx : dx - w}px, 0, 0)`;
    }
  };
  const settleSwitch = (to: 'next' | 'prev' | undefined, timeStamp: number) => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!header) return;
    const w = page.clientWidth;
    const ease = `transform ${ANIMATE_MS}ms ease-out`;
    header.style.transition = ease;
    peek.style.transition = ease;
    header.style.transform = to ? `translate3d(${to === 'next' ? -w : w}px, 0, 0)` : '';
    if (peekFor) peek.style.transform = to ? 'translate3d(0, 0, 0)' : `translate3d(${peekFor === 'next' ? w : -w}px, 0, 0)`;
    const id = to && target ? target[to] : undefined;
    clearTimeout(settling);
    settlingOut = false;
    settlingKind = 'switch';
    settling = window.setTimeout(() => {
      settling = 0;
      settlingKind = undefined;
      if (id) { switching!.go(id, timeStamp); options.onSwitched?.(); }
      // 換好之後價格那一塊回到原位（內容已經是新的那一檔），露出來的那一塊收起來
      header.style.transition = '';
      header.style.transform = '';
      peek.style.transition = '';
      peek.style.transform = '';
      peek.hidden = true;
      peekFor = undefined;
      page.classList.remove('ps-switching');
    }, ANIMATE_MS);
  };

  /** 這一次手勢的移動與放開掛在哪個元素上。 */
  let tracked: EventTarget | undefined;
  const untrack = () => {
    if (!tracked) return;
    tracked.removeEventListener('touchmove', onMove as EventListener);
    tracked.removeEventListener('touchend', onEnd as EventListener);
    tracked.removeEventListener('touchcancel', onCancel as EventListener);
    tracked = undefined;
  };
  const onStart = (e: TouchEvent) => {
    const t = e.touches[0];
    const own = e.target instanceof Element && e.target.closest('[data-own-gesture]');
    // 上一次的手勢沒收到放開（不該發生，保險）：先收回原位
    if (mode === 'back') settleBack(false);
    else if (mode === 'switch') settleSwitch(undefined, e.timeStamp);
    mode = undefined;
    // 正在彈回去時又按下：直接收好再開始；正在滑出去（要回自選股了）或換檔動畫中的不接
    if (settling && settlingKind === 'back' && !settlingOut) finishBack(false);
    untrack();
    if (!t || e.touches.length !== 1 || own || settling || !e.target) { start = undefined; return; }
    tracked = e.target;
    tracked.addEventListener('touchmove', onMove as EventListener, passive);
    tracked.addEventListener('touchend', onEnd as EventListener, passive);
    tracked.addEventListener('touchcancel', onCancel as EventListener, passive);
    const box = page.getBoundingClientRect();
    const inHeader = !!header && e.target instanceof Node && header.contains(e.target);
    start = { x: t.clientX, y: t.clientY, t: e.timeStamp, edge: fromEdge(t.clientX - box.left), inHeader };
    mode = undefined;
    dx = 0;
  };
  const onMove = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!start || !t || e.touches.length > 1) {
      if (mode === 'back') settleBack(false);
      if (mode === 'switch') settleSwitch(undefined, e.timeStamp);
      start = undefined;
      mode = undefined;
      return;
    }
    const x = t.clientX - start.x, y = t.clientY - start.y;
    if (mode === undefined) {
      if (start.edge) mode = swipeStart(x, y);
      else if (start.inHeader && switching) {
        const m = switchStart(x, y);
        target = m === 'switch' ? switching.neighbours() : undefined;
        mode = m === 'switch' && !target ? 'other' : m;
      } else mode = Math.abs(x) >= 10 || Math.abs(y) >= 10 ? 'other' : undefined;
      if (mode === 'back') beginBack();
      if (mode === 'switch' && header) { header.style.transition = 'none'; peek.style.transition = 'none'; page.classList.add('ps-switching'); }
    }
    if (mode === 'back') {
      dx = Math.max(0, x);
      if (!frame) frame = requestAnimationFrame(placeBack);
    } else if (mode === 'switch') {
      dx = x;
      if (!frame) frame = requestAnimationFrame(placeSwitch);
    }
  };
  const onEnd = (e: TouchEvent) => {
    // 還有別的手指按著（放開的可能是後來那一根，最後一根的放開不一定送到這裡）：當成取消，收回原位
    if (e.touches.length) { onCancel(e); return; }
    untrack();
    const t = e.changedTouches[0];
    const s = start;
    const m = mode;
    start = undefined;
    mode = undefined;
    if (!s || !t) {
      if (m === 'back') settleBack(false);
      if (m === 'switch') settleSwitch(undefined, e.timeStamp);
      return;
    }
    if (m === 'back') settleBack(releaseGoesBack(t.clientX - s.x, t.clientY - s.y, e.timeStamp - s.t, page.clientWidth));
    else if (m === 'switch') {
      swallowClickUntil = e.timeStamp + 400;
      settleSwitch(releaseSwitches(t.clientX - s.x, t.clientY - s.y, e.timeStamp - s.t, page.clientWidth), e.timeStamp);
    }
  };
  const onCancel = (e: TouchEvent) => {
    untrack();
    start = undefined;
    if (mode === 'back') settleBack(false);
    if (mode === 'switch') settleSwitch(undefined, e.timeStamp);
    mode = undefined;
  };
  const onClick = (e: MouseEvent) => {
    if (e.timeStamp > swallowClickUntil) return;
    e.preventDefault();
    e.stopPropagation();
  };
  page.addEventListener('touchstart', onStart, passive);
  header?.addEventListener('click', onClick, true);
  return () => {
    page.removeEventListener('touchstart', onStart);
    untrack();
    header?.removeEventListener('click', onClick, true);
    cancelAnimationFrame(frame);
    clearTimeout(settling);
    peek.remove();
  };
}
