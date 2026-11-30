// pnpm check：產品程式的檢查（docs/tasks/skeleton.md 第 1 段），CI 也跑。
//   node tools/workspace-check.mjs                 三項都查
//   node tools/workspace-check.mjs boundary        模組邊界（tools/boundary.mjs）
//   node tools/workspace-check.mjs manifests       每份 manifest.json 過 packages/model 的定義，進入點匯出的名稱和 provides 對得上
//   node tools/workspace-check.mjs fixtures        tests/fixtures/ 的檔照第一行的產生器、種子與參數重新產生，逐字比對
//   node tools/workspace-check.mjs fixtures --write  照產生器重寫（改了產生器、確認是刻意的之後才用）
//   --root <資料夾>                                 查別的資料夾（測試用），預設是這個 repo
// 有問題時每個寫一行、exit 1。說明書的檢查要先 pnpm install（用到 Zod），另外兩項只用 Node 內建的模組。
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkBoundary, moduleDirs } from './boundary.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.local', 'dist']);
const TEST_DIRS = new Set(['tests', 'test', '__tests__']);
const posixPath = (path) => path.split(sep).join('/');

/** 說明書：每個 modules/*、adapters/* 都要有一份，過定義，進入點載入得了、匯出的名稱對得上。 */
export async function checkManifests(root) {
  const { checkManifest, checkEntryExports } = await import(pathToFileURL(join(REPO, 'packages/model/src/manifest.ts')).href);
  const problems = [];
  for (const { dir } of moduleDirs(root)) {
    const rel = (path) => posixPath(relative(root, path));
    const file = join(dir, 'manifest.json');
    if (!existsSync(file)) { problems.push(`${rel(dir)}: 沒有 manifest.json`); continue; }
    let json;
    try { json = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { problems.push(`${rel(file)}: 不是有效的 JSON（${error.message}）`); continue; }
    const result = checkManifest(json);
    if (!result.ok) { for (const e of result.errors) problems.push(`${rel(file)}: ${e.path}：${e.message}`); continue; }
    for (const side of result.manifest.runsOn) {
      const entry = resolve(dir, result.manifest.entry[side]);
      if (!entry.startsWith(dir + sep) || !existsSync(entry)) { problems.push(`${rel(file)}: entry.${side} 的檔不在模組的資料夾裡：${result.manifest.entry[side]}`); continue; }
      let exports;
      try { exports = await import(pathToFileURL(entry).href); } catch (error) { problems.push(`${rel(file)}: entry.${side} 載入失敗：${error.message.split('\n')[0]}`); continue; }
      for (const e of checkEntryExports(result.manifest, side, { ...exports })) problems.push(`${rel(file)}: ${e.path}：${e.message}`);
    }
  }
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
    } catch (error) { problems.push(`${rel}: 產生器 ${header.generator} 出錯：${error.message.split('\n')[0]}`); continue; }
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

async function main(argv) {
  const rootAt = argv.indexOf('--root');
  const root = rootAt >= 0 ? resolve(argv[rootAt + 1]) : REPO;
  const what = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--root');
  const all = what.length === 0;
  const problems = [];
  if (all || what.includes('boundary')) problems.push(...checkBoundary(root));
  if (all || what.includes('manifests')) problems.push(...(await checkManifests(root)));
  if (all || what.includes('fixtures')) problems.push(...(await checkFixtures(root, { write: argv.includes('--write') })));
  for (const p of problems) console.error(p);
  console.error(problems.length ? `沒通過：${problems.length} 個問題` : '通過');
  return problems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
