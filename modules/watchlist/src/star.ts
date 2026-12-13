// ☆ 加入自選股的小元件（docs/tasks/watchlist-editing.md 第 3 段）：說明書的 provides.widgets 交給「個股的標題列」這個位置，
// 手機個股頁的鈴鐺旁邊、電腦的報價面板都由主程式放進來；放它的面板只叫 setInstrument，規則在 star-core.ts。
// - ☆ 空心時點一下：加進目前看的群組、☆ 變實心，畫面下方浮出「已加入〈群組〉・改群組」4 秒；按「改群組」選另一組（移過去）。
// - ☆ 實心時點一下：打開群組清單（勾的是已經在裡面的組），勾選、取消一組馬上送；最下面可以新增群組。不會一點就被移除。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { InstrumentId, Widget, WidgetContext, WidgetFactory } from '@istock/sdk';
import { itemReason } from './edit-core.ts';
import { createGroupPicker } from './edit-ui.ts';
import { reasonText } from './groups.ts';
import type { GroupPicker } from './edit-ui.ts';
import { ADDED_TOAST_MS, addToNewGroup, changeGroup, clickStar, groupsWith, setInGroup } from './star-core.ts';

const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.2l2.6 5.5 6 .8-4.4 4.2 1.1 6-5.3-2.9-5.3 2.9 1.1-6-4.4-4.2 6-.8z"/></svg>';

export const createStar: WidgetFactory<HTMLElement> = (context: WidgetContext<HTMLElement>): Widget => {
  const access = context.watchlist;
  const phone = context.layout === 'phone';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = phone ? 'wl-star wl-star-phone' : 'wl-star';
  button.innerHTML = STAR;
  context.element.append(button);

  // 「已加入〈群組〉・改群組」：浮在畫面下方（手機在換檔列與底部快捷列上面）
  const toast = document.createElement('div');
  toast.className = phone ? 'wl-star-toast wl-star-toast-phone' : 'wl-star-toast';
  toast.setAttribute('role', 'status');
  toast.hidden = true;
  const toastText = document.createElement('span');
  toastText.className = 'wl-star-toast-text';
  const change = document.createElement('button');
  change.type = 'button';
  change.className = 'wl-star-change';
  change.textContent = '改群組';
  toast.append(toastText, change);
  document.body.append(toast);

  let current: InstrumentId | undefined;
  let disposed = false;
  /** 換股票、☆ 看不見了就加 1：在那之前送出、之後才回來的結果不再浮出提示（獨立查核第 2 輪）。 */
  let epoch = 0;
  let busy = false;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  /** 剛加進去的那一組（「改群組」從這一組移走）。 */
  let added: { id: InstrumentId; groupId: string } | undefined;
  let picker: GroupPicker | undefined;
  let sheet: Sheet | undefined;

  const hideToast = () => {
    clearTimeout(toastTimer);
    toast.hidden = true;
    added = undefined;
  };
  const showToast = (text: string, canChange: boolean) => {
    if (disposed) return;
    clearTimeout(toastTimer);
    toastText.textContent = text;
    change.hidden = !canChange;
    change.disabled = false;
    toast.hidden = false;
    toastTimer = setTimeout(hideToast, ADDED_TOAST_MS);
  };

  const render = () => {
    const id = current;
    const inGroups = id ? groupsWith(access, id) : [];
    const filled = inGroups.length > 0;
    button.classList.toggle('on', filled);
    button.setAttribute('aria-pressed', String(filled));
    const names = access.groups().filter((g) => inGroups.includes(g.id)).map((g) => g.name);
    const label = filled ? `已在自選股：${names.join('、')}（點了改群組）` : '加入自選股';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.disabled = !id || busy;
    sheet?.render();
  };
  const offChange = access.onChange(render);

  const openSheet = () => {
    if (!current) return;
    hideToast();
    sheet ??= createSheet(context, phone);
    sheet.open(current);
  };

  button.addEventListener('click', () => {
    const id = current;
    if (!id || busy) return;
    busy = true;
    const mine = epoch;
    render();
    void clickStar(access, id).then((r) => {
      busy = false;
      if (disposed) return;
      render();
      if (id !== current || mine !== epoch) return;
      if (r.kind === 'open') openSheet();
      else if (r.kind === 'added') { showToast(`已加入「${r.name}」`, true); added = { id, groupId: r.groupId }; }
      else showToast(`沒有加入：${itemReason(r.reason)}`, false);
    });
  });

  change.addEventListener('click', () => {
    const from = added;
    if (!from) return;
    clearTimeout(toastTimer);
    toast.hidden = true;
    picker ??= createGroupPicker(access, phone);
    void picker.pick('move', from.groupId, 1, '改放到哪一組').then(async (to) => {
      // 選的時候已經換了股票（電腦用 Ctrl＋K 換）、離開了個股頁：不動（換股票時也會關掉這個清單；獨立查核第 1 輪）
      if (!to || disposed || from.id !== current) return;
      const mine = epoch;
      const r = await changeGroup(access, from.id, from.groupId, to);
      if (from.id !== current || mine !== epoch) return;
      const name = access.groups().find((g) => g.id === to)?.name ?? '';
      const fromName = access.groups().find((g) => g.id === from.groupId)?.name ?? '';
      if (r.ok && r.kept) showToast(`「${name}」已經有這一檔，「${fromName}」也留著`, false);
      else if (r.ok) { showToast(`已改到「${name}」`, true); added = { id: from.id, groupId: to }; } else showToast(`沒有改成：${itemReason(r.reason)}`, false);
    });
  });

  /** 換股票、☆ 看不見了（手機回到自選股頁、面板被藏起來）：提示收起來，開著的清單關掉。 */
  const leave = () => {
    epoch++;
    hideToast();
    sheet?.close();
    picker?.dispose();
    picker = undefined;
  };
  // ☆ 大小變 0 就是看不見了（藏起來的頁面是 display: none）
  const sizeWatch = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver((entries) => {
    if (entries.some((e) => e.contentRect.width === 0 && e.contentRect.height === 0)) leave();
  });
  sizeWatch?.observe(button);

  render();
  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      leave();
      render();
    },
    dispose() {
      disposed = true;
      sizeWatch?.disconnect();
      offChange();
      hideToast();
      toast.remove();
      picker?.dispose();
      sheet?.dispose();
      button.remove();
    },
  };
};

