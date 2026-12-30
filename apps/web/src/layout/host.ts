// 掛上一個面板（docs/tasks/skeleton.md 5a 第 1 點、草案 6.2）：用 Svelte 的 mount() 掛外框，照說明書載入模組，
// 交給模組一塊畫面與 PanelContext；關掉時 unmount()，模組的 dispose() 放掉訂閱與畫面。
import { mount, unmount } from 'svelte';
import { neighbours } from '@istock/sdk';
import type { ChartSurface, InstrumentId, LayerHost, Panel, PanelContext, PanelFixed, PanelPlace, PanelSwitcher, PanelTab, TodayHost, TodayScale, WidgetHost } from '@istock/sdk';
import type { AccountHub } from '../data/account.ts';
import { hostOf } from '../data/center.ts';
import type { DataCenter } from '../data/center.ts';
import type { Links } from '../links.ts';
import { showLoadError } from '../load-error.ts';
import { layerTypes, loadLayer, loadPanel, panelTypes } from '../modules.ts';
import type { PerfRecorder } from '../perf/recorder.ts';
import { createEye } from '../privacy-eye.ts';
import type { Privacy } from '../privacy.ts';
import PanelFrame from '../ui/PanelFrame.svelte';
import { mountWidgets } from './widgets.ts';
import { mountLayers } from './layers.ts';
import { appliesTo } from './applies.ts';

