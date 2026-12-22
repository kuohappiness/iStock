// pnpm test：產品程式的測試（docs/tasks/skeleton.md 第 1 段起）。
// 先自己找出 repo 裡每個 .test.ts（node_modules、.git、.local、dist 以外，子資料夾也算），再整批交給 node --test：
// - 路徑有樣式用的字元或是符號連結就失敗：node --test 不一定會跑到那個檔；
// - 一個都找不到就失敗：樣式寫錯或在別的作業系統上對不上時，node --test 跑 0 個測試也會 exit 0，CI 會是假的綠燈；
// - 不靠萬用字元的樣式：放進子資料夾或新的 modules/*/tests/ 的測試不會被漏掉。
// - 每個測試檔先裝上市場規則（apps/server/src/markets.ts，和伺服器的進入點一樣）：@istock/model 沒裝規則就用會丟出錯誤。
// 用法：node tools/run-tests.mjs [--root <資料夾>] [測試檔…]（--root 給測試用，預設是這個 repo；寫了測試檔就只跑那幾個，用相對的路徑）
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.local', 'dist']);

function testFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.test.ts')) out.push(path);
    }
  };
  walk(root);
  return out.sort();
}

const rootAt = process.argv.indexOf('--root');
const root = rootAt >= 0 ? resolve(process.argv[rootAt + 1] ?? '.') : REPO;
const only = new Set(process.argv.slice(2).filter((_, i) => rootAt < 0 || (i !== rootAt - 2 && i !== rootAt - 1)).map((f) => resolve(root, f)));
const all = testFiles(root);
const files = only.size ? all.filter((f) => only.has(f)) : all;
// node --test 把參數當成樣式：路徑裡有 * ? [ ] { } ( ) ! 時，列出來的檔可能沒有真的跑（0 個測試也 exit 0）。
const rel = (f) => relative(root, f).split(sep).join('/');
const odd = files.filter((f) => /[*?[\]{}()!]/.test(rel(f)) || lstatSync(f).isSymbolicLink());
if (odd.length) {
  console.error(`測試檔的路徑不能有 * ? [ ] { } ( ) !，也不能是符號連結（node --test 不一定會跑到）：${odd.map(rel).join('、')}`);
  process.exitCode = 1;
} else if (only.size && files.length < only.size) {
  console.error('有的測試檔找不到：路徑要從 repo 的根目錄寫起，檔名是 .test.ts');
  process.exitCode = 1;
} else if (files.length === 0) {
  console.error('找不到任何 .test.ts：測試沒有跑，算失敗（tools/run-tests.mjs）');
  process.exitCode = 1;
} else {
  console.error(`測試檔 ${files.length} 個：${files.map(rel).join('、')}`);
  // 從別的 node --test 裡叫起來時（tests/run-tests.test.mjs），NODE_TEST_CONTEXT 會讓這一層把結果交給外層、自己 exit 0：拿掉它。
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  // 卡住時要看得到原因：失敗的細節只在每個檔跑完之後才印，卡住的話 CI 的 job 被取消、什麼都看不到。
  // - 每個測試最多 2 分鐘：等一個永遠不來的事件的測試變成失敗。
  // - 一個檔的測試都跑完就結束那個程序：失敗的測試沒關掉的伺服器、連線不會讓整個檔卡住（Windows 的 CI 碰過）。
  const markets = join(root, 'apps/server/src/markets.ts');
  const setup = existsSync(markets) ? ['--import', pathToFileURL(markets).href] : [];
  const result = spawnSync(process.execPath, [...setup, '--test', '--test-timeout=120000', '--test-force-exit', ...files.map((f) => relative(root, f))], { cwd: root, stdio: 'inherit', env });
  process.exitCode = result.status ?? 1;
}
