// 圖面的橫軸（畫線第 3 段）：圖層用的「第幾根」（slot，和 @istock/model/drawing 的 slotView 一樣：第 i 根的中心是 i）
// ↔ Lightweight Charts 的邏輯座標（logical）。平常兩個一樣；兩張 K 線同步時圖上有別檔的時間的空格（sync.ts 的 pad），
// 自己的第 i 根在圖上是第 logicals[i] 格。
// - 一根裡面照比例：第 i 根的 [i − 0.5, i + 0.5) 對到 [logicals[i] − 0.5, logicals[i] + 0.5)。
// - 兩根之間的空格（別檔有、這一檔沒有的時間）縮成一點：slot 的 i + 0.5（slotView 把沒有 K 棒的時間放在那裡）對到下一根的左緣。
// - 已載入的以前、以後照一格一根往外排。
// 純計算，不碰圖表，測試在 Node 跑。

export interface SlotMap {
  toLogical(slot: number): number;
  toSlot(logical: number): number;
}

const IDENTITY: SlotMap = { toLogical: (s) => s, toSlot: (l) => l };

/** logicals：自己第 i 根在圖上的邏輯座標（照順序、遞增的整數）；沒有空格時給 undefined。 */
export function slotMap(logicals: ArrayLike<number> | undefined): SlotMap {
  if (!logicals || logicals.length === 0) return IDENTITY;
  const n = logicals.length;
  const at = (i: number) => logicals[i]!;
  // 沒有空格（logicals[i] 都是 i）時照一對一
  if (at(0) === 0 && at(n - 1) === n - 1) return IDENTITY;
  return {
    toLogical(s) {
      const index = Math.floor(s + 0.5);
      if (index < 0) return at(0) + s;
      if (index > n - 1) return at(n - 1) + (s - (n - 1));
      return at(index) + (s - index);
    },
    toSlot(l) {
      // 最後一根左緣 ≤ l 的
      let a = 0;
      let b = n;
      while (a < b) {
        const mid = (a + b) >> 1;
        if (at(mid) - 0.5 <= l) a = mid + 1;
        else b = mid;
      }
      const k = a - 1;
      if (k < 0) return l - at(0);
      if (k === n - 1 || l < at(k) + 0.5) return k + (l - at(k));
      return k + 0.5;
    },
  };
}
