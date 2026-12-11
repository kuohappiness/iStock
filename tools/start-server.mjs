// 伺服器那台的一鍵啟動（開發期間）：點兩下 installer/istock-start.cmd（可以放成桌面捷徑）就啟動 iStock 的 Windows 服務、印出伺服器的狀態。
// 用法（在 repo 的資料夾，先接好 toolchain 的 PATH）：pnpm istock-start [--service <服務名稱>] [--data-dir <資料夾>]
// 做的事：
// 1. 查服務：沒有這個服務、或被停用了，就說怎麼辦、不做別的。
// 2. 已經在跑就不動；停著就啟動：先用自己的帳號（dev-service.ps1 給了伺服器的管理者啟動這個服務的權限），
//    不行而且有人在電腦前，才改用系統管理員身分（跳出一次 Windows 的確認視窗）；做法在 tools/windows-service.mjs。
// 3. 等伺服器的管理通道回應（最多約 30 秒），印出 istock-admin status（能不能服務、配對了幾台…，不印金鑰）。
// 不改服務的啟動方式：要不要開機自動啟動由使用者決定（安裝說明第 11 步的 -AutoStart）。
// 沒有人在電腦前（stdin 不是終端機，例如從別的裝置遠端操作電腦時）：不跳確認視窗。
// 只用 Node 內建的模組。
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { controlWindowsService, defaultCapture, defaultRun, queryWindowsService, SERVICE_NAME } from './windows-service.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_CLI = join(REPO, 'apps', 'server', 'src', 'admin-cli.ts');

const unescapeXml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/**
 * 伺服器的資料夾：dev-service.ps1 寫的服務設定（%ProgramData%\iStock\service\<名稱>\<名稱>.xml，一般帳號讀得到）裡的 --data-dir；
 * 讀不到就用 dev-service.ps1 的預設（%ProgramData%\iStock\data\<名稱>）。
 */
export function serviceDataDir(name, env = process.env, read = (path) => readFileSync(path, 'utf8')) {
  const base = win32.join(env.ProgramData || 'C:\\ProgramData', 'iStock');
  try {
    const xml = read(win32.join(base, 'service', name, `${name}.xml`));
    const args = /<arguments>([^<]*)<\/arguments>/.exec(xml)?.[1];
    const dir = args && /--data-dir "([^"]+)"/.exec(unescapeXml(args))?.[1];
    if (dir) return dir;
  } catch { /* 沒有設定檔：用預設 */ }
  return win32.join(base, 'data', name);
}

/**
 * 啟動一次。測試會換掉 run（啟動服務）、capture（查服務、問伺服器的狀態）、sleep 與 platform。
 * 回傳 { status: 'refused' | 'missing' | 'disabled' | 'failed' | 'running' | 'started' | 'no-answer' }：
 * running 是本來就在跑，started 是這次啟動的；no-answer 是服務起來了、伺服器在時限內沒有回應。
 */
export async function start({
  service = 'istock', dataDir, interactive = true, platform = process.platform, env = process.env,
  run = defaultRun, capture = defaultCapture, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (line) => console.log(line), tries = 15, waitMs = 2000,
} = {}) {
  if (!SERVICE_NAME.test(service)) { log(`服務名稱不對：${service}（要是 istock 開頭的小寫英數字與 -）`); return { status: 'refused' }; }
  if (platform !== 'win32') { log('一鍵啟動只在 Windows 的伺服器那台用（啟動 Windows 服務）。'); return { status: 'refused' }; }

  const before = queryWindowsService(service, capture);
  if (!before.exists) {
    log(`這台電腦沒有叫 ${service} 的服務：先照安裝說明（installer\\README.md）第 11 步註冊服務。`);
    return { status: 'missing' };
  }
  if (before.startType === 'Disabled') {
    log(`服務 ${service} 被停用了，啟動不了：到「服務」（services.msc）把它的啟動類型改回「手動」再試。`);
    return { status: 'disabled' };
  }
  let status;
  if (before.status === 'Running') {
    log('伺服器本來就在跑，不用啟動。');
    status = 'running';
  } else {
    log('啟動伺服器…');
    if (!controlWindowsService('Start', service, run, interactive, log)) {
      log(interactive
        ? `伺服器沒有啟動成功（Windows 的確認視窗按了「否」，或服務起不來）。請用系統管理員的 PowerShell 跑 Start-Service ${service}。`
        : `伺服器沒有啟動成功（你的帳號沒有啟動這個服務的權限，或服務起不來）。給權限：在電腦前用系統管理員的 PowerShell 跑一次 ` +
          `installer\\dev-service.ps1 -Name ${service} -Update；或直接跑 Start-Service ${service}。`);
      return { status: 'failed' };
    }
    log('服務啟動了，等伺服器回應…');
    status = 'started';
  }

  // 服務在跑不代表伺服器好了（WinSW 在、node 可能還在開或一直重開）：問管理通道，回應了才算。
  const dir = dataDir ?? serviceDataDir(service, env);
  let last;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await sleep(waitMs);
    last = capture(process.execPath, [ADMIN_CLI, 'status', '--data-dir', dir], REPO);
    if (last.code === 0) {
      log('');
      log(last.stdout.trimEnd());
      log('');
      log('伺服器在跑了。');
      return { status };
    }
  }
  log(`服務在跑，但伺服器 ${Math.round((tries * waitMs) / 1000)} 秒內沒有回應：${(last?.stderr || last?.stdout || '').trim() || '（沒有訊息）'}`);
  log(`等一下再點一次；一直這樣的話，看服務的 log（${win32.join(env.ProgramData || 'C:\\ProgramData', 'iStock', 'service', service, 'logs')}）。`);
  return { status: 'no-answer' };
}

function parseArgs(argv) {
  const options = { service: 'istock', interactive: process.stdin.isTTY === true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--service' && argv[i + 1]) options.service = argv[++i];
    else if (arg === '--data-dir' && argv[i + 1]) options.dataDir = argv[++i];
    else throw new Error(`不認得的參數：${arg}（用法：pnpm istock-start [--service <名稱>] [--data-dir <資料夾>]）`);
  }
  return options;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const result = await start(parseArgs(process.argv.slice(2)));
    process.exitCode = result.status === 'running' || result.status === 'started' ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
