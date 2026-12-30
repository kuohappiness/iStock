// 個股頁標題下面的備註那一行（docs/tasks/watchlist-editing.md 第 4 段第 3 點）：說明書的 provides.widgets 交給「個股的標題下面」這個位置，
// 手機個股頁、電腦的報價面板由主程式放進來；放它的面板只叫 setInstrument，規則都在這裡與 note.ts。
// - 沒寫過的不出現、不佔位置（使用者 2026-12-30）：寫備註按標題列的備註圖示（note-toggle.ts）。
// - 電腦：寫完整的一句，不加底色；自選股「⋯」裡的「K 線上的備註」關掉時不出現（desk-prefs.ts，每台裝置各記，預設顯示）。
// - 手機（草稿 P09）：價格框右邊一個灰色細框，和價格框一樣高，灰字靠左、最多兩行，太長截斷；備註圖示收起來時不出現。
// - 點了打開和自選股列上同一個編輯框（手機從底部彈出，看得到完整的內容）；清空再按完成就是刪掉。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { InstrumentId, Widget, WidgetContext, WidgetFactory } from '@istock/sdk';
import { loadPrefs, onPrefs } from './desk-prefs.ts';
import { createNoteEditor, noteTitle } from './note.ts';
import { deviceStore, notesOpen, onNotesOpen } from './note-toggle.ts';
import type { NoteEditor } from './note.ts';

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

  const render = () => {
    const id = current;
    const note = id ? access.note(id) : undefined;
    button.hidden = !note || !(phone ? notesOpen(access) : deskOn);
    text.textContent = note ?? '';
    button.setAttribute('aria-label', note ? `備註：${note}（點了修改）` : '');
    button.title = note ?? '';
  };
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
    void editor.open(id, noteTitle(context, id));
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
