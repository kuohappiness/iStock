// 型別檢查的模組清單（backlog〈技術債〉R1-N7，自選股第 5 段補做）：根目錄 tsconfig.json 的 exclude 與 apps/web/tsconfig.json 的 include
// 是手寫的兩份，新加畫面模組漏寫一邊就不會被檢查。這裡照每個模組 manifest.json 的 runsOn 對：
//   - 有 src/、只跑在裝置上的（畫面模組）：apps/web 的 include 要有 ../../modules/<名稱>/src，根目錄的 exclude 要有 modules/<名稱>
//   - 有 src/、也跑在伺服器上的：根目錄不能排除（伺服器那邊沒有 DOM 也要過）；跑在裝置上的照樣要在 apps/web 的 include
//   - 兩份清單裡寫到的 modules/ 底下的資料夾要存在
// 只用 Node 內建的模組；由 tools/workspace-check.mjs 的 tsconfig 一項呼叫。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** tsconfig 是 JSON 加整行的 // 註解：拿掉整行註解再讀（行內註解、尾逗號不支援，寫了會讀不出來、算一個問題）。 */
export function readTsconfig(path) {
  const text = readFileSync(path, 'utf8').split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  return JSON.parse(text);
}

export function checkTsconfig(root) {
  const problems = [];
  const rootFile = join(root, 'tsconfig.json');
  const webFile = join(root, 'apps/web/tsconfig.json');
  const dir = join(root, 'modules');
  const names = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : [];
  // 測試用的小 repo 沒有模組、也沒有這兩份就不查；有模組卻少了一份是問題（獨立查核第 1 輪 12）
  if (!existsSync(rootFile) || !existsSync(webFile)) {
    if (!names.some((name) => existsSync(join(dir, name, 'src')))) return problems;
    return [!existsSync(rootFile) ? 'tsconfig.json: 不存在（有模組要做型別檢查）' : 'apps/web/tsconfig.json: 不存在（有模組要做型別檢查）'];
  }
  let rootConfig;
  let webConfig;
  try { rootConfig = readTsconfig(rootFile); } catch { return ['tsconfig.json: 讀不出來（只支援整行的 // 註解）']; }
  try { webConfig = readTsconfig(webFile); } catch { return ['apps/web/tsconfig.json: 讀不出來（只支援整行的 // 註解）']; }
  // 開頭的 ./ 拿掉再比；modules/ 底下的萬用字元（* ? 與 **）不支援：寫了就看不出哪幾個模組被檢查，算一個問題
  const clean = (p) => String(p).replace(/^(\.\/)+/, '');
  const rootModules = (rootConfig.exclude ?? []).map(clean).filter((p) => p.startsWith('modules/'));
  const webModules = (webConfig.include ?? []).map(clean).filter((p) => p.startsWith('../../modules/'));
  for (const p of rootModules) if (/[*?]/.test(p)) problems.push(`tsconfig.json: exclude 的 "${p}" 有萬用字元，要一個模組寫一行`);
  // 不是 modules/<名稱> 卻可能蓋到模組的（整個 modules、開頭就是萬用字元的）：看不出哪幾個模組被排除（獨立查核第 2 輪 12）
  for (const p of (rootConfig.exclude ?? []).map(clean)) if (/^modules\/?$/.test(p) || /^[*?]/.test(p)) problems.push(`tsconfig.json: exclude 的 "${p}" 會蓋到模組，要一個模組寫一行（modules/<名稱>）`);
  for (const p of webModules) if (/[*?]/.test(p)) problems.push(`apps/web/tsconfig.json: include 的 "${p}" 有萬用字元，要一個模組寫一行`);
  const excluded = new Set(rootModules.filter((p) => !/[*?]/.test(p)).map((p) => p.slice('modules/'.length).replace(/\/$/, '')));
  const included = new Set(webModules.filter((p) => !/[*?]/.test(p)).map((p) => p.slice('../../modules/'.length).replace(/\/src\/?$/, '')));
  for (const name of names) {
    if (!existsSync(join(dir, name, 'src'))) continue; // 只有說明書的（例如佈景主題）沒有程式要檢查
    let runsOn = [];
    try { runsOn = JSON.parse(readFileSync(join(dir, name, 'manifest.json'), 'utf8')).runsOn ?? []; } catch { continue; } // 說明書壞了由 manifests 那一項報
    const device = runsOn.includes('device');
    const server = runsOn.includes('server');
    if (device && !included.has(name)) problems.push(`apps/web/tsconfig.json: include 少了 "../../modules/${name}/src"（跑在裝置上的模組要用有 DOM 的設定檢查）`);
    if (device && !server && !excluded.has(name)) problems.push(`tsconfig.json: exclude 少了 "modules/${name}"（只跑在裝置上的畫面模組由 apps/web/tsconfig.json 檢查，根目錄沒有 DOM）`);
    if (server && excluded.has(name)) problems.push(`tsconfig.json: exclude 不能有 "modules/${name}"（也跑在伺服器上，要在沒有 DOM 的設定下檢查）`);
  }
  for (const name of excluded) if (!names.includes(name)) problems.push(`tsconfig.json: exclude 的 "modules/${name}" 不存在`);
  for (const name of included) if (!names.includes(name)) problems.push(`apps/web/tsconfig.json: include 的 "../../modules/${name}/src" 不存在`);
  return problems;
}
