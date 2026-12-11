// 核心服務的進入點：Node 直接執行這個 .ts，不另外編譯（docs/tasks/skeleton.md〈共同規則〉）。參數與用法見 run.ts。
// 這一支只做三件事，順序有意義（骨架回顧改善 6，S7、S8）：
// 1. 先查 Node 的版本（node-version.ts，不引用任何套件）：不在 package.json 的 engines.node 範圍就不啟動，印原因、exit 3。
//    裝成服務時原因寫在服務的 log；一鍵啟動與一鍵更新會先用服務的 node 查一次（tools/windows-service.mjs）。
// 2. 再載入伺服器的本體（run.ts）：套件沒裝這類載入失敗，只印錯誤代碼與套件名稱，不印 Node 預設帶的本機路徑、exit 1。
// 3. 自我檢查（--self-check）時，沒接住的錯誤也只印錯誤代碼（一般跑伺服器時照 Node 預設，寫進只有服務帳號讀得到的 log）。
// 載入本體之前先開「轉好的程式存起來重用」（compile-cache.ts，省記憶體）：之後載入的才用得到。開不成照樣啟動。
// 服務設定的環境變數已經開了的，先對資料夾：不是伺服器資料夾的 cache/compile 或路上有連結就不啟動、exit 1（獨立查核第 1 點）；
// 對的程式自己載入失敗也不啟動（看不出資料夾能不能信）。
import module from 'node:module';
import { currentNodeProblem, WRONG_NODE_EXIT } from './node-version.ts';
import { loadFailureDetail, safeErrorDetail } from './safe-error.ts';

const argv = process.argv.slice(2);
const problem = currentNodeProblem();
if (problem) {
  console.error(problem);
  process.exitCode = WRONG_NODE_EXIT;
} else {
  // 自我檢查跑完會自己設結束代碼（全部通過是 0）：接到沒預料的錯誤時記下來，跑完再設回 1，不會被蓋掉。
  let crashed = false;
  if (argv.includes('--self-check')) {
    const fail = (error: unknown) => {
      console.error(`自我檢查沒跑完：${safeErrorDetail(error)}`);
      crashed = true;
      process.exitCode = 1;
    };
    process.on('uncaughtException', fail);
    process.on('unhandledRejection', fail);
  }
  let cacheProblem: string | undefined;
  try {
    const cache = await import('./compile-cache.ts');
    cacheProblem = cache.checkStartupCompileCache(argv);
    if (!cacheProblem) cache.enableServerCompileCache(argv);
  } catch {
    // Node 已經開了卻對不了：不啟動。還沒開：照原本的方式跑（每次啟動重轉）。
    if (module.getCompileCacheDir()) cacheProblem = '轉好的程式存的資料夾檢查不了（檢查的程式載入失敗）：不啟動';
  }
  let run: ((args: string[]) => Promise<void>) | undefined;
  if (cacheProblem) {
    console.error(cacheProblem);
    process.exitCode = 1;
  } else {
    try {
      ({ run } = await import('./run.ts'));
    } catch (error) {
      console.error(`伺服器的程式載入失敗：${loadFailureDetail(error)}`);
      process.exitCode = 1;
    }
  }
  if (run) await run(argv);
  if (crashed) process.exitCode = 1;
}
