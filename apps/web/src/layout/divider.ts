// iPad 用手指調寬度、高度的把手（docs/tasks/desktop-layout.md 第 7 段第 5 點）：橫放在左欄和 K 線之間、直放在 K 線和下方那一塊之間。
// - 蓋在 dockview 那一條分隔線上（它只有幾像素寬、手指按不到，也沒有上下限）；中間的小把手按得到的範圍大，其他地方只比線寬一點，
//   不搶兩邊的點。不用先解鎖版面。
// - 在把手上點兩下回到預設。自己數兩下：touch-action: none 時 iOS 不一定送 dblclick。
// 拖的那一段（dragSize）K 線和接著的今日走勢之間的把手（snap.ts）也用。
import type { Side } from './side.ts';

/** 兩下之間最多隔多久（毫秒）、手指移動多遠以內還算點（像素）。 */
const DOUBLE_MS = 400;
const TAP_PX = 6;

export interface Divider {
  /** 照現在的位置畫；undefined 是不出現（電腦、收起來、版面裡沒有那一塊）。 */
  place(side: Side | undefined): void;
  dispose(): void;
}

/** 拖把手改的那一塊：在把手的哪一邊、按下去那時多大。 */
export interface Sized { axis: 'x' | 'y'; at: 'start' | 'end'; size: number }

/** 在 bar 上拖改大小、在 grip 上點兩下回到預設。回傳：stop 是拖到一半的停在現在的大小、不存；finish 是照放開算（要存）。 */
export function dragSize<S extends Sized>(bar: HTMLElement, grip: HTMLElement, act: { side(): S | undefined; resize(side: S, size: number): void; reset(side: S): void; done(): void }): { stop(): void; finish(): void } {
  let stop = () => {};
  let finish = () => {};
  let tapped = -Infinity;
  // 不讓瀏覽器把拖把手當成手勢：放開時手指還在動，Chromium 會當成慣性滑動，把接下來點別處的那一下吃掉（touch-action: none 擋不住）
  bar.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // 又一根手指按下來：前一根拖到這裡為止，從現在的大小重新開始
    finish();
    const side = act.side();
    if (!side) return;
    e.preventDefault();
    const { pointerId } = e;
    const from = side.axis === 'x' ? e.clientX : e.clientY;
    const sign = side.at === 'start' ? 1 : -1;
    let moved = false;
    let still = true;
    let want = side.size;
    let frame = 0;
    const apply = () => { frame = 0; act.resize(side, want); };
    const move = (m: PointerEvent) => {
      if (m.pointerId !== pointerId) return;
      if (Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) >= TAP_PX) still = false;
      const by = (side.axis === 'x' ? m.clientX : m.clientY) - from;
      if (!moved && Math.abs(by) < TAP_PX) return;
      moved = true;
      want = side.size + sign * by;
      if (!frame) frame = requestAnimationFrame(apply);
    };
    const end = (m: PointerEvent) => {
      if (m.pointerId !== pointerId) return;
      const at = m.timeStamp;
      stop();
      if (moved) { tapped = -Infinity; act.done(); return; }
      // 沿著分隔線滑過去不是點
      if (!still) { tapped = -Infinity; return; }
      if (m.type !== 'pointerup' || !grip.contains(e.target as Node)) return;
      if (at - tapped > DOUBLE_MS) { tapped = at; return; }
      tapped = -Infinity;
      act.reset(side);
      act.done();
    };
    finish = () => { stop(); tapped = -Infinity; if (moved) act.done(); };
    stop = () => {
      stop = finish = () => {};
      if (frame) { cancelAnimationFrame(frame); apply(); }
      bar.classList.remove('dragging');
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', end);
      bar.removeEventListener('pointercancel', end);
      if (bar.hasPointerCapture(pointerId)) bar.releasePointerCapture(pointerId);
    };
    bar.setPointerCapture(pointerId);
    bar.classList.add('dragging');
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
  });
  return { stop: () => stop(), finish: () => finish() };
}

export function createDivider(board: HTMLElement, act: { side(): Side | undefined; resize(side: Side, size: number): void; reset(side: Side): void; done(): void }): Divider {
  const bar = document.createElement('div');
  bar.className = 'dock-divider';
  bar.hidden = true;
  bar.setAttribute('role', 'separator');
  const grip = document.createElement('div');
  grip.className = 'dock-divider-grip';
  bar.append(grip);
  board.append(bar);

  const { stop } = dragSize(bar, grip, act);

  return {
    place(side) {
      bar.hidden = !side;
      if (!side) { stop(); return; }
      const x = side.axis === 'x';
      bar.dataset.axis = side.axis;
      bar.setAttribute('aria-orientation', x ? 'vertical' : 'horizontal');
      bar.setAttribute('aria-label', x ? '拖這裡調左欄的寬度，點兩下回到預設' : '拖這裡調下方的高度，點兩下回到預設');
      const start = side.at === 'start';
      const px = `${side.size}px`;
      Object.assign(bar.style, { left: x && start ? px : '', right: x && !start ? px : '', top: !x && start ? px : '', bottom: !x && !start ? px : '' });
    },
    dispose() { stop(); bar.remove(); },
  };
}