export interface HostDeps {
  center: DataCenter;
  /** 帳務照模組各給一份（data/account.ts）。 */
  accountFor: AccountHub['accountFor'];
  /** 遮住金額的開關（手機放在帳務面板的右上角）。 */
  privacy: Privacy;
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

/** 固定看哪一檔存在哪裡（電腦版的版面給：版面裡這個面板的參數）。 */
export interface FixedStore {
  /** 存著的那一檔（打開時固定看它）；沒有是跟著連動群組。 */
  readonly initial?: InstrumentId;
  save(instrument: InstrumentId | undefined): void;
}

/** 電腦版的版面給的其他接口。今天那一塊（SDK 的 today.ts，第 6 段）：today 是版面收 K 線讓出來的位置；scale 是接上去的面板用的共用座標。 */
export interface DockHooks {
  readonly today?: TodayHost<HTMLElement>;
  readonly scale?: TodayScale;
  /** 自選股收起來時面板自己換檔（PanelContext.switcher，第 7 段）。 */
  readonly switcher?: Pick<PanelSwitcher, 'active' | 'onChange'>;
}

/**
 * onApplies：說明書寫了 hideFor 的面板，換到的那一檔放不放得進時叫（版面藏起手機的分頁、電腦的標籤）；放不進時面板那一塊只寫一行字。
 * key 是這個面板在版面裡的名稱（PanelContext.key，面板存自己的設定用）；layout 是哪一種版面（PanelContext.layout）；
 * tab 是分頁標籤、place 是位置接口、fixed 是固定看哪一檔存在哪裡（電腦版的版面給，PanelContext.tab、place、fixed）。
 * dock 有 scale 的面板接在一張 K 線上：不掛進連動群組，那張 K 線看哪一檔它就看哪一檔（行情由 K 線訂著）。
 * 固定看一檔的面板不掛進連動群組，那一檔照樣算正在看的（Links.hold）；改回跟著群組時掛回去、換成群組選的那一檔。
 */
export function mountPanel(target: HTMLElement, type: string, link: string | null, key: string, deps: HostDeps, layout: 'phone' | 'desktop' = 'desktop', tab?: PanelTab, place?: PanelPlace, fixedStore?: FixedStore, onApplies?: (applies: boolean) => void, dock?: DockHooks): MountedPanel {
  let current: Panel | undefined;
  const panelType = panelTypes.find((p) => p.id === type);
  const gated = !!panelType?.hideFor?.length;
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
      const layerHosts: LayerHost[] = [];
      let fixedId = fixedStore?.initial;
      let detach = () => {};
      /** 掛進連動群組（掛上時換成群組選的那一檔）。 */
      const follow = (p: Panel) => {
        const scale = dock?.scale;
        if (!scale) { detach = link ? deps.links.attach(link, p) : () => {}; return; }
        detach = scale.onInstrument((id) => { try { p.setInstrument(id); } catch (error) { console.error('面板換不了股票', type, error); } });
        const id = scale.instrument();
        if (id !== undefined) p.setInstrument(id);
      };
      const fixed: PanelFixed | undefined = fixedStore && {
        current: () => fixedId,
        set: (instrument, input) => {
          const p = panel;
          if (instrument === fixedId || !p || disposed) return;
          if (instrument === undefined) {
            fixedId = undefined;
            deps.links.hold(key, undefined);
            fixedStore.save(undefined);
            try { follow(p); } catch (error) { console.error('面板換不了股票', type, error); }
            return;
          }
          if (fixedId === undefined) { detach(); detach = () => {}; }
          fixedId = instrument;
          deps.links.hold(key, instrument);
          fixedStore.save(instrument);
          if (input) deps.links.begin(instrument, input);
          try { p.setInstrument(instrument); } catch (error) { console.error('面板換不了股票', type, error); }
        },
      };
      try {
        const module = panelType?.module ?? type;
        const account = deps.accountFor(module);
        const context: PanelContext<HTMLElement> = {
          element,
          phase: () => undefined,
          data: deps.center,
          watchlist: deps.center.watchlist,
          alerts: deps.center.alerts,
          settings: deps.center.settingsFor(module),
          ...(account ? { account } : {}),
          link,
          layout,
          key,
          ...(tab ? { tab } : {}),
          ...(place ? { place } : {}),
          ...(deps.search ? { search: deps.search } : {}),
          ...(fixed ? { fixed } : {}),
          ...(dock?.today ? { today: dock.today } : {}),
          ...(dock?.scale ? { scale: dock.scale } : {}),
          ...(dock?.switcher ? { switcher: {
            ...dock.switcher,
            position: (now) => {
              const { ids, secret } = hostOf(deps.center).switchOrder();
              const n = neighbours(ids, now);
              return n && (secret ? {} : { index: n.index, total: n.total });
            },
            // 按下去那一刻再算一次：排序中的清單隨時在變
            step: (now, by, input) => {
              const n = neighbours(hostOf(deps.center).switchOrder().ids, now);
              if (n && link) deps.links.select(link, by === 1 ? n.next : n.prev, input);
            },
          } } : {}),
          mountGroup: (groupId, target, corner) => {
            const group = hostOf(deps.center).autoGroups.views().find((g) => g.id === groupId);
            // 只放得進提供這一組的模組自己的面板（說明書檢查過，這裡再看一次）
            const own = panelTypes.find((p) => p.id === group?.panel && p.module === group.auto);
            if (!own) return undefined;
            const panel = mountPanel(target, own.id, link, `${key}/${own.id}`, deps, layout);
            // 手機沒有頂端一行：有帳務的面板，眼睛圖示放在群組列讓出來的那一格
            const eye = corner && layout === 'phone' && deps.accountFor(own.module) ? createEye(deps.privacy, 'privacy-eye-phone') : undefined;
            if (eye) corner!.append(eye.element);
            return { dispose() { eye?.dispose(); panel.dispose(); } };
          },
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
            const h = mountWidgets(slot, target, { data: deps.center, watchlist: deps.center.watchlist, alerts: deps.center.alerts, accountFor: deps.accountFor, layout });
            widgetHosts.push(h);
            return h;
          },
          layers: (surface) => {
            const h = mountLayers(surface as ChartSurface<HTMLElement, CanvasRenderingContext2D>, { data: deps.center, settingsFor: (module) => deps.center.settingsFor(module), layout, key }, layerTypes, loadLayer);
            layerHosts.push(h);
            return h;
          },
        };
        const made = factory(context);
        // hideFor（D-011）：換股票時先看放不放得進，放不進時那一塊只寫一行字、告訴版面藏起來；面板照樣收到這一檔（藏著不用畫）
        let applies = true;
        let note: HTMLElement | undefined;
        /** 這一檔的種類還不知道（商品清單還沒到）時等它：清單到了報價會重畫一次，那時再看一次（獨立查核 S2）。 */
        let waitKind: (() => void) | undefined;
        const check = (id: InstrumentId) => {
          waitKind?.();
          waitKind = undefined;
          const kind = deps.center.info(id)?.kind;
          if (kind === undefined) waitKind = deps.center.watch([id], () => { if (deps.center.info(id)?.kind !== undefined) check(id); });
          const ok = appliesTo(panelType?.hideFor, kind);
          if (!note && !ok) {
            note = document.createElement('div');
            note.className = 'panel-skip';
            note.textContent = `這一檔沒有${panelType?.tab ?? panelType?.title ?? ''}`;
            element.append(note);
          }
          element.classList.toggle('panel-skipped', !ok);
          if (ok !== applies) { applies = ok; onApplies?.(ok); }
        };
        panel = gated ? {
          setInstrument: (id) => { check(id); made.setInstrument(id); },
          dispose: () => { waitKind?.(); waitKind = undefined; made.dispose(); },
          ...(made.command ? { command: (name: string) => made.command!(name) } : {}),
        } : made;
        const built = panel;
        if (fixedId !== undefined) {
          deps.links.hold(key, fixedId);
          built.setInstrument(fixedId);
        } else follow(built);
        current = built;
        cleanup = () => { current = undefined; detach(); deps.links.hold(key, undefined); built.dispose(); };
      } catch (error) {
        // 面板建立時丟錯：建好了才出錯的（換成群組選的那一檔時丟錯）收掉，不留在連動群組裡；
        // 建到一半的東西模組沒機會收，只能寫出來請使用者重新載入。
        console.error('面板建立失敗', type, error);
        deps.links.hold(key, undefined);
        try { panel?.dispose(); } catch (e) { console.error('面板收不掉', type, e); }
        for (const h of widgetHosts) h.dispose();
        for (const h of layerHosts) h.dispose();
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
