// 電腦與 iPad 的版面：dockview-core 的多面板（docs/tasks/desktop-layout.md 第 1 段）。這一塊在用到時才載入（手機不下載）。
// 版面只管排列、鎖定與吸附，不認得任何一個模組的內容（〈3.1 模組原子化〉）。
// - 預設版面：左欄上半自選股、下半一組分頁（今日走勢、五檔、逐筆、這一檔的到價提醒）；右邊 K 線佔滿剩下的寬度。都在連動群組 A：點一檔全部跟著換。
// - 平常鎖定：不能拖、不能關；只有一塊的區域不顯示分頁標題列（疊了好幾塊的那一組留著標籤，那是換頁用的）。分隔線鎖定時也能拖（改左欄寬度）。
// - 編輯版面（setEditing(true)）：每塊都出現分頁列，可以拖拉、疊成分頁、加面板、關面板、回到預設版面；拖的時候亮出落點（磁吸）。
// - 版面存在裝置上（desktop-store.ts）；骨架版的舊存檔換成新的預設版面一次。
import { createDockview, themeDark } from 'dockview-core';
import type { DockviewApi, IContentRenderer } from 'dockview-core';
import 'virtual:dockview.css';
import { panelTypes } from '../modules.ts';
import { defaultSideWidth, LAYOUT_STORE, readLayout, writeLayout } from './desktop-store.ts';
import { mountPanel } from './host.ts';
import type { HostDeps, MountedPanel } from './host.ts';

interface Params { link: string | null }

/** 面板的標題（分頁標籤）：說明書的名稱；連動群組 A 是預設，不寫，其他群組才加「· B」。 */
const titleOf = (type: string, link: string | null) => `${panelTypes.find((p) => p.id === type)?.title ?? type}${link && link !== 'A' ? ` · ${link}` : ''}`;

export interface DesktopLayout {
  api: DockviewApi;
  addPanel(type: string, link: string | null): void;
  /** 打開到價提醒的面板：版面裡有就切到它，沒有就加一個（第一批 4d 第 3 點）。 */
  showAlerts(): void;
  /** 編輯版面（true）或鎖定（false）。打開 App 時是鎖定的。 */
  setEditing(on: boolean): void;
  reset(): void;
  dispose(): void;
}

