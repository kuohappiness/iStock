// 電腦與 iPad 的版面：dockview-core 的多面板（docs/tasks/skeleton.md 5a 第 1 點）。這一塊在用到時才載入（手機不下載）。
// - 預設版面：左邊自選股，中間 K 線圖，右邊報價、五檔、逐筆，都在連動群組 A；左下一個群組 B 的報價（另一檔），和到價提醒（群組 A）疊在一起。
// - 版面存在裝置上（localStorage）；存的版面讀不回來（模組改了）就用預設的。
import { createDockview, themeDark } from 'dockview-core';
import type { DockviewApi, IContentRenderer } from 'dockview-core';
import 'virtual:dockview.css';
import { panelTypes } from '../modules.ts';
import { mountPanel } from './host.ts';
import type { HostDeps, MountedPanel } from './host.ts';

const LAYOUT_STORE = 'istock.layout.desktop';

interface Params { link: string | null }

const titleOf = (type: string, link: string | null) => `${panelTypes.find((p) => p.id === type)?.title ?? type}${link ? ` · ${link}` : ''}`;

export interface DesktopLayout {
  api: DockviewApi;
  addPanel(type: string, link: string | null): void;
  /** 打開到價提醒的面板：版面裡有就切到它，沒有就加一個（第一批 4d 第 3 點）。 */
  showAlerts(): void;
  reset(): void;
  dispose(): void;
}

export function createDesktop(element: HTMLElement, deps: HostDeps): DesktopLayout {
  // 外框的高度有小數（例如 Windows 的字型讓上方列高 42.5 像素）時，dockview 把版面四捨五入、比外框多半個像素，
  // 整頁撐出捲軸；Windows 的捲軸佔寬度，版面縮一圈、捲軸消失又放大，一直來回跳。超出的半個像素切掉。
  element.style.overflow = 'hidden';
  const api = createDockview(element, {
    theme: themeDark,
    disableFloatingGroups: true,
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

  let counter = 0;
  const id = (type: string) => `${type}-${Date.now().toString(36)}-${counter++}`;
  const add = (type: string, link: string | null, position?: Parameters<DockviewApi['addPanel']>[0]['position']) =>
    api.addPanel({ id: id(type), component: type, title: titleOf(type, link), params: { link }, ...(position ? { position } : {}) });

  const defaults = () => {
    api.clear();
    // 在別的頁面重新整理時看盤區藏著、大小是 0，下面設的寬度會被吃掉：先照視窗大小排一次，顯示時再照實際大小縮放
    if (!element.clientWidth) api.layout(window.innerWidth, window.innerHeight);
    const watchlist = add('watchlist', 'A');
    const kline = add('kline', 'A', { referencePanel: watchlist, direction: 'right' });
    const quote = add('quote', 'A', { referencePanel: kline, direction: 'right' });
    const book = add('book', 'A', { referencePanel: quote, direction: 'below' });
    add('trades', 'A', { referencePanel: book, direction: 'below' });
    const quoteB = add('quote', 'B', { referencePanel: watchlist, direction: 'below' });
    add('alerts', 'A', { referencePanel: quoteB, direction: 'within' });
    quoteB.api.setActive();
    // 自選股 380、報價 300；畫面窄（iPad 直放）時先留 320 給 K 線，剩下的照比例分給兩邊。
    const width = element.clientWidth || window.innerWidth;
    const side = Math.min(680, Math.max(0, width - 320));
    const wl = Math.round((side * 380) / 680);
    watchlist.api.setSize({ width: wl });
    quote.api.setSize({ width: side - wl });
  };

  let restored = false;
  try {
    const stored = localStorage.getItem(LAYOUT_STORE);
    if (stored) { api.fromJSON(JSON.parse(stored)); restored = api.panels.length > 0; }
  } catch {
    restored = false;
  }
  if (!restored) defaults();
  const saver = api.onDidLayoutChange(() => {
    try { localStorage.setItem(LAYOUT_STORE, JSON.stringify(api.toJSON())); } catch { /* 存不了也照常 */ }
  });
  const resize = new ResizeObserver(() => api.layout(element.clientWidth, element.clientHeight));
  resize.observe(element);

  return {
    api,
    addPanel: (type, link) => { add(type, link); },
    showAlerts: () => {
      const existing = api.panels.find((p) => p.api.component === 'alerts');
      if (existing) existing.api.setActive();
      else add('alerts', 'A').api.setActive();
    },
    reset: () => { defaults(); },
    dispose: () => { saver.dispose(); resize.disconnect(); api.dispose(); },
  };
}
