// 伺服器準備好一整包 K 線要多久（docs/tasks/linux-host.md 第 2 段的驗收：95% 在 150 毫秒內）。只記每一段時間有幾筆，不記是誰、看哪一檔。
// 從收到要求到整包可以送為止；送到手機的那一段看的是網路，不算。

/** 每一段的上限（毫秒），最後一段沒有上限。 */
export const BAR_TIME_EDGES = [5, 10, 20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 300, 500, 1000, 2000] as const;

export interface BarTimes {
  add(ms: number): void;
  /** 啟動到現在每一段各幾筆（比 BAR_TIME_EDGES 多一格：超過最大的）。 */
  counts(): number[];
}

export function createBarTimes(): BarTimes {
  const counts = new Array<number>(BAR_TIME_EDGES.length + 1).fill(0);
  return {
    add(ms) { counts[BAR_TIME_EDGES.filter((edge) => edge < ms).length]!++; },
    counts: () => [...counts],
  };
}

/** 95% 在幾毫秒內（那一段的上限）；超過最大的回 Infinity，一筆都沒有回 undefined。 */
export function within95(counts: readonly number[]): number | undefined {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (!total) return undefined;
  let seen = 0;
  return BAR_TIME_EDGES[counts.findIndex((n) => (seen += n) >= Math.ceil(total * 0.95))] ?? Infinity;
}
