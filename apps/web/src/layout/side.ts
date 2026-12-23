// 版面裡可以收起來、用把手調大小的那一塊（docs/tasks/desktop-layout.md 第 7 段）：橫放是左欄，直放是 K 線下方那一列。
// 從版面的 JSON（dockview 的 toJSON()）找：最外一層裡、貼著邊、裡面沒有 K 線的那一塊。只看排列，不認得別的面板；純計算，Node 也載得了。
type GridNode = { type: 'leaf' | 'branch'; data: unknown; size: number };
type Dock = { grid?: { root?: GridNode; orientation?: string }; panels?: Record<string, { contentComponent?: string }> };

export interface Side {
  /** x：左右排（調寬度）；y：上下排（調高度）。 */
  axis: 'x' | 'y';
  /** 在最左（上）還是最右（下）。 */
  at: 'start' | 'end';
  /** 現在的寬度或高度（像素）。 */
  size: number;
  /** 調大小時對這一塊 setSize（直接在那一層底下的一塊，見 desktop.ts 的 directLeaf）。 */
  leaf: string;
  /** 那一塊裡全部的組（收起來時不給點、不給鍵盤走到）。 */
  groups: string[];
}

export const kids = (n: GridNode) => n.data as GridNode[];
const leafId = (n: GridNode) => (n.data as { id: string }).id;
/**
 * 要設大小的那一塊，一定要「直接」在那一層底下（對一塊 setSize 改的是它在自己那一層的大小）：
 * 那一層本身是一塊就用它，不然用它底下任一個直接的一塊；都沒有就不設（第 3 段第 2 輪查核 N2）。
 */
export const directLeaf = (n: GridNode): string | undefined => {
  if (n.type === 'leaf') return leafId(n);
  const leaf = kids(n).find((c) => c.type === 'leaf');
  return leaf && leafId(leaf);
};
const leaves = (n: GridNode): GridNode[] => (n.type === 'leaf' ? [n] : kids(n).flatMap(leaves));

/** 最外一層（只有一個孩子的外層往裡走，每走一層方向換一次）。 */
export function outer(dock: unknown): { root: GridNode; vertical: boolean } | undefined {
  const grid = (dock as Dock | undefined)?.grid;
  let root = grid?.root;
  let vertical = grid?.orientation === 'VERTICAL';
  while (root?.type === 'branch' && kids(root).length === 1 && kids(root)[0]!.type === 'branch') {
    root = kids(root)[0];
    vertical = !vertical;
  }
  return root?.type === 'branch' ? { root, vertical } : undefined;
}

/** main 是主要的那一種面板（K 線）。找不到（沒有 K 線、每一塊都有 K 線、排得太特別）回 undefined：不出現把手、不能收。 */
export function findSide(dock: unknown, main: string): Side | undefined {
  try {
    const top = outer(dock);
    if (!top) return undefined;
    const panels = (dock as Dock).panels ?? {};
    const hasMain = (n: GridNode) => leaves(n).some((l) => ((l.data as { views?: string[] }).views ?? []).some((v) => panels[v]?.contentComponent === main));
    const parts = kids(top.root);
    if (parts.length < 2 || !parts.some(hasMain)) return undefined;
    // 左右排先看左邊、上下排先看下面（預設的位置）
    const order: ('start' | 'end')[] = top.vertical ? ['end', 'start'] : ['start', 'end'];
    for (const at of order) {
      const part = at === 'start' ? parts[0]! : parts.at(-1)!;
      const leaf = hasMain(part) ? undefined : directLeaf(part);
      if (leaf !== undefined) return { axis: top.vertical ? 'y' : 'x', at, size: part.size, leaf, groups: leaves(part).map(leafId) };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 橫放左欄的預設寬度（草稿 P08：1180 寬時 236），小的 iPad 窄一點、大的寬一點。 */
export const touchSideWidth = (width: number): number => Math.max(220, Math.min(256, Math.round((width * 236) / 1180)));
/** 直放下方那一塊的預設高度：看盤區高度的四成（草稿 P08：1180 高、頂端一行 43 時 470）。 */
export const touchBottomHeight = (height: number): number => Math.round((height * 470) / 1137);
/** 直放下方右邊那組分頁的預設寬度（草稿 P08：820 寬時自選股 430、分頁 390）。 */
export const touchTabsWidth = (width: number): number => Math.round((width * 390) / 820);

/** 💡 用手指拖把手的上下限：左欄 200 px 到四成寬；下方 160 px（自選股橫式那一列也放得下）到六成高。 */
export function clampSide(axis: 'x' | 'y', size: number, total: number): number {
  const [min, most] = axis === 'x' ? [200, 0.4] : [160, 0.6];
  return Math.max(min, Math.min(Math.round(total * most), Math.round(size)));
}
