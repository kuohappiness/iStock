// 圖層（畫線第 3 段，docs/tasks/drawing.md）：K 線圖建好圖面後叫 PanelContext.layers(surface)，這裡照說明書的 provides.layers
// 載入每個圖層提供者、交給它圖面（例如畫線模組）。K 線圖不認得圖層的內容；提供者的程式用到才載入（和面板一樣），
// 載入失敗、建立時丟錯只少那一層，圖照常。說明書的清單與載入由呼叫的人給（host.ts 給 modules.ts 的；測試給假的）。
import type { ChartSurface, DeviceData, LayerFactory, LayerHost, LayerProvider, SettingsAccess } from '@istock/sdk';

/** 錯誤只記種類：圖層（畫線）丟的錯誤訊息可能帶線的文字（規格 3.2）。 */
const kind = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/** 說明書裡的一個圖層（modules.ts 的 LayerType；這裡不引用 modules.ts，測試才能在 Node 跑）。 */
export interface LayerTypeInfo { id: string; title: string; module: string }

export interface LayerDeps {
  data: DeviceData;
  /** 模組自己的跟著人走的設定（照模組 id 分開）。 */
  settingsFor(module: string): SettingsAccess;
  layout: 'phone' | 'desktop';
  key: string;
}

export function mountLayers<Element, Context>(
  surface: ChartSurface<Element, Context>, deps: LayerDeps, types: readonly LayerTypeInfo[],
  load: (type: LayerTypeInfo) => Promise<LayerFactory<Element, Context>>,
): LayerHost {
  let disposed = false;
  const built: LayerProvider[] = [];
  for (const type of types) {
    load(type).then((factory) => {
      if (disposed) return;
      // 記下這個提供者登記的層：建到一半丟錯時當場拿掉，不留下還在畫、還在搶滑鼠的半套
      const removers: (() => void)[] = [];
      // 只記建的那一段：建好以後提供者自己加減的層由它自己管，不在這裡一直抓著
      let building = true;
      const own: ChartSurface<Element, Context> = {
        ...surface,
        addLayer: (layer, z) => { const remove = surface.addLayer(layer, z); if (building) removers.push(remove); return remove; },
        data: () => surface.data(),
        view: () => surface.view(),
        requestDraw: () => surface.requestDraw(),
      };
      try {
        built.push(factory({
          surface: own,
          data: deps.data, settings: deps.settingsFor(type.module), layout: deps.layout, key: deps.key,
        }));
        building = false;
        removers.length = 0;
      } catch (error) {
        building = false;
        for (const remove of removers.splice(0)) remove();
        console.error('圖層建立失敗', type.module, type.id, kind(error));
      }
    }, (error: unknown) => {
      console.error('圖層載入失敗', type.module, type.id, kind(error));
    });
  }
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const provider of built.splice(0)) {
        try { provider.dispose(); } catch (error) { console.error('圖層收不掉', kind(error)); }
      }
    },
  };
}
