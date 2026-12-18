// 打包出來的網頁 App 的外流檢查（docs/tasks/skeleton.md 4-14 的後半、第 5 段）：CI 打包之後掃一次，打包的資料夾不進 repo。
// 用 tools/leak-scan.mjs 同一套規則掃每個文字檔；有私人字詞清單時（使用者的電腦、雲端的環境變數）一起比對。
// 壓縮過的第三方程式（Svelte、dockview、Lightweight Charts）一行就有幾十萬字，「寫死的金鑰」「很亂的長字串」兩條規則在裡面幾乎每一行都會命中，
// 而且這兩種在 repo 的原始碼已經擋過了；打包這一步只可能多出伺服器位址、本機路徑、電腦名稱這類（設定或環境變數被打包進去），所以這裡只略過那兩條。
// 用法：node tools/scan-build.mjs <資料夾>；有命中就 exit 1，只印位置與規則，不印內容。
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, loadWords, scanText } from './leak-scan.mjs';

const SKIPPED_RULES = new Set(['assigned-secret', 'entropy']);
const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$/i;

/** 掃一個資料夾，回傳命中的地方（[{ file, finding }]）與掃了幾個檔。 */
export function scanBuild(dir, { words } = {}) {
  const found = [];
  let files = 0;
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (BINARY.test(name)) continue;
      files++;
      const file = relative(dir, path).split(sep).join('/');
      for (const finding of scanText(readFileSync(path, 'utf8'), { path: file, kind: 'file', words })) {
        if (!SKIPPED_RULES.has(finding.rule)) found.push({ file, finding });
      }
    }
  };
  walk(dir);
  return { found, files };
}

function main(argv) {
  const dir = argv[0];
  if (!dir) { console.error('用法：node tools/scan-build.mjs <資料夾>'); return 2; }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const loaded = loadWords({ root });
  if (loaded.error) { console.error(`私人字詞清單有錯：${loaded.error}`); return 1; }
  const { found, files } = scanBuild(resolve(dir), { words: loaded.matcher });
  if (!files) { console.error('資料夾裡沒有檔（先打包）：算失敗'); return 1; }
  for (const { file, finding } of found) console.error(describe(file, finding));
  console.log(found.length ? `打包的輸出沒通過：${found.length} 個問題（${files} 個檔）` : `打包的輸出通過：${files} 個檔${loaded.matcher ? '' : '（沒有私人字詞清單，只比對格式的規則）'}`);
  return found.length ? 1 : 0;
}

const direct = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (direct) process.exitCode = main(process.argv.slice(2));
