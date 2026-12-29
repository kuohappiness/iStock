// 電腦與 iPad 的版面：dockview-core 的多面板（docs/tasks/desktop-layout.md 第 1、2 段）。這一塊在用到時才載入（手機不下載）。
// 版面只管排列、鎖定與吸附，不認得任何一個模組的內容（〈3.1 模組原子化〉）。
// - 預設版面：左欄上半自選股、下半一組分頁（今日走勢、五檔、分價、這一檔的到價提醒；設定頁開了逐筆才多一個逐筆，草稿 P10）；
//   右邊 K 線佔滿剩下的寬度。都在連動群組 A：點一檔全部跟著換。
// - 平常鎖定：不能拖、不能關；只有一塊的區域不顯示分頁標題列（疊了好幾塊的那一組留著標籤，那是換頁用的）。分隔線鎖定時也能拖（改左欄寬度）。
// - 編輯版面（setEditing(true)）：每塊都出現分頁列，可以拖拉、疊成分頁、加面板、關面板、回到預設版面；拖的時候亮出落點（磁吸）。
// - 視窗變大變小：每一列、每一欄只有最後一塊（預設是右邊的 K 線、左欄下半那組分頁）跟著伸縮，其他的保持使用者設的像素（第 2 段）。
// - 分頁標籤：寫說明書的短名字（tab），旁邊可以有面板自己給的短字（PanelContext.tab，例如還沒看過的提醒數）。
// - 標籤列右邊的「⋯」（第 4 段）：選中的那一頁有顯示選項（PanelTab.setMenu）才出現，點了列出那一頁的勾選項目（menu.ts）。
// - 版面存在裝置上（desktop-store.ts）；骨架版的舊存檔換成新的預設版面一次；存檔裡這一版沒有的面板種類拿掉。
// - 今日走勢吸附到 K 線（第 6 段，snap.ts）：接上的不是 dockview 的一塊，記在 K 線面板的參數（snap）裡。
// - 兩套排法（第 3 段第 3 點，PanelContext.place）：自選股直式（tall，上面那一種）與橫式（wide：K 線佔滿上面整個寬度，
//   下面一列左邊自選股、右邊那組分頁）。面板要換形狀時，現在這一套記起來、換到另一套上一次的樣子（沒有就用那一套的預設）；
//   在編輯版面改過的各自記住，換來換去不會蓋掉。換的時候 dockview 整份重讀，面板都重新建立。
// - iPad（第 7 段，form.ts 判斷）：橫放和電腦同一種排法、左欄窄一點；直放 K 線在上、下面一列左邊自選股、右邊那組分頁。
//   直放另外記一份（desktop-store.ts 的 portrait），轉向時換過去。左欄（直放是下方那一塊，side.ts）用把手調大小（divider.ts）、
//   可以整個收起來：dockview 照樣排那一塊，只是整個版面放大那麼多、把它推到畫面外，存的大小不變。收著時 K 線自己換檔（PanelContext.switcher）。
import { createDockview, themeDark } from 'dockview-core';
import type { DockviewApi, IContentRenderer } from 'dockview-core';
import type { PanelMenuItem, PanelPlace, PanelShape, PanelSwitcher, PanelTab } from '@istock/sdk';
import 'virtual:dockview.css';
import { panelTypes } from '../modules.ts';
import { defaultSideWidth, LAYOUT_STORE, readLayout, withActiveViews, writeLayout } from './desktop-store.ts';
import type { OtherLayouts, SavedLayout } from './desktop-store.ts';
import { createDivider } from './divider.ts';
import type { Form } from './form.ts';
import type { FormWatch } from './form-watch.ts';
import { clampSide, directLeaf, findSide, kids, outer, touchBottomHeight, touchSideWidth, touchTabsWidth } from './side.ts';
import type { Side } from './side.ts';
import { createTabMenu } from './menu.ts';
import { createSnap, SNAP } from './snap.ts';
import type { Snap } from './snap.ts';
import { placeOf, restoreInner, sizesBack, sizesGone } from './home.ts';
import type { SetSize, SnapHome } from './home.ts';
import { onTradesPref, setShowTrades, showTrades } from '../trades-pref.ts';

/** 💡 橫式那一套下面那一列的高度（像素）：自選股每檔一欄放得下股名、成交、幅度與群組清單，右邊那組分頁看得到五檔。 */
export const WIDE_ROW_HEIGHT = 190;
import { mountPanel } from './host.ts';
import type { HostDeps, MountedPanel } from './host.ts';

/**
 * 面板在版面裡的參數：連動群組、固定看哪一檔（PanelContext.fixed，第 5 段；跟著群組時不寫），
 * 與接在這一張 K 線上的面板種類（snap，第 6 段；沒接時不寫。之前的版本不認得，讀了也不會壞，只是不接）、
 * 接著的那一塊手動調的寬度（snapShare，佔這一張 K 線的比例；沒調過不寫，之前的版本不認得，照自動算的）、
 * 今日走勢接上之前的位置與放回去的那一塊（snapHome、snapAway，snap.ts；之前的版本不認得，放回去的那一塊留著、又多接一塊）。
 */
interface Params { link: string | null; fixed?: string; snap?: string; snapShare?: number; snapHome?: SnapHome; snapAway?: string }

