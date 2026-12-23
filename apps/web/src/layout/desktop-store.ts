// 電腦版版面的存檔格式（docs/tasks/desktop-layout.md 第 1 段第 6 點、〈3.2〉）：存在這台裝置的 localStorage，
// 外面包一層帶格式版本的物件 { v, dock }，dock 是 dockview 的 toJSON()。
// - 骨架版存的（沒有版本欄、直接是 dockview 的 JSON，含連動群組 B）與讀不懂的：換成新的預設版面一次，存成新格式。
// - 比這一版新的格式（新版用過、又退回這一版）：這次用預設版面，但不覆蓋那一份，回到新版時還在。
// - 兩套排法（第 3 段第 3 點）：自選股直式（tall，預設）與橫式（wide）各一套。shape 是現在用的那一套（tall 不寫），
//   other 是另一套上一次的樣子（換回去時用；沒換過就不寫）。讀不懂的 other 丟掉（換過去時用那一套的預設）。
// - 第 3 版（電腦版樣式修正，草稿 P10）：左下那組分頁加「分價」、逐筆照設定出現。第 2 版的照讀（from: 2），
//   讀進來後由 desktop.ts 補上分價；iPad 第一次就直著打開時，橫放那一份還沒讀進來就要一起存成第 3 版，from 留在存檔裡，轉成橫放時再補；另一套的樣子（other）丟掉，換過去時用那一套的預設（新的預設就有分價）。
// - iPad 直放（第 7 段）另外記一份：portrait，裡面和外層一樣是 dock、shape、other、folded。外層的那一份是電腦與 iPad 橫放。
//   兩份各記各的，轉向不會互相蓋掉。folded 是收起了左欄（直放是下方那一塊），存的寬度、高度還是打開時的。
//   touch 是外層那一份已經換過 iPad 橫放的左欄預設寬度（只換一次）。
//   都是多加的欄位、版本沒升：第 6 段以前的版本照讀外層那一份，不認得的不看（它存檔時會丟掉直放的那一份）。
//   只開過直放的 iPad 沒有外層的 dock：舊版讀不到，用它自己的預設。
// 鎖定與否不存：每次打開都是鎖定的。
export const LAYOUT_STORE = 'istock.layout.desktop';
export const LAYOUT_VERSION = 3;
/** 還讀得懂的最舊一版（比它舊的換成預設版面）。 */
const OLDEST = 2;

/** 版面放得下的那一種形狀（和 @istock/sdk 的 PanelShape 一樣）。 */
export type Shape = 'tall' | 'wide';
export const SHAPES: readonly Shape[] = ['tall', 'wide'];
/** 每一套排法上一次的樣子（dockview 的 toJSON()）。 */
export type OtherLayouts = Partial<Record<Shape, object>>;

/** 一個方向存的樣子（iPad 直放一份；電腦與 iPad 橫放一份）。shape 沒寫是 tall；from 是還沒補分價的舊版號（只有橫放那一份會有）。 */
export interface SavedLayout { dock: object; shape?: Shape; other?: OtherLayouts; folded?: boolean; from?: number }

export type StoredLayout =
  | { kind: 'none' }
  | { kind: 'current'; dock: object; shape?: Shape; other?: OtherLayouts; folded?: boolean; from?: number; touch?: boolean; portrait?: SavedLayout }
  /** 只存過直放（iPad 第一次就是直著打開）：橫放用預設。 */
  | { kind: 'portrait'; portrait: SavedLayout }
  | { kind: 'old' }
  | { kind: 'newer' };

