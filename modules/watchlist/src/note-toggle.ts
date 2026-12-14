// 手機個股頁的備註開關（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，草稿 P09）：
// - 標題列右邊的備註圖示（說明書的 provides.widgets 交給「個股的標題列」）是開關：點一下打開或收起價格右邊的備註框（note-line.ts）。
// - 切換後同一個群組的每一檔都照這樣（使用者 2026-12-15）：開關記在自選股目前看的那個群組上。
//   💡 每個群組各記一份、存在這台裝置（localStorage）；要不要跟著人走（換一台也一樣）還沒談。
// - 開著是重點色加淡色底、收起來是灰色；收起來而且這一檔有備註時，圖示右上角一個重點色的小圓點（開著時看備註框就知道，不加）。
// 電腦版的備註在 K 線標題列下面那一行，沒有這個開關：電腦版不顯示。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { InstrumentId, WatchlistAccess, Widget, WidgetContext, WidgetFactory } from '@istock/sdk';

const KEY = 'istock.wl.notes';
const listeners = new Set<() => void>();

const read = (): Record<string, boolean> => {
  try { const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null'); return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, boolean> : {}; } catch { return {}; }
};

/** 這個群組的備註框開著嗎（沒記過的預設開著；沒有群組時看「沒有群組」那一份）。 */
export function notesOpen(access: Pick<WatchlistAccess, 'current'>): boolean {
  return read()[access.current() ?? ''] !== false;
}

/** 開或收這個群組的備註框：同一台裝置上開著的開關與備註框一起換。 */
export function setNotesOpen(access: Pick<WatchlistAccess, 'current'>, open: boolean): void {
  const all = read();
  const group = access.current() ?? '';
  if (open) delete all[group]; else all[group] = false;
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* 存不了：只換這一次 */ }
  for (const fn of listeners) fn();
}

/** 開關換了（這個分頁裡）。 */
export function onNotesOpen(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 一張紙（右上折角），有備註時裡面兩條字線；右上角的小圓點用樣式畫。 */
const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z"/><path d="M14 3.5V7a1 1 0 0 0 1 1h3.5"/><path class="wl-nt-lines" d="M9 12.5h6M9 16h3.8"/></svg><span class="wl-nt-dot"></span>';

export const createNoteToggle: WidgetFactory<HTMLElement> = (context: WidgetContext<HTMLElement>): Widget => {
  const access = context.watchlist;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'wl-nt';
  button.innerHTML = ICON;
  // 電腦版沒有這個開關（備註在 K 線標題列下面那一行）
  button.hidden = context.layout !== 'phone';
  context.element.append(button);
  let current: InstrumentId | undefined;
  const render = () => {
    if (context.layout !== 'phone') return;
    const open = notesOpen(access);
    const has = current !== undefined && !!access.note(current);
    button.classList.toggle('on', open);
    button.classList.toggle('has', has);
    button.setAttribute('aria-pressed', String(open));
    button.setAttribute('aria-label', open ? '備註：開著（點了收起來）' : has ? '備註：收起來了，這一檔有備註（點了打開）' : '備註：收起來了（點了打開）');
  };
  button.addEventListener('click', () => setNotesOpen(access, !notesOpen(access)));
  const offOpen = onNotesOpen(render);
  // 改了備註；換群組（setCurrent 不叫 onChange）是在自選股頁換的：個股頁再顯示出來時重看一次
  const offChange = access.onChange(render);
  const shown = typeof ResizeObserver === 'function' ? new ResizeObserver(render) : undefined;
  shown?.observe(button);
  render();
  return {
    setInstrument(id) { current = id; render(); },
    dispose() { offOpen(); offChange(); shown?.disconnect(); button.remove(); },
  };
};
