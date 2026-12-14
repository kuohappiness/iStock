// 掛上一個面板（docs/tasks/skeleton.md 5a 第 1 點、草案 6.2）：用 Svelte 的 mount() 掛外框，照說明書載入模組，
// 交給模組一塊畫面與 PanelContext；關掉時 unmount()，模組的 dispose() 放掉訂閱與畫面。
import { mount, unmount } from 'svelte';
import type { Panel, PanelContext, PanelPlace, PanelTab, WidgetHost } from '@istock/sdk';
import type { DataCenter } from '../data/center.ts';
import type { Links } from '../links.ts';
import { showLoadError } from '../load-error.ts';
import { loadPanel, panelTypes } from '../modules.ts';
import type { PerfRecorder } from '../perf/recorder.ts';
import PanelFrame from '../ui/PanelFrame.svelte';
import { mountWidgets } from './widgets.ts';

export interface HostDeps {
  center: DataCenter;
  links: Links;
  recorder: PerfRecorder;
  /** 外殼的代號搜尋（PanelContext.search）。 */
  search?: () => void;
}

export interface MountedPanel {
  /** 請面板做一件事（Panel.command）；面板還沒載入好、不認得的回 false。 */
  command(name: string): boolean;
  dispose(): void;
}

/**
 * key 是這個面板在版面裡的名稱（PanelContext.key，面板存自己的設定用）；layout 是哪一種版面（PanelContext.layout）；
 * tab 是分頁標籤、place 是位置接口（電腦版的版面給，PanelContext.tab、PanelContext.place）。
 */
export function mountPanel(target: HTMLElement, type: string, link: string | null, key: string, deps: HostDeps, layout: 'phone' | 'desktop' = 'desktop', tab?: PanelTab, place?: PanelPlace): MountedPanel {
  let current: Panel | undefined;
  const start = (element: HTMLDivElement) => {
    let cleanup = () => {};
    let disposed = false;
    element.dataset.panel = type;
    if (link) element.dataset.link = link;
    loadPanel(type).then((factory) => {
      if (disposed) return;
      let panel: ReturnType<typeof factory> | undefined;
      // 面板留的小元件位置：面板建到一半丟錯時，面板沒機會收，這裡收（獨立查核第 1 輪）
      const widgetHosts: WidgetHost[] = [];
      try {
        const context: PanelContext<HTMLElement> = {
          element,
          phase: () => undefined,
          data: deps.center,
          watchlist: deps.center.watchlist,
          alerts: deps.center.alerts,
          settings: deps.center.settingsFor(panelTypes.find((p) => p.id === type)?.module ?? type),
          link,
          layout,
          key,
          ...(tab ? { tab } : {}),
          ...(place ? { place } : {}),
          ...(deps.search ? { search: deps.search } : {}),
          perf: {
            begin: (instrument, input) => { void deps.recorder.begin(instrument, input); },
            priceWritten: (instrument, ts, at) => deps.recorder.priceWritten(instrument, ts, at),
            chartSet: (instrument, interval, adjusted, origin) => {
              deps.recorder.current = { interval, adjusted };
              deps.recorder.chartSet(instrument, interval, adjusted, origin);
            },
          },
          select: (instrument, input) => { if (link) deps.links.select(link, instrument, input); },
          preload: (instrument) => deps.center.preload(instrument),
          widgets: (slot, target) => {
            const h = mountWidgets(slot, target, { data: deps.center, watchlist: deps.center.watchlist, alerts: deps.center.alerts, layout });
            widgetHosts.push(h);
            return h;
          },
        };
        panel = factory(context);
        const detach = link ? deps.links.attach(link, panel) : () => {};
        const built = panel;
        current = built;
        cleanup = () => { current = undefined; detach(); built.dispose(); };
      } catch (error) {
        // 面板建立時丟錯：建好了才出錯的（換成群組選的那一檔時丟錯）收掉，不留在連動群組裡；
        // 建到一半的東西模組沒機會收，只能寫出來請使用者重新載入。
        console.error('面板建立失敗', type, error);
        try { panel?.dispose(); } catch (e) { console.error('面板收不掉', type, e); }
        for (const h of widgetHosts) h.dispose();
        if (!disposed) showLoadError(element, 'start', '這個面板');
      }
    }, (error: unknown) => {
      // 白畫面保護（第一批第 2 段）：模組的檔下載失敗、載入時就丟錯、或沒有這種面板，寫自己的說法與重新載入的按鈕；
      // 瀏覽器的錯誤訊息帶完整的網址，不顯示。
      console.error('面板載入失敗', type, error);
      if (!disposed) showLoadError(element, 'load', '這個面板');
    });
    return () => { disposed = true; cleanup(); };
  };
  const component = mount(PanelFrame, { target, props: { start } });
  return {
    command: (name) => {
      try { return current?.command?.(name) ?? false; } catch (error) { console.error('面板做不了', type, name, error); return false; }
    },
    dispose: () => { void unmount(component); },
  };
}