export function readLayout(raw: string | null): StoredLayout {
  if (raw === null) return { kind: 'none' };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { kind: 'old' }; }
  if (typeof parsed !== 'object' || parsed === null) return { kind: 'old' };
  const { v } = parsed as { v?: unknown };
  if (typeof v !== 'number' || !Number.isInteger(v) || v < OLDEST) return { kind: 'old' };
  if (v > LAYOUT_VERSION) return { kind: 'newer' };
  const portrait = v === LAYOUT_VERSION ? readOne((parsed as { portrait?: unknown }).portrait) : undefined;
  const main = readOne(parsed, v === LAYOUT_VERSION);
  if (!main) return portrait ? { kind: 'portrait', portrait } : { kind: 'old' };
  const out: StoredLayout = { kind: 'current', ...main };
  if (v < LAYOUT_VERSION) { out.from = v; return out; }
  const { from } = parsed as { from?: unknown };
  if (typeof from === 'number' && Number.isInteger(from) && from >= OLDEST && from < LAYOUT_VERSION) out.from = from;
  if ((parsed as { touch?: unknown }).touch === true) out.touch = true;
  if (portrait) out.portrait = portrait;
  return out;
}

/** 一個方向的那一份；dock 不是物件的不算。第 2 版的 other、folded 不讀（rest 是 false）。 */
function readOne(x: unknown, rest = true): SavedLayout | undefined {
  if (!isObject(x) || !isObject(x.dock)) return undefined;
  const out: SavedLayout = { dock: x.dock };
  if (x.shape === 'wide') out.shape = 'wide';
  if (!rest) return out;
  if (x.folded === true) out.folded = true;
  if (isObject(x.other)) {
    const kept: OtherLayouts = {};
    for (const s of SHAPES) { const o = x.other[s]; if (s !== (out.shape ?? 'tall') && isObject(o)) kept[s] = o; }
    if (Object.keys(kept).length) out.other = kept;
  }
  return out;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** shape 是 tall、other 是空的、沒收起來就不寫（和只有一套排法時的格式一樣）。 */
function writeOne({ dock, shape = 'tall', other = {}, folded, from }: SavedLayout): object {
  const kept = Object.fromEntries(SHAPES.filter((s) => s !== shape && other[s]).map((s) => [s, other[s]]));
  return { dock, ...(shape === 'tall' ? {} : { shape }), ...(Object.keys(kept).length ? { other: kept } : {}), ...(folded ? { folded: true } : {}), ...(from === undefined ? {} : { from }) };
}

/** main 是電腦與 iPad 橫放那一份、portrait 是 iPad 直放那一份；至少有一份。 */
export function writeLayout(main: SavedLayout | undefined, portrait?: SavedLayout, touch = false): string {
  return JSON.stringify({ v: LAYOUT_VERSION, ...(main ? writeOne(main) : {}), ...(touch ? { touch: true } : {}), ...(portrait ? { portrait: writeOne(portrait) } : {}) });
}

/** 預設左欄的寬度：1536 寬時 256 px，畫面窄的照比例縮，最窄 200（iPad 另外算：side.ts 的 touchSideWidth）。 */
export function defaultSideWidth(width: number): number {
  return Math.max(200, Math.min(256, Math.round((width * 256) / 1536)));
}

/**
 * 暫時換頁不進存檔（大盤指數第 3 段）：選到指數時藏起五檔、分價、逐筆，那一組正在看的會暫時改看別頁；存檔時照組（dockview 的
 * group id → 原本看的面板）把 activeView 改回原本那一頁，換回股票、重新整理都回到原本的。那一頁不在那一組時不動。不改傳進來的物件。
 */
export function withActiveViews(dock: object, active: ReadonlyMap<string, string>): object {
  if (active.size === 0) return dock;
  type Node = { type?: unknown; data?: unknown };
  const walk = (node: unknown): unknown => {
    if (!isObject(node)) return node;
    const n = node as Node;
    if (n.type === 'branch' && Array.isArray(n.data)) return { ...node, data: n.data.map(walk) };
    if (n.type === 'leaf' && isObject(n.data)) {
      const { id, views } = n.data as { id?: unknown; views?: unknown };
      const want = typeof id === 'string' ? active.get(id) : undefined;
      if (want !== undefined && Array.isArray(views) && views.includes(want)) return { ...node, data: { ...n.data, activeView: want } };
    }
    return node;
  };
  const grid = (dock as { grid?: unknown }).grid;
  if (!isObject(grid) || !isObject(grid.root)) return dock;
  return { ...dock, grid: { ...grid, root: walk(grid.root) } };
}
