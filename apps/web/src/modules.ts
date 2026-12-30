// 模組的收集與載入（docs/tasks/skeleton.md 5a 第 1 點、草案 6.2）：打包時收集每個模組的說明書（manifest.json，一起打進主程式），
// 程式照 activation 用 import() 載入：面板在使用者打開它時、運算模組在第一次用到時。沒打開的面板不下載、也不執行（5-12）。
// 模組的樣式（src/style.css，有的話）跟著程式一起載入；模組的程式本身不引用 CSS（Node 的說明書檢查要載得了進入點）。
import type { GroupProviderFactory, IndicatorFunction, IndicatorInfo, LayerFactory, PageFactory, PanelFactory, WidgetFactory, WidgetSlot } from '@istock/sdk';
import { collectThemes } from './appearance.ts';
import { accountReaders } from './data/account.ts';
import type { ThemeDef } from './appearance.ts';

interface ManifestJson {
  id: string;
  name: string;
  runsOn: string[];
  activation: string[];
  permissions?: string[];
  provides: {
    panels?: { id: string; title: string; tab?: string; linkable: boolean; devices: ('desktop' | 'tablet' | 'phone')[]; hideFor?: string[] }[];
    pages?: { id: string; title: string; devices: ('desktop' | 'tablet' | 'phone')[]; hidden?: boolean }[];
    widgets?: { id: string; title: string; slot: WidgetSlot }[];
    groups?: { id: string; title: string; panel?: string; private?: boolean }[];
    layers?: { id: string; title: string }[];
    indicators?: (Omit<IndicatorInfo, 'module' | 'short' | 'defaults'> & { short?: string; defaults?: IndicatorInfo['defaults'] })[];
    themes?: { id: string; title: string; scheme: 'dark' | 'light'; tokens: Record<string, string> }[];
  };
  entry: { device?: string };
}

const manifests = import.meta.glob<ManifestJson>('../../../modules/*/manifest.json', { eager: true, import: 'default' });
const entries = import.meta.glob<Record<string, unknown>>('../../../modules/*/src/index.ts');
const styles = import.meta.glob('../../../modules/*/src/style.css');

export interface PanelType {
  /** 面板的種類（說明書裡的面板 id，例如 kline）。 */
  id: string;
  title: string;
  /** 疊在分頁裡時標籤上的短名字（說明書的 tab；沒寫是 undefined，用 title）。 */
  tab?: string;
  linkable: boolean;
  devices: readonly string[];
  /** 選到這幾種商品時版面不顯示這個面板（說明書的 hideFor，例如五檔遇到指數；D-011）。 */
  hideFor?: readonly string[];
  module: string;
}

interface Loaded { dir: string; manifest: ManifestJson }

const modules: Loaded[] = Object.entries(manifests).map(([path, manifest]) => ({ dir: path.slice(0, -'/manifest.json'.length), manifest }));

export const panelTypes: readonly PanelType[] = modules.flatMap(({ manifest }) =>
  manifest.runsOn.includes('device') ? (manifest.provides.panels ?? []).map((p) => ({ ...p, module: manifest.id })) : []);

/** 這個模組拿得到帳務嗎（說明書的 permissions 寫了 account.read；data/account.ts）。 */
export const readsAccount = accountReaders(modules.map(({ manifest }) => manifest));

/** 小元件（自選股第 3 段）：模組交給別的面板放的一小塊畫面；面板留位置（slot），主程式照這裡放。 */
export interface WidgetType { id: string; title: string; slot: WidgetSlot; module: string }

export const widgetTypes: readonly WidgetType[] = modules.flatMap(({ manifest }) =>
  manifest.runsOn.includes('device') ? (manifest.provides.widgets ?? []).map((w) => ({ ...w, module: manifest.id })) : []);

/** 整頁（交易分析第 4 段）：和看盤並排的一頁；頂端一行照這裡列入口（ui/App.svelte），內容由 layout/page.ts 放。 */
export interface PageType { id: string; title: string; devices: readonly string[]; /** 手機快捷列那一格的字。 */ tab?: string; hidden?: boolean; module: string }

export const pageTypes: readonly PageType[] = modules.flatMap(({ manifest }) =>
  manifest.runsOn.includes('device') ? (manifest.provides.pages ?? []).map((p) => ({ ...p, module: manifest.id })) : []);

/** 自動群組（自選股第 5 段）：模組提供的唯讀群組；主程式開 App 時照這裡建好提供者（apps/web/src/data/auto-groups.ts）。 */
export interface GroupType { id: string; title: string; module: string; panel?: string; private?: boolean }

export const groupTypes: readonly GroupType[] = modules.flatMap(({ manifest }) =>
  manifest.runsOn.includes('device') ? (manifest.provides.groups ?? []).map((g) => ({ ...g, module: manifest.id })) : []);

/** 圖層（畫線第 3 段）：模組畫在 K 線圖上的一層；K 線圖給圖面，主程式照這裡掛上（apps/web/src/layout/layers.ts）。 */
export interface LayerType { id: string; title: string; module: string }

export const layerTypes: readonly LayerType[] = modules.flatMap(({ manifest }) =>
  manifest.runsOn.includes('device') ? (manifest.provides.layers ?? []).map((l) => ({ ...l, module: manifest.id })) : []);

