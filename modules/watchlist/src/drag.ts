// 自選股的列拖曳排序（docs/tasks/first-release-batch1.md 3b 第 3 點）。用 Pointer Events 自己做，滑鼠與觸控同一套：
// - 滑鼠（電腦、接觸控板或滑鼠的 iPad）：直接拖那一列，上下移動超過 💡 6 px 才算拖（沒超過的是點一下，照常切換個股）。
// - 觸控（iPhone、iPad 的手指）：只在「編輯」時的把手上拖，把手設 touch-action: none；其他地方照常捲動。
// 拖的時候直接把那一列在表格裡搬到手指或游標的位置；放開之後把新的順序交給 onDrop（順序沒變不叫）。
// 放開、取消聽的是整個視窗（捕獲階段）：在表格外放開也收得到。列被搬動時瀏覽器會放掉 pointer capture，不靠它（審查 S1）。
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
  /** 列排的方向：y 是一列一列往下（預設），x 是每檔一欄往右（電腦版的橫式）。 */
  axis?(): 'x' | 'y';
  /** 每一次按下去的手勢結束（不管有沒有拖、有沒有改順序、是不是取消）。 */
  onEnd?(): void;
}

export interface RowDrag {
  /** 正在拖（這段時間不要重畫表格）。 */
  active(): boolean;
  dispose(): void;
}

const orderOf = (body: HTMLTableSectionElement): InstrumentId[] => [...body.rows].map((tr) => tr.dataset.instrument!);

export function rowDrag(options: RowDragOptions): RowDrag {
  const { body, scroller } = options;
  let state: { row: HTMLTableRowElement; pointer: number; mouse: boolean; startX: number; startY: number; x: boolean; started: boolean; before: InstrumentId[] } | undefined;

  const moveTo = (clientX: number, clientY: number) => {
    const row = state!.row;
    const box = scroller.getBoundingClientRect();
    const others = [...body.rows].filter((tr) => tr !== row);
    let after: HTMLTableRowElement | undefined;
    if (state!.x) {
      if (clientX < box.left + EDGE_PX) scroller.scrollLeft -= EDGE_PX / 2;
      else if (clientX > box.right - EDGE_PX) scroller.scrollLeft += EDGE_PX / 2;
      after = others.find((tr) => { const r = tr.getBoundingClientRect(); return clientX < r.left + r.width / 2; });
    } else {
      if (clientY < box.top + EDGE_PX) scroller.scrollTop -= EDGE_PX / 2;
      else if (clientY > box.bottom - EDGE_PX) scroller.scrollTop += EDGE_PX / 2;
      after = others.find((tr) => { const r = tr.getBoundingClientRect(); return clientY < r.top + r.height / 2; });
    }
    if (after) { if (row.nextSibling !== after) body.insertBefore(row, after); } else if (body.lastElementChild !== row) body.append(row);
  };

  const finish = (commit: boolean) => {
    const s = state;
    state = undefined;
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    if (!s) return;
    try {
      if (!s.started) return;
      s.row.classList.remove('dragging');
      body.classList.remove('wl-dragging');
      const rowsNow = [...body.rows];
      // 拖的期間表格被換掉了（不該發生：拖的時候不重畫），這一次不算
      if (!s.row.isConnected || rowsNow.length !== s.before.length) return;
      const after = orderOf(body);
      if (!commit) {
        // 取消（例如被系統打斷）：照原本的順序放回去
        const byId = new Map(rowsNow.map((tr) => [tr.dataset.instrument!, tr]));
        body.replaceChildren(...s.before.flatMap((id) => (byId.get(id) ? [byId.get(id)!] : [])));
        return;
      }
      if (after.some((id, i) => id !== s.before[i])) options.onDrop(after);
    } finally {
      options.onEnd?.();
    }
  };

  const start = () => {
    const s = state!;
    s.started = true;
    s.row.classList.add('dragging');
    body.classList.add('wl-dragging');
  };

  function onMove(e: PointerEvent): void {
    if (!state || e.pointerId !== state.pointer) return;
    // 滑鼠的鍵已經放開了（放開的事件在視窗外、沒收到）：當成放開
    if (state.mouse && e.buttons === 0) { finish(true); return; }
    // 那一列已經不在表格裡（還沒開始拖時清單重畫了）：這次不算
    if (!state.row.isConnected) { finish(false); return; }
    if (!state.started) {
      if (Math.abs(state.x ? e.clientX - state.startX : e.clientY - state.startY) < DRAG_THRESHOLD_PX) return;
      start();
    }
    e.preventDefault();
    moveTo(e.clientX, e.clientY);
  }

  // 放開：拖過的話在捕獲階段就攔下來，列自己的 pointerup（點一下切換個股）不會收到。
  function onUp(e: PointerEvent): void {
    if (!state || e.pointerId !== state.pointer) return;
    if (state.started) e.stopPropagation();
    finish(true);
  }
  function onCancel(e: PointerEvent): void { if (state && e.pointerId === state.pointer) finish(false); }

  const onDown = (e: PointerEvent) => {
    if (state || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const row = (e.target as Element).closest('tr');
    if (!row || row.parentElement !== body) return;
    const mode = options.mode(e, row);
    if (!mode) return;
    state = { row, pointer: e.pointerId, mouse: e.pointerType === 'mouse', startX: e.clientX, startY: e.clientY, x: options.axis?.() === 'x', started: false, before: orderOf(body) };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    if (mode === 'now') { e.preventDefault(); start(); }
  };

  body.addEventListener('pointerdown', onDown);

  return {
    active: () => state?.started === true,
    dispose: () => {
      finish(false);
      body.removeEventListener('pointerdown', onDown);
    },
  };
}