export function createDesktop(element: HTMLElement, deps: HostDeps): DesktopLayout {
  // 外框的高度有小數（例如 Windows 的字型讓上方列高 42.5 像素）時，dockview 把版面四捨五入、比外框多半個像素，
  // 整頁撐出捲軸；Windows 的捲軸佔寬度，版面縮一圈、捲軸消失又放大，一直來回跳。超出的半個像素切掉。
  element.style.overflow = 'hidden';
  let editing = false;
  const api = createDockview(element, {
    theme: themeDark,
    disableFloatingGroups: true,
    // 拖拉用 pointer 事件（滑鼠、觸控、筆一樣）；鎖定時整個關掉（applyLock）
    dndStrategy: 'pointer',
    disableDnd: true,
    createComponent: (options): IContentRenderer => {
      const el = document.createElement('div');
      el.className = 'dock-panel';
      let mounted: MountedPanel | undefined;
      return {
        element: el,
        init: (parameters) => {
          const params = parameters.params as Partial<Params>;
          mounted = mountPanel(el, options.name, params.link ?? null, options.id, deps);
        },
        dispose: () => mounted?.dispose(),
      };
    },
  });

  /** 鎖定：關掉拖拉、藏起只有一塊的分頁標題列、藏起關閉鈕（CSS 看 dock-locked）；編輯版面時全部打開。 */
  const applyLock = () => {
    api.updateOptions({ disableDnd: !editing });
    for (const group of api.groups) {
      const hide = !editing && group.panels.length <= 1;
      if (group.header.hidden !== hide) group.header.hidden = hide;
    }
    element.classList.toggle('dock-locked', !editing);
    element.classList.toggle('dock-editing', editing);
  };
  // 鎖定時鍵盤也關不掉：dockview 的分頁標籤上按 Delete、Backspace 會關掉那一塊（不看拖拉的選項），在它之前擋下
  const blockKeys = (e: KeyboardEvent) => {
    if (!editing && (e.key === 'Delete' || e.key === 'Backspace') && (e.target as Element | null)?.closest?.('.dv-tab')) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  element.addEventListener('keydown', blockKeys, true);

  let counter = 0;
  const id = (type: string) => `${type}-${Date.now().toString(36)}-${counter++}`;
  const add = (type: string, link: string | null, position?: Parameters<DockviewApi['addPanel']>[0]['position'], title = titleOf(type, link)) =>
    api.addPanel({ id: id(type), component: type, title, params: { link }, ...(position ? { position } : {}) });

  const defaults = () => {
    api.clear();
    // 在別的頁面重新整理時看盤區藏著、大小是 0，下面設的寬度會被吃掉：先照視窗大小排一次，顯示時再照實際大小縮放
    if (!element.clientWidth) api.layout(window.innerWidth, window.innerHeight);
    const watchlist = add('watchlist', 'A');
    add('kline', 'A', { referencePanel: watchlist, direction: 'right' });
    const intraday = add('intraday', 'A', { referencePanel: watchlist, direction: 'below' });
    add('book', 'A', { referencePanel: intraday, direction: 'within' });
    add('trades', 'A', { referencePanel: intraday, direction: 'within' });
    // 分頁標籤寫「到價提醒」：說明書的名稱「這一檔的到價提醒」放在左欄的分頁列太長（草稿 P07 的標籤）
    add('stock-alerts', 'A', { referencePanel: intraday, direction: 'within' }, '到價提醒');
    intraday.api.setActive();
    watchlist.api.setSize({ width: defaultSideWidth(element.clientWidth || window.innerWidth) });
  };

  let writable = true;
  const save = () => {
    if (!writable) return;
    try { localStorage.setItem(LAYOUT_STORE, writeLayout(api.toJSON())); } catch { /* 存不了也照常 */ }
  };

  let stored: ReturnType<typeof readLayout> = { kind: 'none' };
  try { stored = readLayout(localStorage.getItem(LAYOUT_STORE)); } catch { /* 沒有 localStorage：用預設 */ }
  let restored = false;
  if (stored.kind === 'current') {
    try {
      api.fromJSON(stored.dock as Parameters<DockviewApi['fromJSON']>[0]);
      restored = api.panels.length > 0;
    } catch {
      restored = false;
    }
  }
  // 比這一版新的格式：這次用預設，不覆蓋（退回舊版又回到新版時還在）
  if (stored.kind === 'newer') writable = false;
  if (!restored) { defaults(); save(); }
  applyLock();

  const saver = api.onDidLayoutChange(save);
  const resize = new ResizeObserver(() => api.layout(element.clientWidth, element.clientHeight));
  resize.observe(element);

  return {
    api,
    // 編輯版面加的面板放在最右邊一欄（不蓋住正在用的那一塊），之後自己拖到要的位置
    addPanel: (type, link) => { add(type, link, { direction: 'right' }); },
    showAlerts: () => {
      const existing = api.panels.find((p) => p.api.component === 'alerts');
      if (existing) { existing.api.setActive(); return; }
      // 和這一檔的提醒疊在同一組分頁裡（標籤寫「全部提醒」，和「到價提醒」分得出來）；沒有那一組就加在最右邊一欄。
      // 鎖定時也會加（點上方的「提醒 N」）：加完照鎖定的規則藏或露分頁列
      const near = api.panels.find((p) => p.api.component === 'stock-alerts');
      add('alerts', 'A', near ? { referencePanel: near, direction: 'within' } : { direction: 'right' }, '全部提醒').api.setActive();
      applyLock();
    },
    setEditing: (on) => { editing = on; applyLock(); },
    // 預設版面的按鈕只在編輯版面：新建的每塊都露出分頁列，鎖回去時才照鎖定的規則藏
    reset: () => { defaults(); save(); },
    dispose: () => { saver.dispose(); resize.disconnect(); element.removeEventListener('keydown', blockKeys, true); api.dispose(); },
  };
}
