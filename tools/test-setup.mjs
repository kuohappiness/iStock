// tools/run-tests.mjs 用 --import 放進每個測試檔的程序，一開始就跑（node --test 最外層那個程序不跑 --import）。--test-force-exit（測試跑完就結束程序）有兩個坑：
// 1. Linux 上寫 stdout 的管道不等對方收，結束時還沒送出去的結果就丟了：項數變少，失敗的名稱與原因看不到（2026-12-29）。
//    改成寫完才往下走；Windows 上 Node 本來就這樣。
// 2. 先登記的測試跑完就結束，不等後面的頂層 await：await 之後才寫的測試沒跑，也不算在項數裡。
//    看整個檔有沒有執行到最後一行，沒有就失敗。還看不到的寫法見 docs/backlog.md〈已知的限制〉。
import { realpathSync, writeSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

// _handle 是 Node 的內部欄位，沒有公開的寫法；哪天不能用了，tools/test-report.mjs 的核對會紅燈。
// 背景執行緒、檔案與終端機不需要。
process.stdout._handle?.setBlocking?.(true);

if (isMainThread) {
  const file = pathToFileURL(realpathSync(process.argv[1])).href;
  const done = 'istock.test-file-done';
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      return url === file ? { ...loaded, source: `${loaded.source}\n;globalThis[Symbol.for('${done}')] = true;\n` } : loaded;
    },
  });
  process.on('exit', () => {
    if (globalThis[Symbol.for(done)]) return;
    process.exitCode ||= 1;
    writeSync(2, '這個測試檔沒有執行到最後一行，後面的可能沒跑，算失敗：第一個測試之後不要再有頂層的 await，收尾寫在 after() 裡（tools/test-setup.mjs）\n');
  });
}
