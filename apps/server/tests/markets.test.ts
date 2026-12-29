// 市場規則要在別的程式之前裝上（src/markets.ts）：進入點與背景執行緒各有自己的一份記憶體，漏了哪一支，那一支一用到就丟錯。
// 測試本身都先裝好了（tools/run-tests.mjs 的 --import，背景執行緒也跟著），跑起來看不出漏掉，所以直接看原始碼的第一個 import。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const SRC = new URL('../src/', import.meta.url);
const read = (file: string) => readFileSync(new URL(file, SRC), 'utf8');
const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).map((f) => f.replaceAll('\\', '/')).filter((f) => f.endsWith('.ts'));

test('每一個直接跑的程式與用到標準資料模型的背景執行緒，第一個 import 是 markets.ts', () => {
  // 直接跑的：檔頭寫「用法：node apps/server/src/…」；main.ts 只管 Node 的版本，接著才載入 run.ts。
  const programs = files.filter((f) => read(f).includes('用法：node apps/server/src/'));
  // 備份的那一支只複製檔案、帳務資料庫的那一支只用 @istock/accounting，用不到市場規則。
  const workers = files.filter((f) => f.endsWith('-worker.ts') && f !== 'storage/backup-worker.ts' && f !== 'accounting/db-worker.ts');
  assert.doesNotMatch(read('accounting/db-worker.ts'), /@istock\/(?!accounting')/);
  assert.deepEqual(programs.sort(), ['probe.ts', 'run.ts', 'sim-seed.ts', 'storage-probe.ts']);
  assert.deepEqual(workers.sort(), ['storage/reader-worker.ts', 'storage/writer-worker.ts']);
  for (const file of [...programs, ...workers]) {
    const first = /^import .*$/m.exec(read(file))?.[0];
    assert.equal(first, `import '${file.includes('/') ? '../' : './'}markets.ts';`, file);
  }
});
