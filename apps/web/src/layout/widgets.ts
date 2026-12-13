// 小元件（自選股第 3 段，docs/tasks/watchlist-editing.md 3.1）：面板叫 PanelContext.widgets(slot, element) 留一塊位置，
// 這裡照說明書的 provides.widgets 找出提供給這個位置的小元件（例如自選股的 ☆），每個一塊、照模組的順序放進去。
// 面板不認得小元件的規則，只在換股票時叫 setInstrument；小元件的程式用到才載入（和面板一樣），載入失敗只少那一塊、面板照常。
import type { InstrumentId, Widget, WidgetContext, WidgetHost, WidgetSlot } from '@istock/sdk';
import { loadWidget, widgetTypes } from '../modules.ts';
import type { WidgetType } from '../modules.ts';

export type WidgetDeps = Omit<WidgetContext<HTMLElement>, 'element'>;

export function mountWidgets(slot: WidgetSlot, element: HTMLElement, deps: WidgetDeps, types: readonly WidgetType[] = widgetTypes, load = loadWidget): WidgetHost {
  let instrument: InstrumentId | undefined;
  let disposed = false;
  const built: Widget[] = [];
  for (const type of types.filter((t) => t.slot === slot)) {
    const box = document.createElement('span');
    box.className = 'widget';
    box.dataset.widget = `${type.module}/${type.id}`;
    element.append(box);
    load(type).then((factory) => {
      if (disposed) return;
      try {
        const widget = factory({ ...deps, element: box });
        built.push(widget);
        if (instrument) widget.setInstrument(instrument);
      } catch (error) {
        console.error('小元件建立失敗', type.module, type.id, error);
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
      for (const w of built) {
        try { w.setInstrument(id); } catch (error) { console.error('小元件換不了股票', error); }
      }
    },
    dispose() {
      disposed = true;
      for (const w of built.splice(0)) {
        try { w.dispose(); } catch (error) { console.error('小元件收不掉', error); }
      }
      element.querySelectorAll(':scope > .widget').forEach((e) => e.remove());
    },
  };
}
