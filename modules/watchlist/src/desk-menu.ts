// 電腦版自選股群組那一行右邊的「⋯」（docs/tasks/desktop-layout.md 第 3 段、草稿 P07）：自選股的設定選單。
// - 排列：直式（左欄的清單）／橫式（每檔一欄、左右捲動，放在 K 線下面）。
// - 顯示的欄位：走勢簡圖、漲跌、成交量（電腦版預設都不顯示；股名、成交、幅度一直都在）；K 線標題下面的備註（預設顯示，草稿 P10）。
// - 編輯群組與股票：進入編輯（群組清單、新增個股那一排、每列的把手與 ×）。
// 選單本身不存設定，選了交給 onPick（index.ts 存進 desk-prefs.ts）。
import type { DeskPrefs } from './desk-prefs.ts';

export type DeskPick = { kind: 'arrange'; value: DeskPrefs['arrange'] } | { kind: 'column'; value: 'spark' | 'diff' | 'volume' | 'note' } | { kind: 'edit' };

export interface DeskMenu {
  /** 「⋯」按鈕（放在群組那一行的最右邊）。 */
  readonly button: HTMLButtonElement;
  /** 照現在的設定更新勾選（選單開著也會跟著變）。 */
  render(prefs: DeskPrefs): void;
  /** 這一面板能不能換排列（版面沒給位置接口的不能）。 */
  canArrange(on: boolean): void;
  dispose(): void;
}

const COLUMN_NAMES = { spark: '走勢簡圖', diff: '漲跌', volume: '成交量', note: 'K 線上的備註' } as const;

export function createDeskMenu(onPick: (pick: DeskPick) => void): DeskMenu {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'wl-more';
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', '自選股設定');
  button.title = '自選股設定：排列、要顯示的欄位與備註';
  button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="13" cy="8" r="1.3"/></svg>';
  const menu = document.createElement('div');
  menu.className = 'wl-prefs'; // 不用 .wl-menu：那是列的右鍵選單（測試與程式靠它找）
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '自選股設定');
  menu.hidden = true;
  const label = (text: string) => {
    const p = document.createElement('div');
    p.className = 'wl-prefs-label';
    p.textContent = text;
    p.setAttribute('role', 'presentation');
    menu.append(p);
    return p;
  };
  const item = (text: string, role: 'menuitem' | 'menuitemradio' | 'menuitemcheckbox', pick: DeskPick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', role);
    b.textContent = text;
    b.addEventListener('click', () => { close(); onPick(pick); });
    menu.append(b);
    return b;
  };
  const arrangeLabel = label('排列');
  const vertical = item('直式', 'menuitemradio', { kind: 'arrange', value: 'v' });
  const horizontal = item('橫式', 'menuitemradio', { kind: 'arrange', value: 'h' });
  vertical.dataset.arrange = 'v';
  horizontal.dataset.arrange = 'h';
  label('顯示');
  const columns = (['spark', 'diff', 'volume', 'note'] as const).map((k) => {
    const b = item(COLUMN_NAMES[k], 'menuitemcheckbox', { kind: 'column', value: k });
    b.dataset.column = k;
    return [k, b] as const;
  });
  const sep = document.createElement('hr');
  sep.className = 'wl-prefs-sep';
  menu.append(sep);
  const edit = item('編輯群組與股票', 'menuitem', { kind: 'edit' });
  edit.className = 'wl-prefs-edit';
  document.body.append(menu);

  const close = () => {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  };
  const open = () => {
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    // 放在按鈕下面、靠右對齊，超出畫面就往回收
    const r = button.getBoundingClientRect();
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    menu.style.left = `${Math.max(4, Math.min(r.right - w, innerWidth - w - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(r.bottom + 2, innerHeight - h - 4))}px`;
    (menu.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.querySelector<HTMLElement>('button'))?.focus();
  };
  button.addEventListener('click', () => { if (menu.hidden) open(); else close(); });
  const onOutside = (e: PointerEvent) => {
    if (!menu.hidden && !menu.contains(e.target as Node) && !button.contains(e.target as Node)) close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || menu.hidden) return;
    const inside = menu.contains(document.activeElement);
    close();
    if (inside) button.focus();
  };
  window.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('keydown', onKey, true);

  return {
    button,
    render(prefs) {
      vertical.setAttribute('aria-checked', String(prefs.arrange === 'v'));
      horizontal.setAttribute('aria-checked', String(prefs.arrange === 'h'));
      for (const [k, b] of columns) b.setAttribute('aria-checked', String(prefs[k]));
    },
    canArrange(on) {
      arrangeLabel.hidden = !on;
      vertical.hidden = !on;
      horizontal.hidden = !on;
    },
    dispose() {
      window.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onKey, true);
      menu.remove();
    },
  };
}
