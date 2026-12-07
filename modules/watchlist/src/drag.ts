// 自選股的列拖曳排序（docs/tasks/first-release-batch1.md 3b 第 3 點）。用 Pointer Events 自己做，滑鼠與觸控同一套：
// - 滑鼠（電腦、接觸控板或滑鼠的 iPad）：直接拖那一列，上下移動超過 💡 6 px 才算拖（沒超過的是點一下，照常切換個股）。
// - 觸控（iPhone、iPad 的手指）：只在「編輯」時的把手上拖，把手設 touch-action: none；其他地方照常捲動。
// 拖的時候直接把那一列在表格裡搬到手指或游標的位置；放開之後把新的順序交給 onDrop（順序沒變不叫）。
import type { InstrumentId } from '@istock/sdk';

/** 💡 滑鼠移動多少才算開始拖。 */
export const DRAG_THRESHOLD_PX = 6;
/** 💡 拖到捲動區的上下邊緣多近就自動捲。 */
const EDGE_PX = 32;

export interface RowDragOptions {
  body: HTMLTableSectionElement;
  scroller: HTMLElement;
  /** 這次按下去能不能拖：now 是馬上開始（把手），threshold 是移動超過門檻才開始（滑鼠拖整列），false 是不拖。 */
  mode(event: PointerEvent, row: HTMLTableRowElement): 'now' | 'threshold' | false;
  onDrop(order: InstrumentId[]): void;
}

export interface RowDrag {
  /** 正在拖（這段時間不要重畫表格）。 */
  active(): boolean;
  dispose(): void;
}

const orderOf = (body: HTMLTableSectionElement): InstrumentId[] => [...body.rows].map((tr) => tr.dataset.instrument!);

export function rowDrag(options: RowDragOptions): RowDrag {
  const { body, scroller } = options;
  let state: { row: HTMLTableRowElement; pointer: number; startY: number; started: boolean; before: InstrumentId[] } | undefined;

  const moveTo = (clientY: number) => {
    const row = state!.row;
    const box = scroller.getBoundingClientRect();
    if (clientY < box.top + EDGE_PX) scroller.scrollTop -= EDGE_PX / 2;
    else if (clientY > box.bottom - EDGE_PX) scroller.scrollTop += EDGE_PX / 2;
    const others = [...body.rows].filter((tr) => tr !== row);
    const after = others.find((tr) => { const r = tr.getBoundingClientRect(); return clientY < r.top + r.height / 2; });
    if (after) { if (row.nextSibling !== after) body.insertBefore(row, after); } else if (body.lastElementChild !== row) body.append(row);
  };

  const finish = (commit: boolean) => {
    const s = state;
    state = undefined;
    if (!s) return;
    try { s.row.releasePointerCapture(s.pointer); } catch { /* 已經放掉了 */ }
    if (!s.started) return;
    s.row.classList.remove('dragging');
    body.classList.remove('wl-dragging');
    const after = orderOf(body);
    if (!commit) {
      // 取消（例如被系統打斷）：照原本的順序放回去
      const byId = new Map([...body.rows].map((tr) => [tr.dataset.instrument!, tr]));
      body.replaceChildren(...s.before.map((id) => byId.get(id)!).filter(Boolean));
      return;
    }
    if (after.some((id, i) => id !== s.before[i])) options.onDrop(after);
  };

  const onDown = (e: PointerEvent) => {
    if (state || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const row = (e.target as Element).closest('tr');
    if (!row || row.parentElement !== body) return;
    const mode = options.mode(e, row);
    if (!mode) return;
    state = { row, pointer: e.pointerId, startY: e.clientY, started: false, before: orderOf(body) };
    if (mode === 'now') { e.preventDefault(); start(); }
  };

  const start = () => {
    const s = state!;
    s.started = true;
    s.row.classList.add('dragging');
    body.classList.add('wl-dragging');
    try { s.row.setPointerCapture(s.pointer); } catch { /* 有些瀏覽器在按下之後才給 */ }
  };

  const onMove = (e: PointerEvent) => {
    if (!state || e.pointerId !== state.pointer) return;
    if (!state.started) {
      if (Math.abs(e.clientY - state.startY) < DRAG_THRESHOLD_PX) return;
      start();
    }
    e.preventDefault();
    moveTo(e.clientY);
  };

  // 放開：拖過的話在捕獲階段就攔下來，列自己的 pointerup（點一下切換個股）不會收到。
  const onUp = (e: PointerEvent) => {
    if (!state || e.pointerId !== state.pointer) return;
    if (state.started) e.stopPropagation();
    finish(true);
  };
  const onCancel = (e: PointerEvent) => { if (state && e.pointerId === state.pointer) finish(false); };

  body.addEventListener('pointerdown', onDown);
  body.addEventListener('pointermove', onMove);
  body.addEventListener('pointerup', onUp, true);
  body.addEventListener('pointercancel', onCancel);

  return {
    active: () => state?.started === true,
    dispose: () => {
      finish(false);
      body.removeEventListener('pointerdown', onDown);
      body.removeEventListener('pointermove', onMove);
      body.removeEventListener('pointerup', onUp, true);
      body.removeEventListener('pointercancel', onCancel);
    },
  };
}
