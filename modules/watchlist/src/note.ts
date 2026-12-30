// 備註（docs/tasks/watchlist-editing.md 第 4 段）：跟著股票走，一檔最多 100 個字，存在伺服器、兩台同步（WatchlistAccess.note／setNote）。
// - 小記號：手機自選股那一列股名旁邊、電腦那一列名稱旁邊（滑鼠停著看得到全文）；完整的一句在個股頁的標題下面。
// - 編輯框：手機從底部浮出、電腦在畫面中間；旁邊寫字數（19 / 100），超過時「完成」按不下去、寫出原因；清空再按完成就是刪掉備註。
//   打中文時選字按的 Enter 不算完成（isComposing）；不是選字的 Enter 是完成（備註是一句話，不換行）。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import { nameAndCode, NOTE_LIMITS, normalizeNote, noteLength, shownSymbol } from '@istock/sdk';
import type { InstrumentId, WatchlistAccess, WidgetContext } from '@istock/sdk';

/** 字數那一格：整理過（換行換成空白、頭尾空白拿掉）之後的字數。 */
export function noteCount(text: string): { count: number; over: number; text: string } {
  const count = noteLength(normalizeNote(text));
  return { count, over: Math.max(0, count - NOTE_LIMITS.length), text: `${count} / ${NOTE_LIMITS.length}` };
}

/** 編輯框的標題：股名與代號。 */
export const noteTitle = ({ data }: Pick<WidgetContext, 'data'>, id: InstrumentId): string => nameAndCode(data.quote(id)?.name, shownSymbol(id, data.info(id)));

/** 沒存成的原因（伺服器的代碼或主程式給的字）寫成給人看的一句。 */
export function noteReason(reason: string | undefined): string {
  switch (reason) {
    case 'noteTooLong': return `備註最多 ${NOTE_LIMITS.length} 個字`;
    case 'badNote': return '備註裡有不能用的字';
    case 'tooManyNotes': return `有備註的股票最多 ${NOTE_LIMITS.notes.toLocaleString('en-US')} 檔，先刪掉幾則`;
    case 'badInstrument': return '這個代號不能寫備註';
    default: return reason ?? '沒有存成';
  }
}

/** 超過字數時「完成」底下的那一句。 */
export const overText = (over: number): string => `最多 ${NOTE_LIMITS.length} 個字，多了 ${over} 個字`;

/** 一個小記號（一張便條紙的樣子）；沒有備註時藏起來。 */
export function noteMark(): HTMLElement {
  const mark = document.createElement('span');
  mark.className = 'wl-note-mark';
  mark.hidden = true;
  mark.setAttribute('role', 'img');
  mark.innerHTML = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 1.5h8v6l-3 3H2z"/><path d="M7 10.5v-3h3" class="wl-note-fold"/></svg>';
  return mark;
}

/** 照備註更新小記號：有才顯示，aria-label 與滑鼠停著的提示是全文。 */
export function setNoteMark(mark: HTMLElement, note: string | undefined): void {
  const has = note !== undefined && note !== '';
  if (mark.hidden === has) mark.hidden = !has;
  const label = has ? `備註：${note}` : '';
  if (mark.title !== label) { mark.title = label; mark.setAttribute('aria-label', label || '沒有備註'); }
}

export interface NoteEditor {
  /** 打開這一檔的編輯框（label 是標題上的股名與代號）；關掉時 resolve（有沒有存成）。 */
  open(instrument: InstrumentId, label: string): Promise<boolean>;
  dispose(): void;
}

const button = (text: string, cls: string) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = text;
  return b;
};

/** 編輯框：手機從底部浮出，電腦在畫面中間。 */
export function createNoteEditor(access: WatchlistAccess, phone: boolean): NoteEditor {
  const dialog = document.createElement('dialog');
  dialog.className = phone ? 'wl-note-editor wl-picker-phone' : 'wl-note-editor wl-picker-desktop';
  dialog.setAttribute('aria-label', '備註');
  const title = document.createElement('p');
  title.className = 'wl-picker-title';
  const form = document.createElement('form');
  form.className = 'wl-note-form';
  const input = document.createElement('textarea');
  input.className = 'wl-note-input';
  input.rows = 4;
  input.placeholder = '寫一句備註，例如：回到月線再看';
  input.setAttribute('aria-label', '備註');
  const count = document.createElement('span');
  count.className = 'wl-note-count num';
  count.setAttribute('aria-live', 'polite');
  const status = document.createElement('p');
  status.className = 'wl-note-status';
  status.setAttribute('role', 'status');
  const cancel = button('取消', 'wl-note-cancel');
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'wl-note-save';
  save.textContent = '完成';
  const row = document.createElement('div');
  row.className = 'wl-note-row';
  row.append(count, cancel, save);
  form.append(input, row, status);
  dialog.append(title, form);
  document.body.append(dialog);

  let current: { instrument: InstrumentId; opened: string; done: (saved: boolean) => void } | undefined;
  /** 第幾次打開：存檔的回覆晚到時，只結束送出時的那一次。 */
  let session = 0;
  let busy = false;
  const finish = (saved: boolean) => {
    const c = current;
    current = undefined;
    session++;
    busy = false;
    input.readOnly = false;
    if (dialog.open) dialog.close();
    c?.done(saved);
  };
  const refresh = () => {
    const c = noteCount(input.value);
    count.textContent = c.text;
    count.classList.toggle('over', c.over > 0);
    save.disabled = busy || c.over > 0;
    if (c.over > 0) status.textContent = overText(c.over);
    // 刪除的提示和按完成送不送看同一件事：打開時有沒有備註（打開後才推到的不算；獨立查核第 3 輪 2）
    else if (!busy) status.textContent = !normalizeNote(input.value) && current && normalizeNote(current.opened) ? '按完成會刪掉這則備註' : '';
  };
  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (e) => {
    // 選字中的 Enter 是選字，不是完成；Shift＋Enter 也不換行（備註是一句話）
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    form.requestSubmit();
  });
  dialog.addEventListener('click', (e) => { if (e.target === dialog && !busy) finish(false); });
  // 關掉（Esc）時；重新打開以前的那一次關掉晚到時，編輯框已經又開著，不算
  dialog.addEventListener('close', () => { if (current && !dialog.open) finish(false); });
  cancel.addEventListener('click', () => finish(false));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const c = current;
    if (!c || busy || noteCount(input.value).over > 0) return;
    // 打開時就是空的、也沒打字：什麼都不送（手上沒有備註時，另一台剛寫的可能還沒推到，送空的會把它刪掉；獨立查核第 2 輪 1）
    if (!normalizeNote(input.value) && !normalizeNote(c.opened)) { finish(false); return; }
    busy = true;
    save.disabled = true;
    // 存的期間不能再打字：送出去的是按下完成那一刻的字，之後打的會不見（獨立查核第 1 輪 6）
    input.readOnly = true;
    status.textContent = '儲存中…';
    const mine = session;
    void access.setNote(c.instrument, input.value).then((r) => {
      if (mine !== session) return;
      busy = false;
      input.readOnly = false;
      if (r.ok) { finish(true); return; }
      refresh();
      status.textContent = noteReason(r.reason);
    });
  });
  return {
    open(instrument, label) {
      finish(false);
      title.textContent = `${label} 的備註`;
      input.value = access.note(instrument) ?? '';
      current = { instrument, opened: input.value, done: () => undefined };
      const promise = new Promise<boolean>((resolve) => { current!.done = resolve; });
      refresh();
      dialog.showModal();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return promise;
    },
    dispose() {
      finish(false);
      dialog.remove();
    },
  };
}
