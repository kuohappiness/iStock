// pnpm test：產品程式的測試（docs/tasks/skeleton.md 第 1 段起）；pnpm e2e（--e2e）：網頁 App 的瀏覽器測試（第 5 段）。
// 先自己找出 repo 裡每個 .test.ts（--e2e 是每個 .e2e.ts；node_modules、.git、.local、dist 以外，子資料夾也算），再整批交給 node --test：
// - 路徑有樣式用的字元或是符號連結就失敗：node --test 不一定會跑到那個檔；
// - 一個都找不到就失敗：樣式寫錯或在別的作業系統上對不上時，node --test 跑 0 個測試也會 exit 0，CI 會是假的綠燈；
// - 不靠萬用字元的樣式：放進子資料夾或新的 modules/*/tests/ 的測試不會被漏掉。
// - .test.ts 先裝上市場規則（apps/server/src/markets.ts，和伺服器的進入點一樣）：@istock/model 沒裝規則就用會丟出錯誤。
// - .e2e.ts 一次只跑一個檔：每個檔開自己的伺服器與瀏覽器，同一台機器一次跑 3 個檔就有測試沒過（2026-12-26 試過）。
//   要快就用 --shard 分給好幾台：檔名排好輪流分，每個檔剛好在一份裡。
// - 每個檔的測試都要跑到、結果都要收齊，少了就失敗（tools/test-setup.mjs、tools/test-report.mjs）。
// 用法：node tools/run-tests.mjs [--e2e] [--shard <第幾份>/<共幾份>] [--list] [--root <資料夾>] [測試檔…]
//   --list 只列出這一份會跑哪些檔、不跑（tests/run-tests.test.mjs 拿它和 git 裡的測試檔比對）。
//   --root 給測試用，預設是這個 repo；寫了測試檔就只跑那幾個，用相對的路徑。
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.local', 'dist']);

function testFiles(root, suffix) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(suffix)) out.push(path);
    }
  };
  walk(root);
  return out.sort();
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readArgs() {
  try {
    return parseArgs({ allowPositionals: true, options: { root: { type: 'string' }, e2e: { type: 'boolean' }, shard: { type: 'string', default: '1/1' }, list: { type: 'boolean' } } });
  } catch (error) {
    return fail(`參數不對：${error.message}`);
  }
}

const { values, positionals } = readArgs();
const suffix = values.e2e ? '.e2e.ts' : '.test.ts';
const [, index, total] = /^([1-9]\d?)\/([1-9]\d?)$/.exec(values.shard)?.map(Number) ?? [];
if (!(index <= total)) fail('--shard 要寫成「第幾份/共幾份」，例如 2/5');
const root = resolve(values.root ?? REPO);
const only = new Set(positionals.map((f) => resolve(root, f)));
const all = testFiles(root, suffix);
const chosen = only.size ? all.filter((f) => only.has(f)) : all;
// node --test 把參數當成樣式：路徑裡有 * ? [ ] { } ( ) ! 時，列出來的檔可能沒有真的跑（0 個測試也 exit 0）。
const rel = (f) => relative(root, f).split(sep).join('/');
const odd = chosen.filter((f) => /[*?[\]{}()!]/.test(rel(f)) || lstatSync(f).isSymbolicLink());
if (odd.length) fail(`測試檔的路徑不能有 * ? [ ] { } ( ) !，也不能是符號連結（node --test 不一定會跑到）：${odd.map(rel).join('、')}`);
if (only.size && chosen.length < only.size) fail(`有的測試檔找不到：路徑要從 repo 的根目錄寫起，檔名是 ${suffix}`);
if (chosen.length === 0) fail(`找不到任何 ${suffix}：測試沒有跑，算失敗（tools/run-tests.mjs）`);
const files = chosen.filter((_, i) => i % total === index - 1);
if (files.length === 0) fail(`第 ${index}/${total} 份沒有測試檔：全部只有 ${chosen.length} 個，份數太多`);

console.error(`測試檔 ${files.length} 個${total > 1 ? `（第 ${index}/${total} 份，全部 ${chosen.length} 個）` : ''}：${files.map(rel).join('、')}`);
if (values.list) {
  console.error('只列出，沒有跑');
  process.exit(0);
}
// 從別的 node --test 裡叫起來時（tests/run-tests.test.mjs），NODE_TEST_CONTEXT 會讓這一層把結果交給外層、自己 exit 0：拿掉它。
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
// 卡住時要看得到原因：失敗的細節只在每個檔跑完之後才印，卡住的話 CI 的 job 被取消、什麼都看不到。
// - 每個測試最多 2 分鐘：等一個永遠不來的事件的測試變成失敗。
// - 一個檔的測試都跑完就結束那個程序：失敗的測試沒關掉的伺服器、連線不會讓整個檔卡住（Windows 的 CI 碰過）。
const markets = join(root, 'apps/server/src/markets.ts');
const setup = !values.e2e && existsSync(markets) ? ['--import', pathToFileURL(markets).href] : [];
// 看得到的輸出照舊（spec）；核對的那支平常不印東西，有問題才印到 stderr。
const tool = (name) => new URL(name, import.meta.url).href;
const reporters = ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${tool('./test-report.mjs')}`, '--test-reporter-destination=stderr'];
const options = values.e2e ? ['--test-concurrency=1'] : ['--test-timeout=120000', '--test-force-exit'];
const result = spawnSync(process.execPath, ['--import', tool('./test-setup.mjs'), ...setup, '--test', ...reporters, ...options, ...files.map((f) => relative(root, f))], { cwd: root, stdio: 'inherit', env });
process.exitCode = result.status ?? 1;
