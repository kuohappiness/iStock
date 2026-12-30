// 備註按鈕（說明書的 provides.widgets 交給 instrumentNoteAction：手機在標題列，電腦在 K 線標題列的漲跌幅後面；docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，草稿 P09）：
// - 這一檔還沒有備註：點了打開編輯框（note-line.ts 沒內容時不出現，使用者 2026-12-30）。
// - 有備註：電腦點了修改；手機是開關，點一下打開或收起價格右邊的備註框。
// - 切換後同一個群組的每一檔都照這樣（使用者 2026-12-15）：開關記在自選股目前看的那個群組上。
//   💡 每個群組各記一份、存在這台裝置（localStorage）；要不要跟著人走（換一台也一樣）還沒談。
// - 備註看得到時是重點色（不加底色，使用者 2026-12-30）、其他是灰色；有備註但收起來時，圖示右上角一個重點色的小圓點。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { InstrumentId, WatchlistAccess, Widget, WidgetContext, WidgetFactory } from '@istock/sdk';
import { loadPrefs, onPrefs } from './desk-prefs.ts';
import type { PrefsStore } from './desk-prefs.ts';
import { createNoteEditor, noteTitle } from './note.ts';
import type { NoteEditor } from './note.ts';

const KEY = 'istock.wl.notes';
const listeners = new Set<() => void>();

export const deviceStore = (): PrefsStore | undefined => { try { return localStorage; } catch { return undefined; } };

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
  const phone = context.layout === 'phone';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = phone ? 'wl-nt' : 'wl-nt wl-nt-desk';
  button.innerHTML = ICON;
  context.element.append(button);
  let current: InstrumentId | undefined;
  let editor: NoteEditor | undefined;
  /** 電腦：自選股「⋯」裡的「K 線上的備註」。 */
  let deskOn = phone || loadPrefs(deviceStore()).note;
  const render = () => {
    const note = current === undefined ? undefined : access.note(current);
    const open = phone ? notesOpen(access) : deskOn;
    button.disabled = current === undefined;
    button.classList.toggle('on', !!note && open);
    button.classList.toggle('has', !!note);
    // 只有手機、有備註時才是開關
    if (phone && note) button.setAttribute('aria-pressed', String(open)); else button.removeAttribute('aria-pressed');
    const label = !note ? '寫備註' : !phone ? '修改備註' : open ? '備註：開著（點了收起來）' : '備註：收起來了，這一檔有備註（點了打開）';
    button.setAttribute('aria-label', label);
    if (!phone) button.title = label;
  };
  button.addEventListener('click', () => {
    const id = current;
    if (id === undefined) return;
    if (phone && access.note(id)) { setNotesOpen(access, !notesOpen(access)); return; }
    editor ??= createNoteEditor(access, phone);
    // 手機收著時寫了新的：打開來看得到，不然像沒存到
    void editor.open(id, noteTitle(context, id)).then((saved) => { if (saved && phone && access.note(id) && !notesOpen(access)) setNotesOpen(access, true); });
  });
  const offOpen = phone ? onNotesOpen(render) : onPrefs((p) => { deskOn = p.note; render(); });
  // 改了備註；換群組（setCurrent 不叫 onChange）是在自選股頁換的：個股頁再顯示出來時重看一次
  const offChange = access.onChange(render);
  const shown = typeof ResizeObserver === 'function' ? new ResizeObserver(render) : undefined;
  shown?.observe(button);
  render();
  return {
    setInstrument(id) { current = id; render(); },
    dispose() { offOpen(); offChange(); shown?.disconnect(); editor?.dispose(); button.remove(); },
  };
};
