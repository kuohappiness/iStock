// 核心服務的進入點：Node 直接執行這個 .ts，不另外編譯（docs/tasks/skeleton.md〈共同規則〉）。參數與用法見 run.ts。
// 這一支只做三件事，順序有意義（骨架回顧改善 6，S7、S8）：
// 1. 先查 Node 的版本（node-version.ts，不引用任何套件）：不在 package.json 的 engines.node 範圍就不啟動，印原因、exit 3。
//    裝成服務時原因寫在服務的 log；一鍵啟動與一鍵更新會先用服務的 node 查一次（tools/windows-service.mjs）。
// 2. 再載入伺服器的本體（run.ts）：套件沒裝這類載入失敗，只印錯誤代碼與套件名稱，不印 Node 預設帶的本機路徑、exit 1。
// 3. 自我檢查（--self-check）時，沒接住的錯誤也只印錯誤代碼（一般跑伺服器時照 Node 預設，寫進只有服務帳號讀得到的 log）。
// 「轉好的程式存起來重用」（省記憶體）由服務的啟動參數 --require compile-cache-preload.cjs 在這一支之前開（規則在
// compile-cache-rules.cjs）。載入本體之前再對一次 Node 實際用的資料夾（外面設了環境變數 NODE_COMPILE_CACHE 也算）：
// 不是伺服器資料夾的 cache/compile 或路上、裡面有連結就不啟動、exit 1；對的程式自己載入失敗也不啟動（看不出資料夾能不能信）。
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
  const active = module.getCompileCacheDir();
  if (active) {
    try {
      cacheProblem = (await import('./compile-cache-rules.cjs')).checkActive(argv, active);
    } catch {
      cacheProblem = '轉好的程式存的資料夾檢查不了（檢查的程式載入失敗）：不啟動';
    }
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
