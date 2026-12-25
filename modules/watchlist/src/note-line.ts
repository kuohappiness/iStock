// 個股頁標題下面的備註那一行（docs/tasks/watchlist-editing.md 第 4 段第 3 點）：說明書的 provides.widgets 交給「個股的標題下面」這個位置，
// 手機個股頁、電腦的報價面板由主程式放進來；放它的面板只叫 setInstrument，規則都在這裡與 note.ts。
// - 電腦：有備註是淡色底的一行寫完整的一句；沒寫過：那一行留空（高度照留，K 線不跳），滑鼠移過去才出現「＋ 備註」（草稿 P10）。
//   自選股「⋯」裡的「K 線上的備註」關掉時整行不出現（desk-prefs.ts，每台裝置各記，預設顯示）。
// - 手機（草稿 P09）：價格框右邊一個灰色細框，和價格框一樣高，灰字靠左、最多兩行，太長截斷；沒寫過是虛線框「＋ 寫備註」；
//   標題列的備註圖示（note-toggle.ts）收起來時右邊留空。
// - 點了打開和自選股列上同一個編輯框（手機從底部彈出，看得到完整的內容）；清空再按完成就是刪掉。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import { nameAndCode, shownSymbol } from '@istock/sdk';
import type { InstrumentId, Widget, WidgetContext, WidgetFactory } from '@istock/sdk';
import { loadPrefs, onPrefs } from './desk-prefs.ts';
import type { PrefsStore } from './desk-prefs.ts';
import { createNoteEditor } from './note.ts';
import { notesOpen, onNotesOpen } from './note-toggle.ts';
import type { NoteEditor } from './note.ts';

const deviceStore = (): PrefsStore | undefined => { try { return localStorage; } catch { return undefined; } };

export const createNoteLine: WidgetFactory<HTMLElement> = (context: WidgetContext<HTMLElement>): Widget => {
  const access = context.watchlist;
  const phone = context.layout === 'phone';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = phone ? 'wl-note-line wl-note-line-phone' : 'wl-note-line';
  const text = document.createElement('span');
  text.className = 'wl-note-line-text';
  button.append(text);
  context.element.append(button);

  let current: InstrumentId | undefined;
  let editor: NoteEditor | undefined;
  /** 電腦：自選股「⋯」裡的「K 線上的備註」。 */
  let deskOn = phone ? true : loadPrefs(deviceStore()).note;

  const label = (id: InstrumentId) => {
    const code = shownSymbol(id, context.data.info(id));
    const name = context.data.quote(id)?.name;
    return nameAndCode(name, code);
  };
  const render = () => {
    const id = current;
    const note = id ? access.note(id) : undefined;
    button.hidden = !id || !deskOn;
    button.classList.toggle('empty', !note);
    if (phone) button.classList.toggle('off', !notesOpen(access));
    text.textContent = note ?? (phone ? '＋ 寫備註' : '＋ 備註');
    const aria = id ? (note ? `備註：${note}（點了修改）` : `寫 ${shownSymbol(id, context.data.info(id))} 的備註`) : '';
    button.setAttribute('aria-label', aria);
    button.title = note ?? '寫備註';
  };
  // 還沒換到哪一檔（報價面板還沒選股）時藏著，不留一個能用 Tab 停上去的空按鈕（第 5 輪查核）
  render();
  const offChange = access.onChange(render);
  const offOpen = phone ? onNotesOpen(render) : onPrefs((p) => { if (p.note !== deskOn) { deskOn = p.note; render(); } });
  // 換群組（setCurrent 不叫 onChange）是在自選股頁換的：個股頁再顯示出來時重看一次開關
  const shown = phone && typeof ResizeObserver === 'function' ? new ResizeObserver(render) : undefined;
  shown?.observe(context.element);

  button.addEventListener('click', () => {
    const id = current;
    if (!id) return;
    editor ??= createNoteEditor(access, phone);
    void editor.open(id, label(id));
  });

  return {
    setInstrument(id) {
      if (id === current) return;
      // 開著的編輯框記著它自己的那一檔，換了股票也是存到那一檔（編輯框開著時蓋住畫面，平常換不了股票）
      current = id;
      render();
    },
    dispose() {
      offChange();
      offOpen();
      shown?.disconnect();
      editor?.dispose();
      button.remove();
    },
  };
};
