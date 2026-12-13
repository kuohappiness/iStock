// 個股頁標題下面的備註那一行（docs/tasks/watchlist-editing.md 第 4 段第 3 點）：說明書的 provides.widgets 交給「個股的標題下面」這個位置，
// 手機個股頁、電腦的報價面板由主程式放進來；放它的面板只叫 setInstrument，規則都在這裡與 note.ts。
// - 有備註：淡色底的一行寫完整的一句；沒寫過：淡淡的「＋ 備註」。
// - 點了打開和自選股列上同一個編輯框（手機從底部彈出）；清空再按完成就是刪掉。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { InstrumentId, Widget, WidgetContext, WidgetFactory } from '@istock/sdk';
import { createNoteEditor } from './note.ts';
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

  const label = (id: InstrumentId) => {
    const code = id.split(':')[1] ?? id;
    const name = context.data.quote(id)?.name;
    return name ? `${name} ${code}` : code;
  };
  const render = () => {
    const id = current;
    const note = id ? access.note(id) : undefined;
    button.hidden = !id;
    button.classList.toggle('empty', !note);
    text.textContent = note ?? '＋ 備註';
    const aria = id ? (note ? `備註：${note}（點了修改）` : `寫 ${id.split(':')[1] ?? id} 的備註`) : '';
    button.setAttribute('aria-label', aria);
    button.title = note ?? '寫備註';
  };
  // 還沒換到哪一檔（報價面板還沒選股）時藏著，不留一個能用 Tab 停上去的空按鈕（第 5 輪查核）
  render();
  const offChange = access.onChange(render);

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
      editor?.dispose();
      button.remove();
    },
  };
};