/** 主要的那一種面板：收起左欄（直放是下方那一塊）時佔滿畫面的那一種（side.ts）。 */
const MAIN = 'kline';

/** 面板的標題（分頁標籤）：說明書的短名字（沒有就用名稱）；連動群組 A 是預設，不寫，其他群組才加「· B」。 */
const titleOf = (type: string, link: string | null) => {
  const t = panelTypes.find((p) => p.id === type);
  return `${t?.tab ?? t?.title ?? type}${link && link !== 'A' ? ` · ${link}` : ''}`;
};
/** 這一版認得的面板種類（存檔裡別的拿掉）。 */
const known = (type: string) => panelTypes.some((p) => p.id === type);

export interface DesktopLayout {
  api: DockviewApi;
  addPanel(type: string, link: string | null): void;
  /** 版面裡有這一種面板就切到它（疊在分頁裡的換到那一頁）；沒有就什麼都不做，回 false。 */
  reveal(type: string): boolean;
  /** 編輯版面（true）或鎖定（false）。打開 App 時是鎖定的。 */
  setEditing(on: boolean): void;
  /** iPad：收起左欄（直放是下方那一塊）、K 線佔滿；每個方向各記。編輯版面時、版面裡沒有那一塊時不收。 */
  setFolded(on: boolean): void;
  reset(): void;
  dispose(): void;
}

/** 頂端一行的側欄圖示照這個畫：available 是有得收（iPad、版面裡有那一塊、不在編輯版面），folded 是收著。 */
export interface SideState { available: boolean; folded: boolean }

