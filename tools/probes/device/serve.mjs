// 代跑 `tailscale serve`，把探針接上或拿掉 8443 埠的 HTTPS 轉送（骨架第 2 段）。
// 用法：node tools/probes/device/serve.mjs on [--port 8787]
//       node tools/probes/device/serve.mjs off
// - tailscale 成功時會印出這台電腦的完整私人網址（名稱.私人網路的網域）；這支不接它的輸出，只印成功或失敗與結束代碼，
//   AI 在使用者的電腦上執行時也看不到網址（第 2 段獨立查核 M1）。
// - 私人網路還沒開 HTTPS 時，tailscale 會停下來等人去管理頁面按：設時限，逾時就停掉並說明要先做安裝說明第 3 步。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PROBE_HTTPS_PORT = 8443;
export const DEFAULT_TARGET_PORT = 8787;
const TIMEOUT_MS = 30_000;

/** `tailscale` 的參數：on 轉到本機的探針，off 拿掉這個埠的轉送。 */
export function serveArgs(action, targetPort = DEFAULT_TARGET_PORT) {
  if (action === 'on') return ['serve', '--bg', `--https=${PROBE_HTTPS_PORT}`, `http://127.0.0.1:${targetPort}`];
  if (action === 'off') return ['serve', `--https=${PROBE_HTTPS_PORT}`, 'off'];
  throw new Error('BAD_ACTION');
}

/**
 * 執行一次，輸出全部丟掉。回傳 { ok: true } 或 { ok: false, reason: 'missing'|'timeout'|'spawn'|'exit', code? }。
 * command、prefix 讓測試換成假的 tailscale；正式用法不帶。
 */
export function runTailscale(args, { command = 'tailscale', prefix = [], timeoutMs = TIMEOUT_MS } = {}) {
  const result = spawnSync(command, [...prefix, ...args], {
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') return { ok: false, reason: 'missing' };
    if (result.error.code === 'ETIMEDOUT') return { ok: false, reason: 'timeout' };
    return { ok: false, reason: 'spawn', code: result.error.code ?? '不明的錯誤' };
  }
  if (result.status === 0) return { ok: true };
  return { ok: false, reason: 'exit', code: result.status ?? result.signal ?? '不明' };
}

/** 給人看的一行，不含任何 tailscale 的輸出。 */
export function describeResult(action, result) {
  const what = action === 'on' ? `接上 ${PROBE_HTTPS_PORT} 埠的轉送` : `拿掉 ${PROBE_HTTPS_PORT} 埠的轉送`;
  if (result.ok) {
    return action === 'on'
      ? `${what}：成功。iPhone、iPad 開「這台電腦的完整網址:${PROBE_HTTPS_PORT}」（網址在 Tailscale App 裡點這台電腦看；不要貼給 AI）`
      : `${what}：成功`;
  }
  if (result.reason === 'missing') return `${what}：失敗，找不到 tailscale 指令（先照 installer/README.md 第 1 步裝 Tailscale）`;
  if (result.reason === 'timeout') return `${what}：${TIMEOUT_MS / 1000} 秒沒有結束，已停掉。多半是私人網路還沒開 HTTPS：先照 installer/README.md 第 3 步打開`;
  if (result.reason === 'spawn') return `${what}：失敗，執行不了 tailscale（${result.code}）`;
  return `${what}：失敗，tailscale 以 ${result.code} 結束（輸出不印，可能帶著網址）。使用者可以自己在終端機重跑一次看原因`;
}

function main(argv) {
  const [action, ...rest] = argv;
  if (action !== 'on' && action !== 'off') {
    console.error('用法：node tools/probes/device/serve.mjs on [--port 8787] | off');
    return 2;
  }
  let port = DEFAULT_TARGET_PORT;
  if (rest.length) {
    const value = Number(rest[1]);
    if (action !== 'on' || rest[0] !== '--port' || rest.length !== 2 || !Number.isInteger(value) || value < 1024 || value > 65535) {
      console.error('用法：node tools/probes/device/serve.mjs on [--port 8787] | off（埠是 1024～65535 的整數）');
      return 2;
    }
    port = value;
  }
  const result = runTailscale(serveArgs(action, port));
  const line = describeResult(action, result);
  if (result.ok) console.log(line);
  else console.error(line);
  return result.ok ? 0 : 1;
}

/** 是不是直接執行這個檔：兩邊都換成真正的路徑再比（經符號連結或 junction 執行時也認得，和 repo 其他工具同一個寫法）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
