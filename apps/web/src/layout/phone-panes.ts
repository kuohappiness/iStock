// 手機個股頁的上下兩層分頁（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，草稿 P09）：
// - 上層「走勢｜技術」、下層「提醒｜五檔｜分價」（設定頁打開逐筆時下層多一個「逐筆」）；兩層把標題與價格下面剩下的高度分掉（上層稍高），
//   整頁剛好一個螢幕高、不用上下捲。
// - 分頁標籤是文字，目前那個只換成重點色、不加底線；旁邊一個放大圖示：點了那一層變成全版面（另一層收起來、只剩它的分頁列），
//   圖示變成收合，再點回到上下兩層。
// - 每一層各自記住上次開的分頁（這台裝置的 localStorage）；放大不記，下次打開是上下兩層。
// - 兩層的高度可以拖（草稿 P10，使用者 2026-12-15）：按住下層的分頁列上下拖；兩層各留最小高度。放開時這台裝置記住比例，
//   放大再收回也回到記住的比例；在分頁列的空白處點兩下回到預設（上層稍高）。手指有上下移動才算拖，點分頁照舊是切換。
// 分頁裡的面板都掛著（沒選的藏起來，display: none）：換回來不用重新載入，K 線藏著時不畫（kline-chart 自己處理）。

import { DEFAULT_SPLIT, dragSplit, fitSplit } from './split.ts';

const PREFS = 'istock.phone.panes';

export interface PaneTab {
  /** 標籤的字，也是記住的名字。 */
  label: string;
  /** 分頁的內容（掛面板的那一塊）。 */
  body: HTMLElement;
}

export interface PhonePanes {
  readonly upper: HTMLElement;
  readonly lower: HTMLElement;
  /** 下層的分頁換了（例如逐筆打開、關掉）。 */
  setLower(tabs: readonly PaneTab[]): void;
  /**
   * 這一檔用不到的分頁先藏起來（D-011：指數沒有五檔、分價、逐筆）：標籤拿掉；正在看它的那一層暫時改看第一個還在的分頁，
   * 記住的分頁不改（換回股票時回到原本的）。
   */
  setHidden(label: string, hidden: boolean): void;
  dispose(): void;
}

type Which = 'upper' | 'lower';
interface Saved { upper?: string; lower?: string; split?: number | undefined }

const read = (): Saved => {
  try { const v: unknown = JSON.parse(localStorage.getItem(PREFS) ?? 'null'); return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Saved : {}; } catch { return {}; }
};
const save = (patch: Saved) => {
  try { localStorage.setItem(PREFS, JSON.stringify({ ...read(), ...patch })); } catch { /* 存不了也照常 */ }
};
const savedSplit = (): number => {
  const v = read().split;
  return typeof v === 'number' && v > 0 && v < 1 ? v : DEFAULT_SPLIT;
};

const EXPAND = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg>';
const COLLAPSE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4"/></svg>';

