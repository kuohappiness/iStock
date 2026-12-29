// tools/run-tests.mjs 交給 node --test 的一支，同時當 --import 與 --test-reporter：測試的結果不能少報（2026-12-29）。
// 少報的原因：node --test 每個檔開一個程序，結果從 stdout 的管道送回來；Linux 上寫管道不等對方收，--test-force-exit
// 在測試都跑完時馬上結束程序，還沒送出去的就丟了。測試有跑、有失敗也照樣紅燈，但項數變少，失敗的名稱與原因看不到。
//   最外層印到畫面、CI 的 log 時也一樣，最後的項數與失敗原因會被切掉。
// - --import（每個程序一開始就跑，最外層也是）：stdout 改成寫完才往下走。Windows 上 Node 本來就這樣。
// - --test-reporter（只在最外層那個程序跑）：每個檔最後都要有一筆總結，總結的項數要和收到的一樣，不然就失敗。
//   測試跑到一半有人呼叫 process.exit(0)、檔裡一個測試都沒有，也是沒有總結：node --test 都算通過，這裡算失敗。
import { relative, resolve } from 'node:path';

// _handle 是 Node 的內部欄位，沒有公開的寫法；哪天不能用了，下面的核對會紅燈。背景執行緒與檔案、終端機沒有它，也不需要。
process.stdout._handle?.setBlocking?.(true);

export default async function* complete(source) {
  // node --test 後面接的檔名（tools/run-tests.mjs 給的，沒有樣式）。
  const files = new Map(process.argv.slice(1).map((file) => [resolve(file), { got: 0, total: undefined }]));
  for await (const { type, data } of source) {
    // Node 22（CI 的 node22 只拿它跑這支工具自己的測試）沒有 entryFile；file 是寫那個測試的檔，不一定是測試檔本身。
    const file = files.get(data?.entryFile ?? data?.file);
    if (!file) continue;
    if (type === 'test:summary') file.total = data.counts.tests;
    else if ((type === 'test:pass' || type === 'test:fail') && data.details.type !== 'suite') file.got += 1;
  }
  const problems = [...files].flatMap(([path, { got, total }]) => {
    if (total === got) return [];
    const name = relative(process.cwd(), path);
    if (total === undefined) return [`${name}：收到 ${got} 項，沒有收到最後的總結（中途就結束，或檔裡沒有測試）`];
    return [`${name}：跑了 ${total} 項，只收到 ${got} 項的結果`];
  });
  if (files.size > 0 && problems.length === 0) return;
  process.exitCode = 1;
  yield `測試的結果沒有收齊，算失敗（tools/test-report.mjs）：\n${problems.map((p) => `- ${p}\n`).join('')}`;
}
