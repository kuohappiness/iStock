// pnpm check：產品程式的檢查（docs/tasks/skeleton.md 第 1 段），CI 也跑。
//   node tools/workspace-check.mjs                 七項都查
//   node tools/workspace-check.mjs boundary        模組邊界（tools/boundary.mjs）
//   node tools/workspace-check.mjs platform        只有某個作業系統才有的程式集中在每個套件的 src/platform/（tools/boundary.mjs）
//   node tools/workspace-check.mjs manifests       每份 manifest.json 過 packages/model 的定義，進入點匯出的名稱和 provides 對得上
//   node tools/workspace-check.mjs fixtures        tests/fixtures/ 的檔照第一行的產生器、種子與參數重新產生，逐字比對
//   node tools/workspace-check.mjs fixtures --write  照產生器重寫（改了產生器、確認是刻意的之後才用）
//   node tools/workspace-check.mjs codes           測試資料夾裡不准有真的市場的股票代號（D-002 第 7 點 C 批）
//   node tools/workspace-check.mjs colors          外殼與模組的樣式、程式裡不准寫死顏色，只讀樣式變數（第一批 B1-2-1，tools/color-check.mjs）
//   node tools/workspace-check.mjs tsconfig        每個有程式的模組剛好被該用的型別檢查設定涵蓋（tools/tsconfig-check.mjs，技術債 R1-N7）
//   --root <資料夾>                                 查別的資料夾（測試用），預設是這個 repo
// 有問題時每個寫一行、exit 1；不認得的參數 exit 2。說明書的檢查要先 pnpm install（用到 Zod），其他幾項只用 Node 內建的模組。
// 檢查會載入模組的進入點與 fixture 的產生器：它們呼叫 process.exit 時算沒通過，留下計時器時也照樣結束。
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkBoundary, checkPlatform, moduleDirs } from './boundary.mjs';
import { checkColors } from './color-check.mjs';
import { checkTsconfig } from './tsconfig-check.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.local', 'dist']);
const TEST_DIRS = new Set(['tests', 'test', '__tests__']);
const posixPath = (path) => path.split(sep).join('/');
const COMMANDS = ['boundary', 'platform', 'manifests', 'fixtures', 'codes', 'colors', 'tsconfig'];

/**
 * 錯誤訊息的第一行，本機路徑換掉（Node 的訊息常帶絕對路徑，Windows 的路徑裡有使用者名稱；S7）：
 * repo（與 --root）換成 .，暫存資料夾換成 <暫存>，家目錄換成 ~（長的先換：Windows 的暫存資料夾在家目錄底下），
 * 剩下看起來是使用者資料夾的（C:\Users\<名稱>、/home/<名稱>、/Users/<名稱>）換成 <使用者資料夾>。
 */
