// 量效能用（畫線第 4 段 DR-4-1，apps/web/e2e/drawing-perf.ts）：畫線那一層每一格花多久。只記時間與條數，不記線的內容。
// 平常關著（每次只看一個布林值）；量測頁打開 enabled、讀 samples。
// 一格裡畫線那一層的每一段（畫面變了重算、draw、drawTop）加在一起算一格：同一個 requestAnimationFrame 的 document.timeline 時間一樣。
export const drawPerf = {
  enabled: false,
  /** 每一格：畫線那一層合計花了幾毫秒、這一檔擺好幾條。 */
  samples: [] as { ms: number; lines: number }[],
  /** 點工具（或按快捷鍵）到能畫用了多久（毫秒；DR-4-3）。 */
  toolReady: [] as number[],
  frame: undefined as { at: number; ms: number; lines: number } | undefined,
  /** 記一段（同一格的加在一起）。 */
  add(ms: number, lines: number): void {
    const at = Number(document.timeline.currentTime ?? 0);
    if (this.frame && this.frame.at === at) {
      this.frame.ms += ms;
      this.frame.lines = Math.max(this.frame.lines, lines);
      return;
    }
    if (this.frame && this.samples.length < 100_000) this.samples.push({ ms: this.frame.ms, lines: this.frame.lines });
    this.frame = { at, ms, lines };
  },
};