/** 裝置上能用的指標（docs/tasks/ma-lines.md 3.1）：照說明書，模組的順序；K 線圖照這個列出能疊的線。 */
export const indicatorList: readonly IndicatorInfo[] = modules.flatMap(({ manifest }) =>
  manifest.runsOn.includes('device') ? (manifest.provides.indicators ?? []).map((x) => ({
    id: x.id, title: x.title, short: x.short ?? x.title, module: manifest.id, params: x.params, outputs: x.outputs, warmup: x.warmup, defaults: x.defaults ?? [],
  })) : []);

/** 模組提供的主題（第一批第 5 段第 4 點）：純資料，說明書打包時就在主程式裡，開機套主題不必等下載。 */
export const themeList: readonly ThemeDef[] = collectThemes(modules.map((m) => m.manifest), (v) => typeof CSS === 'undefined' || CSS.supports('color', v));

const entryOf = (m: Loaded) => {
  const rel = (m.manifest.entry.device ?? '').replace(/^\.\//, '');
  return entries[`${m.dir}/${rel}`];
};

const cache = new Map<string, Promise<Record<string, unknown>>>();
function load(m: Loaded): Promise<Record<string, unknown>> {
  let p = cache.get(m.manifest.id);
  if (!p) {
    const entry = entryOf(m);
    if (!entry) return Promise.reject(new Error(`${m.manifest.id} 沒有裝置的進入點`));
    const style = styles[`${m.dir}/src/style.css`];
    p = Promise.all([entry(), style ? style() : undefined]).then(([exports]) => exports);
    cache.set(m.manifest.id, p);
  }
  return p;
}

/** 只載入幾個模組的樣式、不執行程式（設定頁的外觀預覽借用面板的樣式，預覽和真的面板才不會長得不一樣）。 */
export async function loadStyles(ids: readonly string[]): Promise<void> {
  await Promise.all(modules.filter((m) => ids.includes(m.manifest.id)).map((m) => styles[`${m.dir}/src/style.css`]?.()));
}

export async function loadPanel(panelId: string): Promise<PanelFactory<HTMLElement>> {
  const m = modules.find((x) => x.manifest.activation.includes(`panel:${panelId}`));
  if (!m) throw new Error(`沒有提供 ${panelId} 面板的模組`);
  const exports = await load(m);
  const factory = (exports.panels as Record<string, PanelFactory<HTMLElement>> | undefined)?.[panelId];
  if (!factory) throw new Error(`${m.manifest.id} 沒有匯出 ${panelId}`);
  return factory;
}

export async function loadPage(page: PageType): Promise<PageFactory<HTMLElement>> {
  const m = modules.find((x) => x.manifest.id === page.module && x.manifest.activation.includes(`page:${page.id}`));
  if (!m) throw new Error(`${page.module} 的說明書沒有 page:${page.id}`);
  const exports = await load(m);
  const factory = (exports.pages as Record<string, PageFactory<HTMLElement>> | undefined)?.[page.id];
  if (typeof factory !== 'function') throw new Error(`${m.manifest.id} 沒有匯出 ${page.id}（要是函式）`);
  return factory;
}

export async function loadWidget(widget: WidgetType): Promise<WidgetFactory<HTMLElement>> {
  const m = modules.find((x) => x.manifest.id === widget.module && x.manifest.activation.includes(`widget:${widget.id}`));
  if (!m) throw new Error(`${widget.module} 的說明書沒有 widget:${widget.id}`);
  const exports = await load(m);
  const factory = (exports.widgets as Record<string, WidgetFactory<HTMLElement>> | undefined)?.[widget.id];
  if (!factory) throw new Error(`${m.manifest.id} 沒有匯出 ${widget.id}`);
  return factory;
}

export async function loadGroup(group: GroupType): Promise<GroupProviderFactory> {
  const m = modules.find((x) => x.manifest.id === group.module && x.manifest.activation.includes(`group:${group.id}`));
  if (!m) throw new Error(`${group.module} 的說明書沒有 group:${group.id}`);
  const exports = await load(m);
  const factory = (exports.groups as Record<string, GroupProviderFactory> | undefined)?.[group.id];
  if (typeof factory !== 'function') throw new Error(`${m.manifest.id} 沒有匯出 ${group.id}（要是函式）`);
  return factory;
}

export async function loadLayer(layer: LayerType): Promise<LayerFactory<HTMLElement, CanvasRenderingContext2D>> {
  const m = modules.find((x) => x.manifest.id === layer.module && x.manifest.activation.includes(`layer:${layer.id}`));
  if (!m) throw new Error(`${layer.module} 的說明書沒有 layer:${layer.id}`);
  const exports = await load(m);
  const factory = (exports.layers as Record<string, LayerFactory<HTMLElement, CanvasRenderingContext2D>> | undefined)?.[layer.id];
  if (typeof factory !== 'function') throw new Error(`${m.manifest.id} 沒有匯出 ${layer.id}（要是函式）`);
  return factory;
}

export async function loadIndicator(id: string): Promise<IndicatorFunction> {
  const m = modules.find((x) => x.manifest.activation.includes(`indicator:${id}`) && x.manifest.runsOn.includes('device'));
  if (!m) throw new Error(`沒有提供 ${id} 指標的模組`);
  const exports = await load(m);
  const fn = (exports.indicators as Record<string, IndicatorFunction> | undefined)?.[id];
  if (!fn) throw new Error(`${m.manifest.id} 沒有匯出 ${id}`);
  return fn;
}