export function withoutPaths(message, root = REPO) {
  let out = String(message).split('\n')[0];
  const bases = [[root, '.'], [REPO, '.'], [tmpdir(), '<暫存>'], [homedir(), '~']].filter(([base]) => base && base.length > 3);
  bases.sort((a, b) => b[0].length - a[0].length);
  for (const [base, mark] of bases) out = out.split(pathToFileURL(base).href).join(mark).split(base).join(mark);
  return out
    .replace(/[A-Za-z]:(?:\\|\/)+Users(?:\\|\/)+[^\\/'"\n]+/gi, '<使用者資料夾>')
    .replace(/\/(?:home|Users)\/[^/'"\s]+/g, '<使用者資料夾>');
}

/** 沒預料到的錯誤給人看的一行：種類加上去掉路徑的訊息，不印堆疊。 */
export function errorLine(error, root = REPO) {
  const name = error instanceof Error ? error.name : '不明的錯誤';
  return `${name}：${withoutPaths(error instanceof Error ? error.message : String(error), root)}`;
}

/**
 * 載入模組的進入點與產生器之前先裝上市場規則（它們會用到交易日與升降單位），和伺服器的進入點一樣。
 * 裝不上（例如說明書寫壞了）不在這裡報：說明書的檢查會寫出是哪個欄位。
 */
async function installMarketRules() {
  try { await import(pathToFileURL(join(REPO, 'apps/server/src/markets.ts')).href); } catch { /* 見上面 */ }
}

/** 說明書：每個 modules/*、adapters/* 都要有一份，過定義，進入點載入得了、匯出的名稱對得上。 */
export async function checkManifests(root) {
  await installMarketRules();
  const { checkManifest, checkEntryExports, marketClashes } = await import(pathToFileURL(join(REPO, 'packages/model/src/manifest.ts')).href);
  const problems = [];
  // 模組的 id 不能重複：自動群組的代碼（auto:<模組>/<id>）、設定的鍵都用它分（自選股第 5 段獨立查核第 1 輪 10）
  const ids = new Map();
  const markets = [];
  for (const { group, dir } of moduleDirs(root)) {
    const rel = (path) => posixPath(relative(root, path));
    const file = join(dir, 'manifest.json');
    if (!existsSync(file)) { problems.push(`${rel(dir)}: 沒有 manifest.json`); continue; }
    let json;
    try { json = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { problems.push(`${rel(file)}: 不是有效的 JSON（${withoutPaths(error.message, root)}）`); continue; }
    const result = checkManifest(json);
    if (!result.ok) { for (const e of result.errors) problems.push(`${rel(file)}: ${e.path}：${e.message}`); continue; }
    const first = ids.get(result.manifest.id);
    if (first) problems.push(`${rel(file)}: id：${result.manifest.id} 和 ${first} 重複`);
    else ids.set(result.manifest.id, rel(file));
    markets.push(...(result.manifest.provides.markets ?? []));
    // 「轉接器」的兩個定義要一致：說明書有 provides.adapter（可以要網路與即時行情），資料夾在 adapters/（可以用 node:）。
    const isAdapter = result.manifest.provides.adapter !== undefined;
    if (group === 'adapters' && !isAdapter) { problems.push(`${rel(file)}: adapters/ 底下的要是轉接器（說明書要有 provides.adapter）`); continue; }
    if (group === 'modules' && isAdapter) { problems.push(`${rel(file)}: 轉接器（provides.adapter）要放在 adapters/，不能放在 modules/`); continue; }
    for (const side of result.manifest.runsOn) {
      // 只提供主題或市場規則的模組沒有進入點（說明書的定義已經擋了其他種類缺進入點的）
      if (result.manifest.entry[side] === undefined) continue;
      const entry = resolve(dir, result.manifest.entry[side]);
      if (!entry.startsWith(dir + sep) || !existsSync(entry)) { problems.push(`${rel(file)}: entry.${side} 的檔不在模組的資料夾裡：${result.manifest.entry[side]}`); continue; }
      let exports;
      try { exports = await import(pathToFileURL(entry).href); } catch (error) { problems.push(`${rel(file)}: entry.${side} 載入失敗：${withoutPaths(error?.message, root)}`); continue; }
      for (const e of checkEntryExports(result.manifest, side, { ...exports })) problems.push(`${rel(file)}: ${e.path}：${e.message}`);
    }
  }
  // 市場代碼、規則的 id 與升降單位的名稱在所有市場模組裡都不能重複
  for (const clash of marketClashes(markets)) problems.push(`modules/market-*：市場規則的${clash}`);
  return problems;
}

/** repo 裡所有測試資料夾的 fixtures/ 底下的檔（README.md 除外）。 */
export function fixtureFiles(root) {
  const out = [];
  const walk = (dir, inFixtures) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        const parentIsTest = TEST_DIRS.has(posixPath(relative(root, dir)).split('/').at(-1)?.toLowerCase() ?? '');
        walk(path, inFixtures || (parentIsTest && entry.name.toLowerCase() === 'fixtures'));
      } else if (inFixtures && entry.name !== 'README.md') out.push(path);
    }
  };
  walk(root, false);
  return out.sort();
}

/** 第一行的產生器、種子與參數。JSON 檔讀整份的 fixture 欄位；其他檔讀第一行的 generator: … seed: … params: {…}。 */
export function fixtureHeader(path, text) {
  if (path.endsWith('.json')) {
    try {
      const { fixture } = JSON.parse(text);
      if (fixture && typeof fixture.generator === 'string' && Number.isSafeInteger(fixture.seed) && 'params' in fixture) return fixture;
    } catch { /* 往下照第一行讀 */ }
  }
  const first = text.split('\n', 1)[0];
  const generator = /\bgenerator["']?\s*[:=]\s*["']?([\w@][\w@./-]*\.(?:mjs|cjs|js|mts|cts|ts))\b/.exec(first)?.[1];
  const seed = /\bseed["']?\s*[:=]\s*["']?(\d+)/.exec(first)?.[1];
  const params = /\bparams["']?\s*[:=]\s*(.*)$/.exec(first)?.[1];
  if (!generator || !seed || params === undefined) return undefined;
  try { return { generator, seed: Number(seed), params: JSON.parse(params) }; } catch { return undefined; }
}

export async function checkFixtures(root, { write = false } = {}) {
  await installMarketRules();
  const problems = [];
  for (const file of fixtureFiles(root)) {
    const rel = posixPath(relative(root, file));
    const text = readFileSync(file, 'utf8');
    const header = fixtureHeader(file, text);
    if (!header) { problems.push(`${rel}: 第一行沒寫產生器、種子與參數（寫法見 tools/leak-scan.mjs 的 FIXTURE_HEADER）`); continue; }
    const generator = resolve(root, header.generator);
    if (!generator.startsWith(root + sep) || !existsSync(generator)) { problems.push(`${rel}: 找不到產生器 ${header.generator}`); continue; }
    let output;
    try {
      const mod = await import(pathToFileURL(generator).href);
      if (typeof mod.fixture !== 'function') { problems.push(`${rel}: 產生器 ${header.generator} 沒有匯出 fixture({ seed, params })`); continue; }
      output = await mod.fixture({ seed: header.seed, params: header.params });
    } catch (error) { problems.push(`${rel}: 產生器 ${header.generator} 出錯：${withoutPaths(error?.message, root)}`); continue; }
    if (output === text) continue;
    if (write) { writeFileSync(file, output); continue; }
    const a = text.split('\n');
    const b = String(output).split('\n');
    let line = 0;
    while (line < a.length && a[line] === b[line]) line++;
    problems.push(`${rel}: 和產生器的輸出不同（第 ${line + 1} 行起）：不要手改，改產生器或參數後用 pnpm fixtures:write 重寫`);
  }
  return problems;
}

/**
 * 測試資料夾（每一層的 tests/、test/、__tests__/，含 fixtures/）裡的 TWSE、TPEX 代號只准用 0000 開頭的：交易所不發這種代號，
 * 看得出是自編的。其他的可能剛好是真的股票（D-002 第 7 點 C 批「測試資料用自編、不存在的股票代號」）；要用代號的測試用 SIM:。
 * 這個錯在第 1 段與第 3 段的獨立查核各被抓到一次，所以寫成檢查。
 */
const REAL_CODE = /\b(?:TWSE|TPEX):(?!0000)[0-9A-Za-z]/g;

export function checkTestCodes(root) {
  const problems = [];
  const walk = (dir, inTests) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path, inTests || TEST_DIRS.has(entry.name.toLowerCase())); continue; }
      if (!inTests || !entry.isFile()) continue;
      const text = readFileSync(path, 'utf8');
      if (text.includes('\0')) continue;
      text.split('\n').forEach((line, i) => {
        if (REAL_CODE.test(line)) problems.push(`${posixPath(relative(root, path))}:${i + 1}: 測試裡的 TWSE、TPEX 代號要用 0000 開頭的自編代號（或改用 SIM:），不用可能是真的股票代號`);
        REAL_CODE.lastIndex = 0;
      });
    }
  };
  walk(root, false);
  return problems;
}

const USAGE = '用法：node tools/workspace-check.mjs [boundary] [platform] [manifests] [fixtures [--write]] [codes] [colors] [tsconfig] [--root <資料夾>]';

export async function main(argv) {
  let root = REPO;
  let write = false;
  const what = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1] !== undefined) root = resolve(argv[++i]);
    else if (arg === '--write') write = true;
    else if (COMMANDS.includes(arg)) what.push(arg);
    else { console.error(`不認得的參數：${arg}。${USAGE}`); return 2; }
  }
  if (write && !(what.length === 1 && what[0] === 'fixtures')) { console.error(`--write 只能配 fixtures。${USAGE}`); return 2; }
  const all = what.length === 0;
  let count = 0;
  // 每查完一項就印：後面載入的程式出事，前面查到的問題也看得到。
  const report = (problems) => { for (const p of problems) console.error(p); count += problems.length; };
  // 一項查到一半丟出錯誤（例如壞掉的 package.json）：算那一項的一個問題，只印去掉路徑的一行，其他項照查。
  const step = async (name, fn) => {
    if (!all && !what.includes(name)) return;
    try { report(await fn()); } catch (error) { report([`${name} 檢查出錯：${errorLine(error, root)}`]); }
  };
  await step('boundary', () => checkBoundary(root));
  await step('platform', () => checkPlatform(root));
  await step('manifests', () => checkManifests(root));
  await step('fixtures', () => checkFixtures(root, { write }));
  await step('codes', () => checkTestCodes(root));
  await step('colors', () => checkColors(root));
  await step('tsconfig', () => checkTsconfig(root));
  console.error(count ? `沒通過：${count} 個問題` : '通過');
  return count ? 1 : 0;
}

