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

/**
 * 同步花多久（畫線第 7 段，設計 1.2「同一個私人網路，另一台裝置 ≤ 1 秒出現」）：產品裡一直記，只記毫秒數，不記線、不記代號。
 * - received：別台改的線推到這台時，「伺服器的時鐘（行情時鐘，連線的 ping 推算）− 伺服器存好的時間（updatedAt）」。
 * - acked：這台送出指令到伺服器回覆的來回時間（送出那一段一定比它短）。
 * 兩台的數字相加就是「這台畫好到另一台出現」的上限。各留這一頁打開以來最近 50 筆，寫進 localStorage 的 MODULE_PERF_NAME
 * （主程式的效能紀錄頁列出 istock.perf.module. 開頭的鍵；重新整理就重來，不讀回舊的）。
 */
export const MODULE_PERF_NAME = 'istock.perf.module.drawing';
export const syncPerf = {
  received: [] as number[],
  acked: [] as number[],
  add(kind: 'received' | 'acked', ms: number): void {
    // 效能紀錄頁按了「清除」（鍵不見了）：記憶體裡的也從頭記
    try { if (localStorage.getItem(MODULE_PERF_NAME) === null) this.received.length = this.acked.length = 0; } catch { /* 讀不到就照記 */ }
    const list = this[kind];
    list.push(Math.round(ms));
    if (list.length > 50) list.shift();
    try {
      localStorage.setItem(MODULE_PERF_NAME, JSON.stringify({ title: '畫線同步（毫秒）', rows: [{ label: '別台改的線推到這台', ms: this.received }, { label: '這台送出到伺服器回覆', ms: this.acked }] }));
    } catch { /* 存不了就算了 */ }
  },
};
