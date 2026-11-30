// 實機那一次的準備（骨架第 2 段）：裝固定版本的 Node 與 pnpm，再 `pnpm install --frozen-lockfile`，一個指令做完。
// 用法：node tools/probes/device/prepare.mjs          （AI 執行：只印每一步成功或失敗與結束代碼）
//       node tools/probes/device/prepare.mjs --show   （使用者自己在終端機視窗查原因：照原樣顯示兩支工具的輸出）
// - 兩支工具的輸出帶這台電腦的資料夾路徑（裡面有使用者名稱），所以預設接進行程、不印；失敗時只挑出 ERR_PNPM_ 開頭的固定代碼。
// - --show 只在輸出直接接著終端機時才做：AI 的指令工具與 Claude Code 的 `!` 都是管線，照原樣印就進了對話（獨立查核第 3 輪 S2）。
// - 一個指令做完：AI 的每一次指令都是新的 shell，前一次接進 PATH 的資料夾留不到下一次（第 2 段獨立查核第 2 輪 S2）。
//   pnpm 用剛裝好的資料夾找，Node 也接在 PATH 最前面（pnpm 照 repo 的設定檢查 Node 的版本）。
// - 只用 Node 18 就有的功能：這支用系統的 Node 跑。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { install } from '../../toolchain.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const SHOW_HINT = '請使用者另開一個 PowerShell 或命令提示字元的視窗（不是 Claude Code 裡），跑 node tools/probes/device/prepare.mjs --show 看原因；輸出帶本機的資料夾路徑，不要貼給 AI，只打錯誤代碼（例如 ERR_PNPM_ 開頭的字）';

/** 只印像 ENOENT、ETIMEDOUT 這種固定的代碼；別的寫成「不明」（錯誤訊息可能帶路徑）。 */
const safeCode = (code) => (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : '不明');

/** 環境變數加上幾個資料夾到 PATH 最前面；Windows 上的鍵可能寫成 Path，沿用原本的寫法、不多一個。 */
export function withPath(env, dirs) {
  let key = 'PATH';
  for (const name in env) if (name.toUpperCase() === 'PATH') key = name;
  return { ...env, [key]: [...dirs, env[key]].filter(Boolean).join(delimiter) };
}

/**
 * 做準備，回傳 { code, lines }：lines 是給人看的幾行，不含路徑與兩支工具的輸出。
 * installTool、run 讓測試換成假的；show 是 --show（輸出照原樣給使用者看）。
 */
export function prepare({ installTool = install, run = spawnSync, repo = REPO, env = process.env, show = false } = {}) {
  const lines = [];
  const bins = [];
  for (const name of ['node', 'pnpm']) {
    try {
      bins.push(installTool(name).bin);
    } catch (error) {
      lines.push(`裝 ${name} 失敗（錯誤代碼 ${safeCode(error?.code)}）。${SHOW_HINT}`);
      if (show) lines.push(`原因：${error?.message ?? error}`);
      return { code: 1, lines };
    }
  }
  lines.push('Node 與 pnpm：固定的版本裝好了');
  const result = run('pnpm', ['install', '--frozen-lockfile'], {
    cwd: repo,
    env: withPath(env, bins),
    stdio: show ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: INSTALL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if (result.error) {
    const code = safeCode(result.error.code);
    lines.push(code === 'ETIMEDOUT' ? `pnpm install：${INSTALL_TIMEOUT_MS / 60_000} 分鐘沒有結束，已停掉。${SHOW_HINT}` : `pnpm install：執行不了（錯誤代碼 ${code}）。${SHOW_HINT}`);
    return { code: 1, lines };
  }
  if (result.status !== 0) {
    // 只挑 pnpm 固定的錯誤代碼印出來，其餘（帶路徑）不印。
    const code = /\bERR_PNPM_[A-Z0-9_]{1,60}\b/.exec(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)?.[0];
    lines.push(`pnpm install：以 ${result.status ?? result.signal ?? '不明'} 結束${code ? `（${code}）` : ''}。${SHOW_HINT}`);
    return { code: 1, lines };
  }
  lines.push('pnpm install：完成');
  return { code: 0, lines };
}

function main(argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--show')) {
    console.error('用法：node tools/probes/device/prepare.mjs [--show]');
    return 2;
  }
  const show = argv[0] === '--show';
  if (show && !process.stdout.isTTY) {
    console.error('--show 只給使用者在自己的終端機視窗用（PowerShell 或命令提示字元，不是 Claude Code 裡），輸出帶本機的資料夾路徑。AI 跑不加 --show 的那一個。');
    return 2;
  }
  if (show) console.log('這一次照原樣顯示 Node、pnpm 的輸出：裡面有本機的資料夾路徑，不要貼給 AI。');
  const { code, lines } = prepare({ show });
  for (const line of lines) (code === 0 ? console.log : console.error)(line);
  return code;
}

/** 是不是直接執行這個檔：兩邊都換成真正的路徑再比（經符號連結或 junction 執行時也認得，和 repo 其他工具同一個寫法）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
