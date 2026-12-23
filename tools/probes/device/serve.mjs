// 代跑 `tailscale serve`，把探針接上或拿掉 8443 埠的 HTTPS 轉送（骨架第 2 段）。
// 用法：node tools/probes/device/serve.mjs on [--port 8787]
//       node tools/probes/device/serve.mjs off
//       node tools/probes/device/serve.mjs on --product   （第 7 段：產品的伺服器，443 埠轉到 127.0.0.1:8700）
//       node tools/probes/device/serve.mjs off --product
// - tailscale 成功時會印出這台電腦的完整私人網址（名稱.私人網路的網域）；這支不接它的輸出，只印成功或失敗與結束代碼，
//   AI 在使用者的電腦上執行時也看不到網址（第 2 段獨立查核 M1）。
// - 私人網路還沒開 HTTPS 時，tailscale 會停下來等人去管理頁面按，或印完說明就以 0 結束、什麼都沒設（看控制端怎麼回）。
//   所以設時限（逾時就停掉），而且結束代碼是 0 也不算數：再讀一次 `tailscale serve status --json`（只在行程裡解析、不印），
//   on 要讀得到「8443 是 HTTPS、轉到 http://127.0.0.1:<埠>」，off 要讀不到 8443 才算成功（第 2 段獨立查核第 2 輪 S1）。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PROBE_HTTPS_PORT = 8443;
export const DEFAULT_TARGET_PORT = 8787;
/** 產品的伺服器（apps/server 的預設埠）與它對外的 HTTPS 埠（installer/README.md 第 10 步）。 */
export const PRODUCT_TARGET_PORT = 8700;
export const PRODUCT_HTTPS_PORT = 443;
const TIMEOUT_MS = 30_000;

/** `tailscale` 的參數：on 轉到本機的探針，off 拿掉這個埠的轉送。 */
export function serveArgs(action, targetPort = DEFAULT_TARGET_PORT, httpsPort = PROBE_HTTPS_PORT) {
  if (action === 'on') return ['serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${targetPort}`];
  if (action === 'off') return ['serve', `--https=${httpsPort}`, 'off'];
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

/**
 * 讀 `tailscale serve status --json`，只在行程裡解析。回傳 { ok: true, config } 或 { ok: false }（讀不到、讀不懂都不猜）。
 */
export function readServeConfig({ command = 'tailscale', prefix = [], timeoutMs = 10_000 } = {}) {
  const result = spawnSync(command, [...prefix, 'serve', 'status', '--json'], {
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true,
  });
  if (result.error || result.status !== 0) return { ok: false };
  try {
    const text = result.stdout.trim();
    const config = text === '' ? {} : JSON.parse(text);
    return config && typeof config === 'object' && !Array.isArray(config) ? { ok: true, config } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** 設定裡那個 HTTPS 埠（預設 8443）的狀態：'forward'（HTTPS、轉到本機的這個埠）、'other'（有那個埠但不是這條）、'none'（沒有）。 */
export function forwardState(config, targetPort, httpsPort = PROBE_HTTPS_PORT) {
  const suffix = `:${httpsPort}`;
  const tcp = config?.TCP?.[httpsPort];
  const webs = Object.entries(config?.Web ?? {}).filter(([key]) => key.endsWith(suffix)).map(([, web]) => web);
  if (!tcp && webs.length === 0) return 'none';
  const want = `http://127.0.0.1:${targetPort}`;
  return tcp?.HTTPS === true && webs.some((web) => web?.Handlers?.['/']?.Proxy === want) ? 'forward' : 'other';
}

/** 接上或拿掉，再讀回設定確認。回傳 { ok, line }：line 是給人看的一行，不含任何 tailscale 的輸出。 */
export function serve(action, targetPort = DEFAULT_TARGET_PORT, options = {}, httpsPort = PROBE_HTTPS_PORT) {
  const ran = runTailscale(serveArgs(action, targetPort, httpsPort), options);
  // on 失敗就停在這裡；off 失敗（例如本來就沒有）照樣讀設定，以設定為準。
  if (!ran.ok && action === 'on') return { ok: false, line: describeResult(action, ran, httpsPort) };
  if (!ran.ok && ran.reason !== 'exit') return { ok: false, line: describeResult(action, ran, httpsPort) };
  const read = readServeConfig(options);
  const what = action === 'on' ? `接上 ${httpsPort} 埠的轉送` : `拿掉 ${httpsPort} 埠的轉送`;
  if (!read.ok) return { ok: false, line: `${what}：tailscale 回報${ran.ok ? '成功' : `以 ${ran.code} 結束`}，但讀不回設定（tailscale serve status --json）確認，不算成功。先看系統匣的 Tailscale 圖示是不是已連線` };
  const state = forwardState(read.config, targetPort, httpsPort);
  if (action === 'on') {
    if (state === 'forward') return { ok: true, line: describeResult('on', { ok: true }, httpsPort) };
    return { ok: false, line: `${what}：tailscale 回報成功，但設定裡沒有這條轉送。多半是私人網路還沒開 HTTPS：先照 installer/README.md 第 3 步打開` };
  }
  if (state === 'none') return { ok: true, line: describeResult('off', { ok: true }, httpsPort) };
  return { ok: false, line: `${what}：失敗，設定裡 ${httpsPort} 埠的轉送還在${ran.ok ? '' : `（tailscale 以 ${ran.code} 結束）`}` };
}

/** 給人看的一行，不含任何 tailscale 的輸出。 */
export function describeResult(action, result, httpsPort = PROBE_HTTPS_PORT) {
  const what = action === 'on' ? `接上 ${httpsPort} 埠的轉送` : `拿掉 ${httpsPort} 埠的轉送`;
  if (result.ok) {
    const address = httpsPort === PRODUCT_HTTPS_PORT ? '這台電腦的完整網址' : `這台電腦的完整網址:${httpsPort}`;
    return action === 'on'
      ? `${what}：成功。iPhone、iPad 開「${address}」（網址在 Tailscale App 裡點這台電腦看；不要貼給 AI）`
      : `${what}：成功`;
  }
  if (result.reason === 'missing') return `${what}：失敗，找不到 tailscale 指令（先照 installer/README.md 第 1 步裝 Tailscale）`;
  if (result.reason === 'timeout') return `${what}：${TIMEOUT_MS / 1000} 秒沒有結束，已停掉。多半是私人網路還沒開 HTTPS：先照 installer/README.md 第 3 步打開`;
  if (result.reason === 'spawn') return `${what}：失敗，執行不了 tailscale（${result.code}）`;
  return `${what}：失敗，tailscale 以 ${result.code} 結束（輸出不印，可能帶著網址）。先看系統匣的 Tailscale 圖示是不是已連線。使用者可以自己在終端機重跑一次看原因`;
}

function main(argv) {
  const [action, ...rest] = argv;
  if (action !== 'on' && action !== 'off') {
    console.error('用法：node tools/probes/device/serve.mjs on [--port 8787] | off；產品的伺服器加 --product');
    return 2;
  }
  if (rest.length === 1 && rest[0] === '--product') {
    const result = serve(action, PRODUCT_TARGET_PORT, {}, PRODUCT_HTTPS_PORT);
    (result.ok ? console.log : console.error)(result.line);
    return result.ok ? 0 : 1;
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
  const { ok, line } = serve(action, port);
  if (ok) console.log(line);
  else console.error(line);
  return ok ? 0 : 1;
}

/** 是不是直接執行這個檔：兩邊都換成真正的路徑再比（經符號連結或 junction 執行時也認得，和 repo 其他工具同一個寫法）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
