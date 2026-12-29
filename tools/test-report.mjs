// tools/run-tests.mjs 交給 node --test 的 --test-reporter，核對結果有沒有收齊（2026-12-29）；只在最外層那個程序跑。
// 每個測試檔最後都要有一筆總結，總結的項數不能比收到的多，不然就失敗。
// 測試跑到一半有人呼叫 process.exit(0)、檔裡一個測試都沒有，也是沒有總結：node --test 都算通過，這裡算失敗。
import { relative, resolve } from 'node:path';

// 最外層印到畫面、CI 的 log 也一樣會被切掉最後的項數與失敗原因，理由見 tools/test-setup.mjs。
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
    // 收到的比較多：測試以外的地方出錯，node --test 多報了一項失敗，本來就是紅燈。
    if (total <= got) return [];
    const name = relative(process.cwd(), path);
    if (total === undefined) return [`${name}：收到 ${got} 項，沒有收到最後的總結（中途就結束，或檔裡沒有測試）`];
    return [`${name}：跑了 ${total} 項，只收到 ${got} 項的結果`];
  });
  if (files.size > 0 && problems.length === 0) return;
  process.exitCode = 1;
  yield `測試的結果沒有收齊，算失敗（tools/test-report.mjs）：\n${problems.map((p) => `- ${p}\n`).join('')}`;
}