export function createDesktop(board: HTMLElement, deps: HostDeps, forms: Pick<FormWatch, 'current' | 'onChange' | 'check'>, onSide: (state: SideState) => void): DesktopLayout {
  // dockview 放在裡面一層：收起左欄時這一層比看盤區大、多出來的推到外面
  const element = document.createElement('div');
  element.className = 'dock-frame';
  board.append(element);
  board.style.overflow = 'hidden';
  // 外框的高度有小數（例如 Windows 的字型讓上方列高 42.5 像素）時，dockview 把版面四捨五入、比外框多半個像素，
  // 整頁撐出捲軸；Windows 的捲軸佔寬度，版面縮一圈、捲軸消失又放大，一直來回跳。超出的半個像素切掉。
  element.style.overflow = 'hidden';
  let editing = false;
  /** 面板給的標籤短字（面板的代號 → 字）：標籤是 dockview 畫的，版面變了（搬動、疊成分頁）之後再補上。 */
  const badges = new Map<string, string>();
  const paintBadge = (id: string) => {
    const tab = api.getPanel(id)?.view.tab.element;
    if (!tab) return;
    const text = badges.get(id) ?? '';
    let span = tab.querySelector<HTMLElement>(':scope > .dock-badge');
    if (!text) { span?.remove(); return; }
    if (!span) {
      span = document.createElement('span');
      span.className = 'dock-badge num';
      span.setAttribute('aria-hidden', 'true');
      tab.append(span);
    }
    if (span.textContent !== text) span.textContent = text;
  };
  /**
   * 這一檔用不到、藏起標籤的面板（說明書的 hideFor，D-011：指數沒有五檔、分價、逐筆）。藏的時候那一組正在看它，就暫時改看同一組
   * 第一個還在的；換回股票時標籤回來、回到原本那一頁，這個暫時的換頁也不進存檔（和手機一樣，大盤指數第 3 段）。藏著的時候使用者自己
   * 點了那一組的別頁（或別的地方叫出那一組的某一頁），就照使用者的，不換回去。標籤是 dockview 畫的，版面變了之後再補上。
   */
  const skipped = new Set<string>();
  /** 暫時換頁的組：dockview 的 group id → 原本看的面板。存檔時改回原本那一頁（withActiveViews）。 */
  const displaced = new Map<string, string>();
  const tabOf = (id: string) => api.getPanel(id)?.view.tab.element.closest<HTMLElement>('.dv-tab') ?? undefined;
  const paintSkip = (id: string) => {
    const panel = api.getPanel(id);
    // view.tab.element 是標籤裡面的內容，整個標籤（.dv-tab）是它外面那一層
    const tab = tabOf(id);
    if (!panel || !tab) return;
    const hide = skipped.has(id);
    if (tab.hidden !== hide) tab.hidden = hide;
    const group = panel.group;
    if (!hide) {
      if (displaced.get(group.id) !== id) return;
      displaced.delete(group.id);
      if (group.activePanel?.id !== id) panel.api.setActive();
      return;
    }
    if (group.activePanel?.id !== id) return;
    const other = group.panels.find((p) => !skipped.has(p.id));
    if (!other) return;
    // 記的那一頁已經不在這一組（例如藏著時關掉了逐筆）：改記這一頁（第 3 段第 1 輪審查 S5）
    const prior = displaced.get(group.id);
    if (prior === undefined || !group.panels.some((p) => p.id === prior)) displaced.set(group.id, id);
    other.api.setActive();
  };
  /** 使用者點了（或用鍵盤按了）某一組的標籤：那一組照使用者的，不再換回去；點的是正在看的那一頁時版面沒變，這裡存一次。 */
  const onTabPick = (e: Event) => {
    if (e instanceof KeyboardEvent && e.key !== 'Enter' && e.key !== ' ') return;
    const tab = (e.target as Element | null)?.closest?.('.dv-tab');
    if (!tab) return;
    const panel = api.panels.find((p) => tabOf(p.id) === tab);
    if (!panel || !displaced.delete(panel.group.id)) return;
    if (panel.group.activePanel?.id === panel.id) save();
  };
  element.addEventListener('pointerdown', onTabPick, true);
  element.addEventListener('keydown', onTabPick, true);
  /** 面板給的顯示選項（面板的代號 → 項目）與每一組標籤列右邊的「⋯」（換頁、選項變了時重畫）。 */
  const menus = new Map<string, readonly PanelMenuItem[]>();
  const menuRefreshers = new Set<() => void>();
  const refreshMenus = () => { for (const fn of menuRefreshers) fn(); };
  /** 現在用的那一套排法、另一套上一次的樣子。 */
  let shape: PanelShape = 'tall';
  let other: OtherLayouts = {};
  /** 用哪一種排法（form.ts）；直放另外一份，沒在用的那一份停在 parked。 */
  let form: Form = forms.current();
  type Slot = 'main' | 'portrait';
  const slot = (): Slot => (form === 'portrait' ? 'portrait' : 'main');
  const parked: Partial<Record<Slot, SavedLayout>> = {};
  /** 使用者收起了左欄（直放是下方那一塊）；現在真的收著嗎看 foldedNow。 */
  let folded = false;
  let foldedNow = false;
  /** 電腦與橫放的那一份已經換過 iPad 的左欄預設寬度。 */
  let touched = false;
  const switchListeners = new Set<() => void>();
  const switcher: Pick<PanelSwitcher, 'active' | 'onChange'> = { active: () => foldedNow, onChange: (fn) => { switchListeners.add(fn); return () => { switchListeners.delete(fn); }; } };
  /** 面板要的形狀：讀完存檔（或排好預設版面）、這一輪事件做完之後才換（面板在 dockview 加入它的途中就會說自己的形狀）。 */
  let ready = false;
  let wanted: PanelShape | undefined;
  let shapeTimer: ReturnType<typeof setTimeout> | undefined;
  const requestShape = (next: PanelShape) => {
    wanted = next;
    if (ready && shapeTimer === undefined) shapeTimer = setTimeout(applyWanted, 0);
  };
  /**
   * 編輯時暫時加寬（使用者 2026-12-14：自選股編輯時群組管理擠成好幾行，要自動加寬、完成後還原）：記下那一塊原本的寬，
   * 加寬時不存檔（重新整理或當掉時存的還是原本的寬），還原後照常存。換排法時面板整個重建，記的也丟掉。
   */
  /** 每一塊加寬前原本的寬（以面板代號記：兩塊自選股各自編輯、各自還原；第 3 段第 2 輪查核 S2）。 */
  const widened = new Map<string, { group: string; width: number }>();
  const widen = (panelId: string, width?: number) => {
    if (width === undefined) {
      const was = widened.get(panelId);
      if (!was) return;
      widened.delete(panelId);
      api.getGroup(was.group)?.api.setSize({ width: was.width });
      save();
      return;
    }
    const group = api.getPanel(panelId)?.group;
    const was = widened.get(panelId);
    if (!group || (was && was.group !== group.id) || (!was && group.width >= width)) return;
    if (!was) widened.set(panelId, { group: group.id, width: group.width });
    group.api.setSize({ width: Math.max(width, widened.get(panelId)!.width) });
  };
  /** 全部還原（換排法前：面板要重建了，不會再叫還原）。 */
  const unwidenAll = () => {
    const all = [...widened.values()];
    widened.clear();
    for (const w of all) api.getGroup(w.group)?.api.setSize({ width: w.width });
  };
  const placeFor = (panelId: string): PanelPlace => ({ shape: requestShape, current: () => shape, widen: (w) => widen(panelId, w), ...(form === 'portrait' && shape === 'tall' ? { roomy: true } : {}) });
  const api = createDockview(element, {
    theme: themeDark,
    disableFloatingGroups: true,
    // 視窗變大變小時不照比例分：每一列、每一欄的最後一塊吸收（左欄保持使用者設的寬度，多的少的都給右邊的 K 線）
    proportionalLayout: false,
    // 大小由下面自己的 ResizeObserver 照當下的大小排（dockview 自己的會晚一個畫面、用觀察到那一刻的大小）
    disableAutoResizing: true,
    // 拖拉用 pointer 事件（滑鼠、觸控、筆一樣）；鎖定時整個關掉（applyLock）
    dndStrategy: 'pointer',
    disableDnd: true,
    createRightHeaderActionComponent: (group) => {
      const menu = createTabMenu(() => { const p = group.activePanel; return p ? menus.get(p.id) ?? [] : []; });
      let off = () => {};
      return {
        element: menu.element,
        init: (params) => {
          const d = params.api.onDidActivePanelChange(() => menu.refresh());
          off = () => d.dispose();
          menuRefreshers.add(menu.refresh);
          menu.refresh();
        },
        dispose: () => { off(); menuRefreshers.delete(menu.refresh); menu.dispose(); },
      };
    },
    createComponent: (options): IContentRenderer => {
      const el = document.createElement('div');
      el.className = 'dock-panel';
      let mounted: MountedPanel | undefined;
      return {
        element: el,
        init: (parameters) => {
          // 這一版沒有的面板種類（存檔裡的舊面板）：不載入，讀完存檔就拿掉
          if (!known(options.name)) return;
          const params = parameters.params as Partial<Params>;
          const panel = parameters.api;
          const tab: PanelTab = {
            setBadge: (text) => { badges.set(options.id, text); paintBadge(options.id); },
            setMenu: (items) => { if (items.length) menus.set(options.id, items); else menus.delete(options.id); refreshMenus(); },
            visible: () => panel.isVisible,
            onVisibility: (listener) => {
              const d = panel.onDidVisibilityChange((e) => listener(e.isVisible));
              return () => d.dispose();
            },
          };
          // 固定看哪一檔：存在這個面板的參數裡（版面存檔帶著，每台裝置各記）；改了馬上存
          const fixed = {
            ...(typeof params.fixed === 'string' && params.fixed ? { initial: params.fixed } : {}),
            save: (instrument: string | undefined) => { panel.updateParameters({ fixed: instrument }); save(); },
          };
          const onApplies = (applies: boolean) => { if (applies) skipped.delete(options.id); else skipped.add(options.id); paintSkip(options.id); };
          mounted = mountPanel(el, options.name, params.link ?? null, options.id, deps, 'desktop', tab, placeFor(options.id), fixed, onApplies, { today: { offer: (slot) => snap.offer(options.id, slot) }, switcher });
        },
        dispose: () => { skipped.delete(options.id); badges.delete(options.id); menus.delete(options.id); refreshMenus(); mounted?.dispose(); },
      };
    },
  });

  const applySizes = (sizes: readonly SetSize[]) => { for (const x of sizes) api.getGroup(x.group)?.api.setSize(x.vertical ? { height: x.size } : { width: x.size }); };
  /** 今日走勢拿走、放回去之後，每一塊照搬之前的（before）大小。 */
  const settleSizes = (before: unknown, sizes: readonly SetSize[]) => { applySizes(sizes); restoreInner(before, () => api.toJSON(), applySizes); };
  const snap: Snap = createSnap({
    api,
    title: titleOf(SNAP, 'A'),
    editing: () => editing,
    mount: (target, host, slot, tab) => mountPanel(target, SNAP, (host.params as Partial<Params> | undefined)?.link ?? null, `${host.id}/${SNAP}`, deps, 'desktop', tab, undefined, undefined, undefined, { scale: slot.scale }),
    remove: (panel) => {
      // 正在看的那一頁拿走了：換到它旁邊的那一頁（dockview 自己會跳到上一次加的，常常是最後一頁）
      const { group } = panel;
      const at = group.panels.indexOf(panel);
      const next = group.activePanel === panel ? [...group.panels.slice(at + 1), ...group.panels.slice(0, at).reverse()].find((p) => !skipped.has(p.id)) : undefined;
      const before = api.toJSON();
      const alone = group.panels.length === 1;
      const home: SnapHome = { id: panel.id, ...(alone ? placeOf(before, group.id) : { group: group.id, index: at }), ...(next ? { shown: next.id } : {}) };
      internal(() => api.removePanel(panel));
      next?.api.setActive();
      if (alone) settleSizes(before, sizesGone(before, group.id));
      return home;
    },
    putBack: (host, home) => {
      const link = (host.params as Partial<Params> | undefined)?.link ?? null;
      const key = home && !api.getPanel(home.id) ? home.id : undefined;
      const group = home?.group === undefined ? undefined : api.getGroup(home.group);
      if (home && group) {
        const back = home.shown !== undefined && group.activePanel?.id === home.shown;
        const panel = add(SNAP, link, { referenceGroup: group.id, direction: 'within', index: Math.min(home.index ?? 0, group.panels.length) }, true, key);
        if (back) panel.api.setActive();
        return panel.id;
      }
      const before = api.toJSON();
      const beside = home?.beside;
      const next = beside && api.getGroup(beside.group);
      if (beside && next) {
        const panel = add(SNAP, link, { referenceGroup: next.id, direction: beside.direction }, false, key);
        settleSizes(before, sizesBack(before, api.toJSON(), panel.group.id, beside, next.id));
        return panel.id;
      }
      if (home?.edge) {
        const panel = add(SNAP, link, { direction: home.edge.direction }, false, key);
        settleSizes(before, sizesBack(before, api.toJSON(), panel.group.id, home.edge));
        return panel.id;
      }
      // 不知道原本在哪（這一版之前接上的）、那裡沒有了：放進左下那組分頁、換看它（K 線也疊在那一組時不蓋住它）；沒有那一組就在最右邊
      const panel = addToStack(SNAP, 0, key);
      if (panel.group.panels.length === 1) settleSizes(before, sizesBack(before, api.toJSON(), panel.group.id, { direction: 'right', size: Math.min(sideWidth(api.width), api.width / 3) }));
      if (panel.group !== host.group) panel.api.setActive();
      return panel.id;
    },
    place: (host, group, direction) => {
      const link = (host.params as Partial<Params> | undefined)?.link ?? null;
      // 疊成分頁時放在最前面（預設版面的位置；放最後面在窄的左欄會被收進「∨」，下次不好拖）
      add(SNAP, link, { referenceGroup: group, direction, ...(direction === 'within' ? { index: 0 } : {}) });
    },
    changed: () => { applyLock(); save(); },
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
  /** 面板的代號：另一個方向的那一份裡有同一種、這裡還沒用的就沿用，模組照代號記的東西（例如 K 線的週期）轉向後一樣。 */
  const id = (type: string) => {
    const dock = parked[slot() === 'main' ? 'portrait' : 'main']?.dock as { panels?: Record<string, { contentComponent?: string }> } | undefined;
    const same = Object.entries(dock?.panels ?? {}).find(([key, p]) => p?.contentComponent === type && !api.getPanel(key));
    return same?.[0] ?? `${type}-${Date.now().toString(36)}-${counter++}`;
  };
  const add = (type: string, link: string | null, position?: Parameters<DockviewApi['addPanel']>[0]['position'], inactive = false, key = id(type)) =>
    api.addPanel({ id: key, component: type, title: titleOf(type, link), params: { link }, ...(position ? { position } : {}), ...(inactive ? { inactive } : {}) });

  /** 左下那組分頁（今日走勢、五檔、分價、提醒）裡的一塊：補分價、逐筆時加在它旁邊（疊成分頁、不換掉正在看的那一頁）。 */
  const STACK = ['intraday', 'book', 'price-volume', 'stock-alerts'];
  const addToStack = (type: string, index?: number, key?: string) => {
    const ref = api.panels.find((p) => STACK.includes(p.api.component));
    const link = ref ? ((ref.params as Partial<Params> | undefined)?.link ?? 'A') : 'A';
    return add(type, link, ref ? { referencePanel: ref, direction: 'within', ...(index === undefined ? {} : { index }) } : { direction: 'right' }, !!ref, key);
  };
  /**
   * 逐筆照設定頁的開關（trades-pref.ts，預設關；草稿 P10）：關著時拿掉、開著卻沒有時加進左下那組分頁。有改回 true。
   * 讀存的版面、回到預設、設定變了都叫一次。
   */
  const syncTrades = (): boolean => {
    const have = api.panels.filter((p) => p.api.component === 'trades');
    if (!showTrades()) { internal(() => { for (const p of have) api.removePanel(p); }); return have.length > 0; }
    if (have.length) return false;
    addToStack('trades');
    return true;
  };
  /** 版面自己在拿掉面板（回到預設、讀存檔、照設定拿掉逐筆）：不是使用者在編輯版面按 × 關的。 */
  let quiet = 0;
  const internal = (fn: () => void) => { quiet++; try { fn(); } finally { quiet--; } };
  // 編輯版面按 × 關掉逐筆：等於在設定頁關掉（不然重新整理又照設定加回來）
  const offRemove = api.onDidRemovePanel((p) => {
    if (editing && !quiet && p.api.component === 'trades' && showTrades() && !api.panels.some((x) => x.api.component === 'trades')) setShowTrades(false);
    if (quiet) return;
    snap.closed(p.id);
    // 關掉接著今日走勢的 K 線：今日走勢不跟著不見，放回左下那組分頁（這個週期不接、已經放回原位的不用）
    const { snap: docked, snapAway } = (p.params ?? {}) as Partial<Params>;
    if (docked === SNAP && !(snapAway && api.getPanel(snapAway)?.api.component === SNAP)) addToStack(SNAP, 0);
  });

  const defaults = () => {
    displaced.clear();
    internal(layoutDefaults);
    syncTrades();
  };
  /** 預設的左欄寬度、下面那一列的高度。 */
  const sideWidth = (width: number) => (form === 'desk' ? defaultSideWidth(width) : touchSideWidth(width));
  const bottomHeight = (height: number) => (shape === 'wide' ? WIDE_ROW_HEIGHT : touchBottomHeight(height));
  const layoutDefaults = () => {
    api.clear();
    // 在別的頁面重新整理時看盤區藏著、大小是 0，下面設的寬度會被吃掉：先照視窗大小排一次，顯示時再照實際大小縮放
    if (!element.clientWidth) api.layout(window.innerWidth, window.innerHeight);
    const width = element.clientWidth || window.innerWidth;
    const portrait = form === 'portrait';
    const side = sideWidth(width);
    if (shape === 'wide' || portrait) {
      // 橫式與 iPad 直放：K 線佔滿上面整個寬度；下面一列左邊自選股（橫式每檔一欄）、右邊那組分頁（橫式時和直式的左欄一樣寬）
      const kline = add('kline', 'A');
      const watchlist = add('watchlist', 'A', { referencePanel: kline, direction: 'below' });
      const intraday = add('intraday', 'A', { referencePanel: watchlist, direction: 'right' });
      add('book', 'A', { referencePanel: intraday, direction: 'within' });
      add('price-volume', 'A', { referencePanel: intraday, direction: 'within' });
      add('stock-alerts', 'A', { referencePanel: intraday, direction: 'within' });
      intraday.api.setActive();
      watchlist.api.setSize({ height: bottomHeight(element.clientHeight || window.innerHeight) });
      intraday.api.setSize({ width: portrait && shape === 'tall' ? touchTabsWidth(width) : side });
      return;
    }
    const watchlist = add('watchlist', 'A');
    add('kline', 'A', { referencePanel: watchlist, direction: 'right' });
    const intraday = add('intraday', 'A', { referencePanel: watchlist, direction: 'below' });
    add('book', 'A', { referencePanel: intraday, direction: 'within' });
    add('price-volume', 'A', { referencePanel: intraday, direction: 'within' });
    add('stock-alerts', 'A', { referencePanel: intraday, direction: 'within' });
    intraday.api.setActive();
    watchlist.api.setSize({ width: side });
  };

  let writable = true;
  const snapshot = (): SavedLayout => ({ dock: withActiveViews(api.toJSON(), displaced), shape, other, folded });
  const save = () => {
    if (!writable || widened.size) return;
    const now = snapshot();
    const text = slot() === 'portrait' ? writeLayout(parked.main, now, touched) : writeLayout(now, parked.portrait, touched);
    try { localStorage.setItem(LAYOUT_STORE, text); } catch { /* 存不了也照常 */ }
  };

  /**
   * 橫式那一套怎麼伸縮（第 3 段第 1 輪查核 M3）：dockview 每一列、每一欄都是最後一塊伸縮（直式剛好是 K 線），
   * 橫式的 K 線在最上面，要反過來：最下面那一列保持高度、那一列最右邊一塊保持寬度，伸縮的是 K 線與自選股。
   * 從版面的 JSON 讀那一列與那一塊（版面不認得 K 線，只看位置），排完再把它們設回原本的大小。
   */
  type Pin = { bottom: string; height: number; right?: string; width?: number };
  /** iPad 直放和橫式一樣是上下排：下面那一列保持高度，伸縮的是 K 線。 */
  const pinned = () => shape === 'wide' || form === 'portrait';
  const pinOf = (dock: unknown): Pin | undefined => {
    try {
      const top = outer(dock);
      if (!top) return undefined;
      // 最外層是左右排（例如編輯版面按「加入」加在最右邊一欄）：找第一個上下分成兩列以上的那一欄（第 2 輪查核 S1）
      const root = top.vertical ? top.root : kids(top.root).find((c) => c.type === 'branch' && kids(c).length >= 2);
      if (!root) return undefined;
      const rows = kids(root);
      const row = rows.at(-1);
      if (!row || rows.length < 2) return undefined;
      const bottom = directLeaf(row);
      if (bottom === undefined) return undefined;
      const pin: Pin = { bottom, height: row.size };
      const cols = row.type === 'branch' ? kids(row) : [];
      const right = cols.length >= 2 ? directLeaf(cols.at(-1)!) : undefined;
      if (right !== undefined) { pin.right = right; pin.width = cols.at(-1)!.size; }
      return pin;
    } catch {
      return undefined;
    }
  };
  const applyPin = (pin: Pin | undefined) => {
    if (!pin) return;
    api.getGroup(pin.bottom)?.api.setSize({ height: pin.height });
    if (pin.right !== undefined && pin.width !== undefined) api.getGroup(pin.right)?.api.setSize({ width: pin.width });
  };
  // ── iPad：可以收起來的那一塊（左欄，直放是下方那一塊；使用者也可能排到右邊、上面）──
  const sideOf = (dock: unknown): Side | undefined => (form === 'desk' ? undefined : findSide(dock, MAIN));
  const findNow = (): Side | undefined => (form === 'desk' ? undefined : sideOf(api.toJSON()));
  /** 重排之後把那一塊設回原本的大小：它在最後一塊時 dockview 會拿它伸縮（收起時只推出去一部分，放大後的還存進去）。 */
  const keepSide = (side: Side | undefined) => { if (side) api.getGroup(side.leaf)?.api.setSize(side.axis === 'x' ? { width: side.size } : { height: side.size }); };
  let settling = 0;
  /** 排到 w×h：直式照 dockview（最後一塊伸縮），橫式與 iPad 直放照上面的規則；iPad 可以收的那一塊大小不變。 */
  const fit = (w: number, h: number, dock = pinned() || form !== 'desk' ? api.toJSON() : undefined) => {
    api.layout(w, h);
    if (pinned()) applyPin(pinOf(dock));
    keepSide(sideOf(dock));
    // dockview 自己的觀察器（disableAutoResizing 關不掉外殼那一個）晚一個畫面、照看到那一刻的大小再排一次。那之後我們又改過大小時
    // （例如換了指標：頂端一行變高、收起的那一塊推出去），它會用舊的大小把伸縮的那一塊擠掉：在它之後看一次，不對就照排之前的再排
    cancelAnimationFrame(settling);
    settling = !dock ? 0 : requestAnimationFrame(() => {
      const [width, height] = [element.clientWidth, element.clientHeight];
      if (width && height && (width !== api.width || height !== api.height)) fit(width, height, dock);
    });
  };

  /** 讀一份存的版面：讀不懂、讀完一塊都沒有的回 false（呼叫的地方改用預設）。拿掉了認不得的面板時 dropped 設成 true。 */
  let dropped = false;
  const load = (dock: object): boolean => {
    dropped = false;
    // 整個重建（組的 id 跟著存檔）：暫時換的頁不留，藏著的標籤重畫時再記
    displaced.clear();
    try {
      // 在設定頁重新整理時看盤區藏著、大小是 0：先照視窗大小排，不然照 0 讀進來、不照比例分的左欄回不來（第 1 輪 M1）
      if (!element.clientWidth) api.layout(window.innerWidth, window.innerHeight);
      internal(() => api.fromJSON(dock as Parameters<DockviewApi['fromJSON']>[0]));
      // fromJSON 照存的大小建好再排到現在的大小（最後一塊伸縮）：橫式把下面那一列設回存的大小
      if (pinned()) applyPin(pinOf(dock));
      keepSide(sideOf(dock));
      // 這一版沒有的面板種類拿掉（鎖定時關不掉，留著只會是一塊空白）；拿光了就用預設版面
      const unknown = api.panels.filter((p) => !known(p.api.component));
      internal(() => { for (const p of unknown) api.removePanel(p); });
      dropped = unknown.length > 0;
      // 標籤照這一版的說明書寫（存檔裡的是當時的字）
      for (const p of api.panels) p.api.setTitle(titleOf(p.api.component, (p.params as Partial<Params> | undefined)?.link ?? null));
      if (api.panels.length === 0) return false;
      if (syncTrades()) dropped = true;
      // 只剩逐筆、照設定拿掉之後一塊都沒有：用預設版面
      return api.panels.length > 0;
    } catch {
      return false;
    }
  };

  // ── iPad：把手與收起 ──────────────────────────
  const resizeSide = (side: Side, size: number) => {
    const total = side.axis === 'x' ? board.clientWidth : board.clientHeight;
    const px = clampSide(side.axis, size, total);
    api.getGroup(side.leaf)?.api.setSize(side.axis === 'x' ? { width: px } : { height: px });
  };
  const divider = createDivider(board, {
    side: findNow,
    resize: resizeSide,
    reset: (side) => resizeSide(side, side.axis === 'x' ? sideWidth(board.clientWidth) : bottomHeight(board.clientHeight)),
    done: () => { applySide(); save(); },
  });
  let lastSide = '';
  /** 照現在的版面擺把手、收起或打開那一塊，告訴頂端一行與 K 線。收著時 dockview 那一層比看盤區大 size 那麼多。 */
  const applySide = () => {
    const side = findNow();
    element.classList.toggle('dock-touch', form !== 'desk');
    const available = !!side && !editing;
    const on = available && folded;
    divider.place(on ? undefined : side);
    const frame = { width: '', height: '', marginLeft: '', marginTop: '' };
    if (on) {
      frame[side.axis === 'x' ? 'width' : 'height'] = `calc(100% + ${side.size}px)`;
      if (side.at === 'start') frame[side.axis === 'x' ? 'marginLeft' : 'marginTop'] = `-${side.size}px`;
    }
    Object.assign(element.style, frame);
    // 收著的那一塊在畫面外：不給鍵盤與讀螢幕走到
    for (const group of api.groups) {
      const off = on && side.groups.includes(group.id);
      if (group.element.inert !== off) group.element.inert = off;
    }
    if (element.clientWidth && element.clientHeight && (element.clientWidth !== api.width || element.clientHeight !== api.height)) fit(element.clientWidth, element.clientHeight);
    const key = `${available}|${on}`;
    if (key === lastSide) return;
    lastSide = key;
    foldedNow = on;
    onSide({ available, folded: on });
    for (const fn of [...switchListeners]) fn();
  };
  const setFolded = (on: boolean) => {
    if (folded === on || (on && editing)) return;
    folded = on;
    applySide();
    save();
  };
  /** 第一次用 iPad 橫放的排法、存的左欄還是之前的預設寬度：換成新的預設（使用者自己拖過的不動）。 */
  const widenOldDefault = () => {
    if (form !== 'landscape' || touched) return;
    touched = true;
    const side = findNow();
    const width = element.clientWidth || window.innerWidth;
    // 之前直著、橫著打開存的預設不一樣寬（大的 iPad），兩種都算
    const olds = [width, window.innerHeight].map(defaultSideWidth);
    if (side?.axis === 'x' && olds.some((old) => Math.abs(side.size - old) <= 1)) api.getGroup(side.leaf)?.api.setSize({ width: sideWidth(width) });
  };
  /** 第 2 版存的（還沒有分價，草稿 P10）：左下那組分頁補上分價。有補（要存成這一版）回 true。 */
  const addPriceVolume = (saved: SavedLayout): boolean => {
    if (saved.from === undefined) return false;
    if (!api.panels.some((p) => p.api.component === 'price-volume')) addToStack('price-volume');
    return true;
  };
  /** 轉向（或主要的指標換了）：現在這一份停好，換到那個方向的那一份（沒有就用預設）。面板都重新建立。 */
  const applyForm = (next: Form) => {
    if (next === form) return;
    snap.cancel();
    unwidenAll();
    const from = slot();
    const now = snapshot();
    // 收著的先攤開：換方向的下面照看盤區的大小排；同一份（只換了指標）趁現在排回去，換成 desk 之後就不保持那一塊的大小了
    Object.assign(element.style, { width: '', height: '', marginLeft: '', marginTop: '' });
    if (next === 'desk' && from === 'main' && element.clientWidth && element.clientHeight) fit(element.clientWidth, element.clientHeight);
    form = next;
    const to = slot();
    if (from !== to) {
      parked[from] = now;
      const saved = parked[to];
      if (element.clientWidth && element.clientHeight) api.layout(element.clientWidth, element.clientHeight);
      // 存檔裡沒寫 shape 就是直式；那個方向還沒存過才沿用現在的
      if (saved) shape = saved.shape ?? 'tall';
      other = { ...(saved?.other ?? {}) };
      folded = saved?.folded ?? false;
      if (saved && load(saved.dock)) addPriceVolume(saved); else defaults();
      delete parked[to];
    }
    widenOldDefault();
    applyLock();
    applySide();
    // 轉向前一刻剛排過的話，fit 排好的「下一個畫面再看一次」（settling）還等著，記的是另一個方向的版面：到時候大小不對就照那一份排，
    // 會把這個方向的大小蓋掉（存檔也跟著錯）。在這裡換成照這一份看
    if (element.clientWidth && element.clientHeight) fit(element.clientWidth, element.clientHeight);
    save();
  };

  let stored: ReturnType<typeof readLayout> = { kind: 'none' };
  try { stored = readLayout(localStorage.getItem(LAYOUT_STORE)); } catch { /* 沒有 localStorage：用預設 */ }
  let restored = false;
  if (stored.kind === 'current') {
    parked.main = stored;
    if (stored.portrait) parked.portrait = stored.portrait;
    touched = stored.touch === true;
  } else if (stored.kind === 'portrait') parked.portrait = stored.portrait;
  const mine = parked[slot()];
  delete parked[slot()];
  if (mine) {
    shape = mine.shape ?? 'tall';
    other = { ...(mine.other ?? {}) };
    folded = mine.folded === true;
    restored = load(mine.dock);
    if (restored && (addPriceVolume(mine) || dropped)) save();
  }
  // 比這一版新的格式：這次用預設，不覆蓋（退回舊版又回到新版時還在）
  if (stored.kind === 'newer') writable = false;
  if (!restored) { defaults(); if (form === 'landscape') touched = true; save(); }
  if (!touched && form === 'landscape') { widenOldDefault(); save(); }
  applyLock();
  applySide();

  /** 換到面板要的那一套排法：現在這一套記起來，換到另一套上一次的樣子（沒有、讀不懂就用那一套的預設）。 */
  function applyWanted(): void {
    shapeTimer = undefined;
    const next = wanted;
    wanted = undefined;
    if (!next || next === shape) return;
    // 暫時加寬的先還原再記（面板要重建了，不會再叫還原）
    unwidenAll();
    other[shape] = withActiveViews(api.toJSON(), displaced);
    shape = next;
    const saved = other[next];
    delete other[next];
    if (!(saved && load(saved))) defaults();
    applyLock();
    applySide();
    save();
  }
  ready = true;
  if (wanted) shapeTimer = setTimeout(applyWanted, 0);

  const saver = api.onDidLayoutChange(() => { save(); for (const id of badges.keys()) paintBadge(id); for (const id of skipped) paintSkip(id); applySide(); });
  // 設定頁開關逐筆：馬上加上或拿掉（看盤區藏著也照做，回來時就是新的樣子）
  const offTrades = onTradesPref(() => {
    if (!syncTrades()) return;
    // 只剩逐筆、拿掉之後一塊都沒有：回到預設版面（不留一片空白）
    if (api.panels.length === 0) defaults();
    applyLock();
    save();
  });
  // 大小是 0（看盤區藏起來、在設定頁）時不跟著縮：縮到 0 再放大，最後一塊以外的都會被擠到最小、回不來。
  // 已知的限制：dockview 外殼自己的觀察晚一個畫面才套用，藏起來之後一個畫面內又顯示時會套上 0×0（backlog〈已知的限制〉）
  const resize = new ResizeObserver(() => {
    // 轉向時先換排法，不要把舊的排法擠進新的大小
    forms.check();
    if (element.clientWidth && element.clientHeight) fit(element.clientWidth, element.clientHeight);
  });
  resize.observe(element);
  const offForm = forms.onChange(applyForm);

  return {
    api,
    // 編輯版面加的面板放在最右邊一欄（不蓋住正在用的那一塊），之後自己拖到要的位置
    addPanel: (type, link) => { add(type, link, { direction: 'right' }); },
    reveal: (type) => {
      const panel = api.panels.find((p) => p.api.component === type);
      // 別的地方叫出某一頁：那一組照它的，不再換回去
      if (panel) displaced.delete(panel.group.id);
      // 收著的時候要看那一頁（提醒的「查看」）：打開
      if (panel && foldedNow && findNow()?.groups.includes(panel.group.id)) setFolded(false);
      panel?.api.setActive();
      return !!panel;
    },
    // 編輯版面時收著的打開（要看得到全部才排得了），離開後還是開著
    setEditing: (on) => { editing = on; if (on) folded = false; else snap.cancel(); applyLock(); applySide(); save(); },
    setFolded,
    // 預設版面的按鈕只在編輯版面：新建的每塊都露出分頁列，鎖回去時才照鎖定的規則藏
    // 回到預設：現在這一套用預設，另一套記的也清掉
    reset: () => { other = {}; defaults(); applySide(); save(); },
    dispose: () => { offForm(); divider.dispose(); clearTimeout(shapeTimer); snap.dispose(); offTrades(); offRemove.dispose(); saver.dispose(); resize.disconnect(); cancelAnimationFrame(settling); element.removeEventListener('keydown', blockKeys, true); element.removeEventListener('pointerdown', onTabPick, true); element.removeEventListener('keydown', onTabPick, true); api.dispose(); element.remove(); },
  };
}