export function createPhonePanes(upperTabs: readonly PaneTab[], lowerTabs: readonly PaneTab[]): PhonePanes {
  let big: Which | undefined;
  /** 這次打開以後自己點過分頁的那幾層（點過就不再照存的換）。 */
  const touched = new Set<Which>();
  const panes = {} as Record<Which, { root: HTMLElement; bar: HTMLElement; body: HTMLElement; tabs: readonly PaneTab[]; current: string }>;
  const build = (which: Which, label: string) => {
    const root = document.createElement('div');
    root.className = `pp pp-${which}`;
    const bar = document.createElement('div');
    bar.className = 'pp-tabs';
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', label);
    const body = document.createElement('div');
    body.className = 'pp-body';
    root.append(bar, body);
    return { root, bar, body };
  };
  const expandButton = (which: Which) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pp-expand';
    b.addEventListener('click', () => { big = big === which ? undefined : which; render(); });
    return b;
  };
  const buttons: Record<Which, HTMLButtonElement> = { upper: expandButton('upper'), lower: expandButton('lower') };
  /** 這一檔用不到、藏起來的分頁（setHidden）。 */
  const hiddenTabs = new Set<string>();
  /** 這一層現在顯示哪一頁：記住的那一頁藏起來時，改看第一個還在的。 */
  const shown = (which: Which): string => {
    const p = panes[which];
    return hiddenTabs.has(p.current) ? p.tabs.find((t) => !hiddenTabs.has(t.label))?.label ?? '' : p.current;
  };

  const fill = (which: Which, tabs: readonly PaneTab[]) => {
    const p = panes[which];
    p.tabs = tabs;
    p.body.replaceChildren(...tabs.map((t) => t.body));
    p.bar.replaceChildren(...tabs.map((t) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pp-tab';
      b.setAttribute('role', 'tab');
      b.dataset.tab = t.label;
      b.textContent = t.label;
      b.addEventListener('click', () => {
        touched.add(which);
        p.current = t.label;
        save({ [which]: t.label });
        render();
      });
      return b;
    }));
    // 還沒自己點過這一層時照存的（逐筆分頁是之後才加進來的：加進來時才換得過去，審查 3）；存的不在了才退到第一個
    const saved = read()[which];
    const has = (label: string | undefined) => label !== undefined && tabs.some((t) => t.label === label);
    if (!touched.has(which) && has(saved)) p.current = saved!;
    else if (!has(p.current)) p.current = has(saved) ? saved! : tabs[0]?.label ?? '';
  };

  let split = savedSplit();
  const applySplit = () => {
    // 放大時那一層佔滿（CSS 的 .pp-big／.pp-folded），不套比例
    // 總高度變了也守住最小高度（存的比例不動）；還沒排版（藏著）時量到 0，照存的
    const shown = big ? split : fitSplit(split, panes.upper.root.offsetHeight + panes.lower.root.offsetHeight);
    panes.upper.root.style.flexGrow = big ? '' : String(shown);
    panes.lower.root.style.flexGrow = big ? '' : String(1 - shown);
  };
  // 兩層的總高度變了（換檔列開關、備註收合、轉向）就重排
  let lastTotal = 0;
  const resize = new ResizeObserver(() => {
    const total = panes.upper.root.offsetHeight + panes.lower.root.offsetHeight;
    if (total !== lastTotal) { lastTotal = total; applySplit(); }
  });
  const render = () => {
    applySplit();
    for (const which of ['upper', 'lower'] as const) {
      const p = panes[which];
      p.root.classList.toggle('pp-big', big === which);
      p.root.classList.toggle('pp-folded', big !== undefined && big !== which);
      const now = shown(which);
      for (const b of p.bar.querySelectorAll<HTMLElement>('.pp-tab')) {
        b.hidden = hiddenTabs.has(b.dataset.tab ?? '');
        const on = b.dataset.tab === now;
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
        if (on) b.after(buttons[which]);
      }
      p.tabs.forEach((t) => { t.body.hidden = t.label !== now || (big !== undefined && big !== which); });
      const button = buttons[which];
      button.innerHTML = big === which ? COLLAPSE : EXPAND;
      button.setAttribute('aria-label', big === which ? `${now}：收回上下兩層` : `${now}：放大成全版面`);
      button.setAttribute('aria-pressed', String(big === which));
    }
  };

  const upper = build('upper', '走勢與技術');
  const lower = build('lower', '提醒、五檔與分價');
  panes.upper = { ...upper, tabs: [], current: '' };
  panes.lower = { ...lower, tabs: [], current: '' };
  resize.observe(upper.root);
  resize.observe(lower.root);
  fill('upper', upperTabs);
  fill('lower', lowerTabs);
  render();

  // 拖下層的分頁列改兩層的高度
  const bar = lower.bar;
  let drag: { id: number; x: number; y: number; upper: number; total: number; moving: boolean } | undefined;
  let lastTap = 0;
  let swallowClick = false;
  const onDown = (e: PointerEvent) => {
    if (big || drag) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, upper: upper.root.offsetHeight, total: upper.root.offsetHeight + lower.root.offsetHeight, moving: false };
  };
  const onMove = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = e.clientY - drag.y, dx = e.clientX - drag.x;
    if (!drag.moving) {
      if (Math.abs(dy) < 6 || Math.abs(dy) <= Math.abs(dx)) return;
      drag.moving = true;
      bar.classList.add('dragging');
      try { bar.setPointerCapture(e.pointerId); } catch { /* 手指已經放開 */ }
    }
    split = dragSplit(drag.upper, dy, drag.total);
    applySplit();
  };
  const onUp = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.moving;
    drag = undefined;
    bar.classList.remove('dragging');
    if (moved) { swallowClick = true; setTimeout(() => { swallowClick = false; }, 0); save({ split }); return; }
    // 空白處點兩下：回到預設比例
    if (e.target !== bar) return;
    if (e.timeStamp - lastTap < 350) { lastTap = 0; split = DEFAULT_SPLIT; applySplit(); save({ split: undefined }); }
    else lastTap = e.timeStamp;
  };
  const onCancel = () => { drag = undefined; bar.classList.remove('dragging'); };
  const onClick = (e: MouseEvent) => { if (swallowClick) { e.preventDefault(); e.stopPropagation(); } };
  bar.addEventListener('pointerdown', onDown);
  bar.addEventListener('pointermove', onMove);
  bar.addEventListener('pointerup', onUp);
  bar.addEventListener('pointercancel', onCancel);
  bar.addEventListener('click', onClick, true);
  return {
    upper: upper.root,
    lower: lower.root,
    setLower(tabs) { fill('lower', tabs); render(); },
    setHidden(label, hidden) {
      if (hiddenTabs.has(label) === hidden) return;
      if (hidden) hiddenTabs.add(label); else hiddenTabs.delete(label);
      render();
    },
    dispose() { resize.disconnect(); upper.root.remove(); lower.root.remove(); },
  };
}
