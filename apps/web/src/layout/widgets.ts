// 小元件（自選股第 3 段，docs/tasks/watchlist-editing.md 3.1）：面板叫 PanelContext.widgets(slot, element) 留一塊位置，
// 這裡照說明書的 provides.widgets 找出提供給這個位置的小元件（例如自選股的 ☆），每個一塊、照模組的順序放進去。
// 面板不認得小元件的規則，只在換股票時叫 setInstrument；小元件的程式用到才載入（和面板一樣），載入失敗只少那一塊、面板照常。
import type { InstrumentId, Widget, WidgetContext, WidgetHost, WidgetSlot } from '@istock/sdk';
import type { AccountHub } from '../data/account.ts';
import { loadWidget, widgetTypes } from '../modules.ts';
import type { WidgetType } from '../modules.ts';

/** accountFor：帳務照模組各給一份（data/account.ts）。 */
export type WidgetDeps = Omit<WidgetContext<HTMLElement>, 'element' | 'account'> & Partial<AccountHub>;

export function mountWidgets(slot: WidgetSlot, element: HTMLElement, { accountFor, ...deps }: WidgetDeps, types: readonly WidgetType[] = widgetTypes, load = loadWidget): WidgetHost {
  let instrument: InstrumentId | undefined;
  let disposed = false;
  const built: { widget: Widget; box: HTMLElement }[] = [];
  /** 換股票時丟錯的小元件收掉（第一次換股票可能在載入好之後才來；獨立查核第 2 輪）。 */
  const drop = (entry: { widget: Widget; box: HTMLElement }) => {
    const i = built.indexOf(entry);
    if (i >= 0) built.splice(i, 1);
    try { entry.widget.dispose(); } catch (e) { console.error('小元件收不掉', e); }
    entry.box.remove();
  };
  for (const type of types.filter((t) => t.slot === slot)) {
    const box = document.createElement('span');
    box.className = 'widget';
    box.dataset.widget = `${type.module}/${type.id}`;
    element.append(box);
    load(type).then((factory) => {
      if (disposed) return;
      let widget: Widget | undefined;
      try {
        const account = accountFor?.(type.module);
        widget = factory({ ...deps, ...(account ? { account } : {}), element: box });
        if (instrument) widget.setInstrument(instrument);
        // 第一次換股票也成功了才算建好：之後換股票、關掉才會叫它（獨立查核第 1 輪）
        built.push({ widget, box });
      } catch (error) {
        console.error('小元件建立失敗', type.module, type.id, error);
        try { widget?.dispose(); } catch (e) { console.error('小元件收不掉', e); }
        box.remove();
      }
    }, (error: unknown) => {
      console.error('小元件載入失敗', type.module, type.id, error);
      box.remove();
    });
  }
  return {
    setInstrument(id) {
      instrument = id;
      for (const entry of [...built]) {
        try { entry.widget.setInstrument(id); } catch (error) { console.error('小元件換不了股票，收掉', error); drop(entry); }
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const { widget } of built.splice(0)) {
        try { widget.dispose(); } catch (error) { console.error('小元件收不掉', error); }
      }
      element.querySelectorAll(':scope > .widget').forEach((e) => e.remove());
    },
  };
}