interface Sheet {
  open(id: InstrumentId): void;
  render(): void;
  close(): void;
  dispose(): void;
}

/** 群組清單（☆ 實心時）：每一組一列，勾的是已經在裡面的；點一列馬上加入或取消。最下面新增群組。 */
function createSheet(context: WidgetContext<HTMLElement>, phone: boolean): Sheet {
  const access = context.watchlist;
  const dialog = document.createElement('dialog');
  dialog.className = `wl-picker wl-star-sheet ${phone ? 'wl-picker-phone' : 'wl-picker-desktop'}`;
  const title = document.createElement('p');
  title.className = 'wl-picker-title';
  const list = document.createElement('div');
  list.className = 'wl-sheet-list';
  list.setAttribute('role', 'group');
  const form = document.createElement('form');
  form.className = 'wl-picker-new';
  const input = document.createElement('input');
  input.placeholder = '＋ 新群組的名稱';
  input.setAttribute('aria-label', '新群組的名稱');
  input.maxLength = 50;
  input.autocomplete = 'off';
  const create = document.createElement('button');
  create.type = 'submit';
  create.textContent = '新增並放進去';
  form.append(input, create);
  const note = document.createElement('p');
  note.className = 'wl-note wl-star-note';
  note.setAttribute('role', 'status');
  const done = document.createElement('button');
  done.type = 'button';
  done.className = 'wl-picker-cancel';
  done.textContent = '完成';
  dialog.append(title, list, form, note, done);
  document.body.append(dialog);

  let id: InstrumentId | undefined;
  /** 這一次打開的清單正在送的那幾組（那一列先不能按）、正在新增群組：每次打開換新的，上一次晚到的回覆不會把這一次的鎖住或解開（獨立查核第 1 輪）。 */
  let busy = { sending: new Set<string>(), creating: false };
  // 第幾次打開：關掉又打開（或換股票）之後，上一次晚到的回覆不寫到這一次的畫面上
  let session = 0;

  const close = () => { if (dialog.open) dialog.close(); };
  dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); });
  dialog.addEventListener('close', () => { session++; id = undefined; });
  done.addEventListener('click', close);

  const render = () => {
    if (!id) return;
    const here = id;
    const quote = context.data.quote(here);
    const code = here.split(':')[1] ?? here;
    title.textContent = `${quote?.name ? `${quote.name} ${code}` : code} 放在哪幾組`;
    const groups = access.groups();
    // 自動群組（第 5 段）做好之後不列在這裡
    list.replaceChildren(...groups.map((g) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'checkbox');
      const on = g.items.includes(here);
      b.setAttribute('aria-checked', String(on));
      b.dataset.group = g.id;
      b.disabled = busy.sending.has(g.id);
      const mark = document.createElement('span');
      mark.className = 'wl-star-check';
      mark.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'wl-sheet-name';
      name.textContent = g.name;
      const n = document.createElement('span');
      n.className = 'wl-sheet-count num';
      n.textContent = String(g.items.length);
      b.append(mark, name, n);
      b.addEventListener('click', () => {
        const mine = session;
        const lock = busy;
        lock.sending.add(g.id);
        note.textContent = '';
        render();
        void setInGroup(access, here, g.id, !on).then((r) => {
          lock.sending.delete(g.id);
          if (mine !== session) return;
          if (!r.ok) note.textContent = `「${g.name}」沒有改成：${itemReason(r.reason)}`;
          render();
        });
      });
      return b;
    }));
    create.disabled = busy.creating;
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const here = id;
    if (!here) return;
    const name = input.value.trim();
    if (!name) { note.textContent = '名稱不能是空的'; return; }
    const mine = session;
    const lock = busy;
    lock.creating = true;
    render();
    void addToNewGroup(access, here, name).then((r) => {
      lock.creating = false;
      if (mine !== session) return;
      if (r.ok) { input.value = ''; note.textContent = `已新增「${name}」並放進去`; } else note.textContent = reasonText(r.reason);
      render();
    });
  });

  return {
    open(instrument) {
      session++;
      id = instrument;
      busy = { sending: new Set(), creating: false };
      note.textContent = '';
      input.value = '';
      render();
      if (!dialog.open) dialog.showModal();
      (list.querySelector('button') as HTMLElement | null ?? input).focus();
    },
    render,
    close,
    dispose() { close(); dialog.remove(); },
  };
}
