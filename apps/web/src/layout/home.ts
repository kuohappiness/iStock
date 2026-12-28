// 今日走勢接到 K 線上之前在哪裡（snap.ts 用）：K 線換到不接的週期時放回那裡。從版面的 JSON（dockview 的 toJSON()）找，純計算，Node 的測試載得了。
// - 和別的面板疊成分頁：記那一組與第幾頁。
// - 自己一塊：記貼著哪一塊的哪一邊、多大。兩邊都不是單獨一塊（隔壁又分成好幾塊）時，在整個版面的頭尾就記那一邊；不然不記，放回左下那組分頁。
import { directLeaf, kids, outer } from './side.ts';
import type { DropDirection } from './drop.ts';

type Side = Exclude<DropDirection, 'within'>;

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
  beside?: { group: string; direction: Side; size: number };
  /** 自己一塊，在整個版面的最左、最右、最上或最下。 */
  edge?: { direction: Side; size: number };
}

const SIDES: readonly unknown[] = ['left', 'right', 'above', 'below'];
/** 存檔裡讀出來的：看不懂的當成沒記（放進左下那組分頁），不讓版面排到一半丟錯。 */
export function readHome(raw: unknown): SnapHome | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { id, group, index, shown, beside, edge } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !id) return undefined;
  const out: SnapHome = { id };
  if (typeof group === 'string') { out.group = group; out.index = Number.isInteger(index) && (index as number) >= 0 ? index as number : 0; }
  if (typeof shown === 'string') out.shown = shown;
  const placed = (x: unknown): { group?: unknown; direction: Side; size: number } | undefined => {
    const p = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
    return SIDES.includes(p.direction) && typeof p.size === 'number' && p.size > 0 ? { group: p.group, direction: p.direction as Side, size: p.size } : undefined;
  };
  const [b, e] = [placed(beside), placed(edge)];
  if (b && typeof b.group === 'string') out.beside = { group: b.group, direction: b.direction, size: b.size };
  if (e) out.edge = { direction: e.direction, size: e.size };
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

/** 自己一塊的那一組在哪裡：先看前面（左、上）那一塊，再看後面；都不是單獨一塊時，在整個版面的頭尾就記那一邊。 */
export function placeOf(dock: unknown, group: string): Pick<SnapHome, 'beside' | 'edge'> {
  const found = branchOf(dock, group);
  if (!found) return {};
  const { items, vertical, at } = found;
  const { size } = items[at]!;
  const [before, after] = [items[at - 1], items[at + 1]];
  if (before?.type === 'leaf') return { beside: { group: directLeaf(before)!, direction: vertical ? 'below' : 'right', size } };
  if (after?.type === 'leaf') return { beside: { group: directLeaf(after)!, direction: vertical ? 'above' : 'left', size } };
  if (outer(dock)?.root.data !== items || items.length < 2) return {};
  if (at === 0) return { edge: { direction: vertical ? 'above' : 'left', size } };
  return at === items.length - 1 ? { edge: { direction: vertical ? 'below' : 'right', size } } : {};
}

/** 照順序要設的大小；那一層的最後一塊吃剩下的，不列。底下沒有直接一塊的（例如 2×2）設不了，跳過，這時最後一塊也要設，那一欄才分得到對的大小。 */
export interface SetSize { group: string; size: number; vertical: boolean }
const setSizes = (items: GridNode[], vertical: boolean, sizeOf: (n: GridNode, i: number) => number): SetSize[] =>
  (items.slice(0, -1).every((n) => directLeaf(n) !== undefined) ? items.slice(0, -1) : items)
    .flatMap((n, i) => { const group = directLeaf(n); return group === undefined ? [] : [{ group, size: sizeOf(n, i), vertical }]; });

/**
 * 拿走自己一塊的那一組（before 是拿走之前的版面）：它的位置給隔壁（和 placeOf 同一塊：先前面、再後面，單獨一塊的優先），別的不變。
 * dockview 自己會把那一層分成一樣大，來回換幾次週期，使用者調過的大小就沒了。
 */
export function sizesGone(before: unknown, group: string): SetSize[] {
  const was = branchOf(before, group);
  if (!was) return [];
  const { items, at } = was;
  const near = [at - 1, at + 1].filter((i) => items[i]);
  const to = near.find((i) => items[i]!.type === 'leaf') ?? near[0];
  const rest = items.map((n, i) => ({ n, size: n.size + (i === to ? items[at]!.size : 0) })).filter((_, i) => i !== at);
  return setSizes(rest.map((x) => x.n), was.vertical, (_, i) => rest[i]!.size);
}

/** 放回去（before 是放回去之前的版面、after 是之後的）：它佔原本那麼大，從貼著的那一塊扣，別的和放回去之前一樣。next 是貼著的那一組，沒有就是放在整個版面的頭尾。 */
export function sizesBack(before: unknown, after: unknown, group: string, { direction, size }: { direction: Side; size: number }, next?: string): SetSize[] {
  const now = branchOf(after, group);
  if (!now) return [];
  const top = outer(before);
  const old = next !== undefined ? branchOf(before, next) : top && { items: kids(top.root), vertical: top.vertical };
  // 之前沒有這一層（只有兩塊，拿走一塊就併掉了）：兩塊分這一層的大小
  const same = old?.vertical === now.vertical && old.items.length === now.items.length - 1;
  if (!same && now.items.length !== 2) return [];
  const was = same ? old.items.map((n) => n.size) : [now.items.reduce((sum, n) => sum + n.size, 0)];
  const from = direction === 'right' || direction === 'below' ? now.at - 1 : now.at + 1;
  let k = 0;
  const sizes = now.items.map((_, i) => (i === now.at ? size : was[k++]! - (i === from ? size : 0)));
  return setSizes(now.items, now.vertical, (_, i) => sizes[i]!);
}

/**
 * 拿走、放回去的途中 dockview 會把外層分成一樣大，裡面的那幾層可能被壓窄過，外層設回去時回不來：每一層照之前的比例設回去。
 * before 是搬之前的版面，apply 設完一層要讓 now 讀到新的（從外層往裡，裡面那一層多大看外層）。多了、少了一塊的那一層由 sizesGone、sizesBack 設。
 */
export function restoreInner(before: unknown, now: () => unknown, apply: (sizes: SetSize[]) => void): void {
  const walk = (node: GridNode) => {
    if (node.type !== 'branch') return;
    const was = kids(node);
    const leaf = was.find((n) => n.type === 'leaf');
    const layer = leaf && branchOf(now(), directLeaf(leaf)!);
    if (layer?.items.length === was.length) {
      const sum = (items: GridNode[]) => items.reduce((total, n) => total + n.size, 0);
      const ratio = sum(layer.items) / sum(was);
      // 差不到 1 點的不動：來回換不會越差越多
      if (ratio > 0 && was.some((n, i) => Math.abs(layer.items[i]!.size - n.size * ratio) >= 1)) apply(setSizes(was, layer.vertical, (n) => n.size * ratio));
    }
    was.forEach(walk);
  };
  const root = (before as { grid?: { root?: GridNode } } | undefined)?.grid?.root;
  if (root) walk(root);
}
