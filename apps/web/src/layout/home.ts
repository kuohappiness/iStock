// 今日走勢接到 K 線上之前在哪裡（snap.ts 用）：K 線換到不接的週期時放回那裡。從版面的 JSON（dockview 的 toJSON()）找，純計算，Node 的測試載得了。
// - 和別的面板疊成分頁：記那一組與第幾頁。
// - 自己一塊：記貼著哪一塊的哪一邊、多大。兩邊都不是單獨一塊（隔壁又分成好幾塊）時不記，放回左下那組分頁。
import { directLeaf, kids } from './side.ts';
import type { DropDirection } from './drop.ts';

/** 存在 K 線面板的參數裡（snapHome）。 */
export interface SnapHome {
  /** 原本那一塊的代號：放回去時沿用。 */
  id: string;
  /** 疊成分頁：哪一組、第幾頁。 */
  group?: string;
  index?: number;
  /** 拿走的時候正看著它，那一組換看的是這一頁：放回去時還在看這一頁才換回來，使用者自己點了別頁就不動。 */
  shown?: string;
  /** 自己一塊：貼著哪一組、在它的哪一邊、那個方向多大。 */
  beside?: { group: string; direction: Exclude<DropDirection, 'within'>; size: number };
}

const SIDES: readonly unknown[] = ['left', 'right', 'above', 'below'];
/** 存檔裡讀出來的：看不懂的當成沒記（放進左下那組分頁），不讓版面排到一半丟錯。 */
export function readHome(raw: unknown): SnapHome | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { id, group, index, shown, beside } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !id) return undefined;
  const out: SnapHome = { id };
  if (typeof group === 'string') { out.group = group; out.index = Number.isInteger(index) && (index as number) >= 0 ? index as number : 0; }
  if (typeof shown === 'string') out.shown = shown;
  const b = (typeof beside === 'object' && beside !== null ? beside : {}) as Record<string, unknown>;
  if (typeof b.group === 'string' && SIDES.includes(b.direction) && typeof b.size === 'number' && b.size > 0) out.beside = { group: b.group, direction: b.direction as 'left', size: b.size };
  return out;
}

type GridNode = Parameters<typeof kids>[0];
interface Branch { items: GridNode[]; vertical: boolean }

/** 直接放著這一組的那一層，與它是第幾個。 */
function branchOf(dock: unknown, group: string): (Branch & { at: number }) | undefined {
  const grid = (dock as { grid?: { root?: GridNode; orientation?: string } } | undefined)?.grid;
  const walk = (node: GridNode | undefined, vertical: boolean): (Branch & { at: number }) | undefined => {
    if (node?.type !== 'branch') return undefined;
    const items = kids(node);
    const at = items.findIndex((n) => n.type === 'leaf' && directLeaf(n) === group);
    if (at >= 0) return { items, vertical, at };
    for (const n of items) { const found = walk(n, !vertical); if (found) return found; }
    return undefined;
  };
  return walk(grid?.root, grid?.orientation === 'VERTICAL');
}

/** 自己一塊的那一組貼著誰；先看前面（左、上）那一塊，再看後面。 */
export function besideOf(dock: unknown, group: string): SnapHome['beside'] {
  const found = branchOf(dock, group);
  if (!found) return undefined;
  const { items, vertical, at } = found;
  const { size } = items[at]!;
  const [before, after] = [items[at - 1], items[at + 1]];
  if (before?.type === 'leaf') return { group: directLeaf(before)!, direction: vertical ? 'below' : 'right', size };
  if (after?.type === 'leaf') return { group: directLeaf(after)!, direction: vertical ? 'above' : 'left', size };
  return undefined;
}

/** 照順序要設的大小；那一層的最後一塊吃剩下的，不列。裡面沒有直接一塊的（又分成好幾塊）設不了，跳過。 */
export interface SetSize { group: string; size: number; vertical: boolean }
const setSizes = (items: GridNode[], vertical: boolean, sizeOf: (n: GridNode) => number): SetSize[] =>
  items.slice(0, -1).flatMap((n) => { const group = directLeaf(n); return group === undefined ? [] : [{ group, size: sizeOf(n), vertical }]; });
const isLeaf = (n: GridNode, group: string) => n.type === 'leaf' && directLeaf(n) === group;

/**
 * 拿走自己一塊的那一組（before 是拿走之前的版面）：它的位置給貼著的那一塊，別的不變。dockview 自己會把那一層分成一樣大，
 * 來回換幾次週期，使用者調過的大小就沒了。
 */
export function sizesGone(before: unknown, group: string, beside: NonNullable<SnapHome['beside']>): SetSize[] {
  const was = branchOf(before, group);
  if (!was) return [];
  const rest = was.items.filter((_, i) => i !== was.at);
  return setSizes(rest, was.vertical, (n) => n.size + (isLeaf(n, beside.group) ? was.items[was.at]!.size : 0));
}

/** 放回去（before 是放回去之前的版面、after 是之後的）：它佔原本那麼大，從貼著的那一塊扣，別的和放回去之前一樣。 */
export function sizesBack(before: unknown, after: unknown, group: string, beside: NonNullable<SnapHome['beside']>): SetSize[] {
  const now = branchOf(after, group);
  if (!now) return [];
  const old = branchOf(before, beside.group);
  // 之前沒有這一層（只有兩塊，拿走一塊就併掉了）：兩塊分這一層的大小
  const was = old?.vertical === now.vertical ? old.items.map((n) => n.size) : [now.items.reduce((sum, n) => sum + n.size, 0)];
  let k = 0;
  const sizes = new Map(now.items.map((n, i) => (i === now.at ? [n, beside.size] : [n, was[k++]! - (isLeaf(n, beside.group) ? beside.size : 0)])));
  return setSizes(now.items, now.vertical, (n) => sizes.get(n)!);
}
