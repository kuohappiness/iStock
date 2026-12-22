// 拖離 K 線的今日走勢落在一塊的哪裡（snap.ts 用；docs/tasks/desktop-layout.md 第 6 段）。純計算，Node 的測試載得了。
/** 離邊緣多近（比例）是並排，中間是疊成分頁（和 dockview 一樣）。 */
const EDGE = 0.2;

export type DropDirection = 'left' | 'right' | 'above' | 'below' | 'within';
export interface Rect { left: number; top: number; right: number; bottom: number }
export const contains = (r: Rect, x: number, y: number): boolean => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

/** 拖離時放在一塊的哪裡：靠哪一邊就並排在哪一邊，中間與分頁列（最上面 header 高）是疊成分頁。 */
export function dropDirection(r: Rect, x: number, y: number, header: number): DropDirection {
  if (y < r.top + header) return 'within';
  const top = r.top + header;
  const w = Math.max(1, r.right - r.left), h = Math.max(1, r.bottom - top);
  const sides: [DropDirection, number][] = [['left', (x - r.left) / w], ['right', (r.right - x) / w], ['above', (y - top) / h], ['below', (r.bottom - y) / h]];
  const [side, distance] = sides.reduce((a, b) => (b[1] < a[1] ? b : a));
  return distance < EDGE ? side : 'within';
}
/** 落點亮的那一塊：並排是那一半，疊成分頁是整塊。 */
export function dropRect(r: Rect, direction: DropDirection): Rect {
  const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
  if (direction === 'left') return { ...r, right: x };
  if (direction === 'right') return { ...r, left: x };
  if (direction === 'above') return { ...r, bottom: y };
  if (direction === 'below') return { ...r, top: y };
  return r;
}