/** 經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  const exit = process.exit.bind(process); // 被載入的程式換掉 process.exit 也不影響
  let finished = false;
  // 被載入的程式留下沒接住的錯誤或 Promise 拒絕：Node 預設印出帶路徑的堆疊，這裡只印去掉路徑的一行，算沒通過。
  let uncaught = false;
  const onUncaught = (error) => { uncaught = true; process.exitCode = 1; console.error(`被載入的程式出錯（沒接住）：${errorLine(error)}`); };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUncaught);
  process.on('exit', () => {
    if (finished) return;
    console.error('檢查沒跑完就結束了（被載入的進入點或產生器呼叫了 process.exit？）：算沒通過');
    process.exitCode = 1;
  });
  let code = await main(process.argv.slice(2));
  process.exitCode = code;
  // 等一輪：被載入的程式留下沒接住的 Promise 拒絕時，上面的 onUncaught 會在這段時間裡被叫到，算沒通過。
  // 這段時間裡被載入的程式才呼叫 process.exit 的，照樣算沒跑完（finished 到最後才設）。
  await new Promise((done) => setImmediate(done));
  if (uncaught && code === 0) code = 1;
  // 等 stderr 寫完再結束（接管線時才不會被切掉）；被載入的程式留下計時器時也照樣結束。
  process.stderr.write('', () => { finished = true; exit(code); });
}
