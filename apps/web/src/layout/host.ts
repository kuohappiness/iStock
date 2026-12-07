// 掛上一個面板（docs/tasks/skeleton.md 5a 第 1 點、草案 6.2）：用 Svelte 的 mount() 掛外框，照說明書載入模組，
// 交給模組一塊畫面與 PanelContext；關掉時 unmount()，模組的 dispose() 放掉訂閱與畫面。
import { mount, unmount } from 'svelte';
import type { PanelContext } from '@istock/sdk';
import type { DataCenter } from '../data/center.ts';
import type { Links } from '../links.ts';
import { loadPanel } from '../modules.ts';
import type { PerfRecorder } from '../perf/recorder.ts';
import PanelFrame from '../ui/PanelFrame.svelte';

export interface HostDeps {
  center: DataCenter;
  links: Links;
  recorder: PerfRecorder;
}

export interface MountedPanel { dispose(): void }

/** 最後一個參數是這個面板在版面裡的名稱（PanelContext.key，面板存自己的設定用）。 */
export function mountPanel(target: HTMLElement, type: string, link: string | null, key: string, deps: HostDeps): MountedPanel {
  const start = (element: HTMLDivElement) => {
    let cleanup = () => {};
    let disposed = false;
    element.dataset.panel = type;
    if (link) element.dataset.link = link;
    loadPanel(type).then((factory) => {
      if (disposed) return;
      const context: PanelContext<HTMLElement> = {
        element,
        phase: () => undefined,
        data: deps.center,
        watchlist: deps.center.watchlist,
        link,
        key,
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
      };
      const panel = factory(context);
      const detach = link ? deps.links.attach(link, panel) : () => {};
      cleanup = () => { detach(); panel.dispose(); };
    }).catch((error: unknown) => {
      // 白畫面保護（第一批第 2 段）：寫自己的說法與重新載入的按鈕；瀏覽器的錯誤訊息帶完整的網址，不顯示。
      if (disposed) return;
      const box = document.createElement('div');
      box.className = 'panel-error';
      box.setAttribute('role', 'alert');
      const text = document.createElement('p');
      text.textContent = '這個面板的程式下載失敗，可能是網路不穩或伺服器剛更新過。';
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.textContent = '重新載入';
      reload.addEventListener('click', () => location.reload());
      box.append(text, reload);
      element.replaceChildren(box);
      console.error('面板載入失敗', type, error);
    });
    return () => { disposed = true; cleanup(); };
  };
  const component = mount(PanelFrame, { target, props: { start } });
  return { dispose: () => { void unmount(component); } };
}
