// 伺服器省記憶體的兩個設定（記憶體那一串，docs/tasks/results/server-memory.md），istock-admin status 印出來，看得到有沒有生效：
// 1. 新生代的上限（Node 的 --max-semi-space-size，單位 MB）：Node 26 預設讓新生代長到 64 MB（兩個 32 MB），伺服器每秒幾千個短命的
//    小物件，用不到那麼大，長上去之後也不還。這個參數只能在啟動 node 時給（執行中改不了），所以寫在服務設定的啟動參數裡
//    （installer/dev-service.ps1；已經裝好的服務跑 -Update 補上）。
// 2. 轉好的程式存起來重用（compile-cache-rules.cjs，服務的啟動參數 --require compile-cache-preload.cjs 在 main.ts 之前開）。

/** 💡 新生代上限（MB）：雲端量 8 MB 時常駐少約 45 MB、CPU 和不設一樣；2、4 MB 再少幾 MB，CPU 多一到兩成（量測見結果檔）。 */
export const SEMI_SPACE_MB = 8;
/** 服務設定裡放在 main.ts 前面的 node 參數（installer/dev-service.ps1 的 $NodeFlags 要一樣，測試比對）。 */
export const NODE_FLAGS: readonly string[] = [`--max-semi-space-size=${SEMI_SPACE_MB}`];

/**
 * 背景執行緒關掉之後，用過的記憶體真的還給系統（Node 26 預設留著給之後用，十年份的交易分析算完會一直多佔一百多 MB）。也只能在啟動 node 時給。
 * 只有 Linux 主機的容器加（platform/linux/manager/main.ts）：Windows 的服務設定要系統管理員重跑安裝腳本，先不加。
 */
export const RETURN_THREAD_MEMORY = '--no-memory-pool-share-memory-on-teardown';

/** 啟動參數裡的新生代上限（MB）；沒給是 undefined。 */
export function semiSpaceMb(execArgv: readonly string[]): number | undefined {
  let found: number | undefined;
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!;
    const m = /^--max[-_]semi[-_]space[-_]size(?:=(\d+))?$/.exec(arg);
    if (!m) continue;
    const value = m[1] ?? execArgv[i + 1];
    if (value !== undefined && /^\d+$/.test(value)) found = Number(value);
  }
  return found;
}

/** status 的那一行。cacheDir 是 Node 實際在用的（module.getCompileCacheDir()；有設環境變數但沒開成時是 undefined）。 */
export function memorySettingsText(execArgv: readonly string[], cacheDir: string | undefined): string {
  const semi = semiSpaceMb(execArgv);
  const parts = [
    semi === undefined ? '新生代沒有設上限（服務設定沒有 --max-semi-space-size：照安裝說明用系統管理員身分跑一次服務安裝腳本的 -Update，再重開服務）' : `新生代上限 ${semi} MB`,
    cacheDir ? '轉好的程式存起來重用' : '轉好的程式沒有存起來（第一次啟動、資料夾不能用，或服務設定沒有預載：照安裝說明跑一次 -Update，再重開服務）',
  ];
  return parts.join('｜');
}
