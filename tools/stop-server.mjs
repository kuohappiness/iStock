// 伺服器那台的一鍵關閉（開發期間）：點兩下 installer/istock-stop.cmd，或在控制面板（installer/istock.cmd）按「關閉」，就停掉 iStock 的 Windows 服務。
// 用法（在 repo 的資料夾，先接好 toolchain 的 PATH）：pnpm istock-stop [--service <服務名稱>] [--yes]
// 做的事：
// 1. 查服務：沒有這個服務、或本來就停著，就說一聲、不做別的。
// 2. 盤中（台北時間週一到週五 08:30～13:45）先問一次：關掉之後手機、平板連不上、到價提醒也不會響。--yes 不問。
//    沒有人在電腦前（stdin 不是終端機）而且沒加 --yes：盤中不關。
// 3. 停止：先用自己的帳號（dev-service.ps1 給了伺服器的管理者停止這個服務的權限），
//    不行而且有人在電腦前，才改用系統管理員身分（跳出一次 Windows 的確認視窗）；做法在 tools/windows-service.mjs。
// 只用 Node 內建的模組。
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { inTradingHours } from './update-server.mjs';
import { controlWindowsService, defaultCapture, defaultRun, queryWindowsService, SERVICE_NAME } from './windows-service.mjs';

/**
 * 關閉一次。測試會換掉 run（停止服務）、capture（查服務）、ask（盤中的確認）、now 與 platform。
 * 回傳 { status: 'refused' | 'missing' | 'stopped-already' | 'postponed' | 'failed' | 'stopped' }。
 */
export async function stop({
  service = 'istock', yes = false, interactive = true, now = new Date(), platform = process.platform,
  run = defaultRun, capture = defaultCapture, ask = askYesNo, log = (line) => console.log(line),
} = {}) {
  if (!SERVICE_NAME.test(service)) { log(`服務名稱不對：${service}（要是 istock 開頭的小寫英數字與 -）`); return { status: 'refused' }; }
  if (platform !== 'win32') { log('一鍵關閉只在 Windows 的伺服器那台用（停止 Windows 服務）。'); return { status: 'refused' }; }

  const before = queryWindowsService(service, capture);
  if (!before.exists) {
    log(`這台電腦沒有叫 ${service} 的服務：沒有東西要關。`);
    return { status: 'missing' };
  }
  if (before.status === 'Stopped') {
    log('伺服器本來就關著。');
    return { status: 'stopped-already' };
  }
  if (inTradingHours(now) && !yes) {
    if (!interactive) {
      log('現在是盤中，沒有關。確定現在要關的話加 --yes 再跑一次。');
      return { status: 'postponed' };
    }
    const ok = await ask('現在是盤中，關掉之後手機、平板連不上，到價提醒也不會響。確定要關嗎？(y/N) ');
    if (!ok) { log('沒有關。'); return { status: 'postponed' }; }
  }
  log('關閉伺服器…');
  if (!controlWindowsService('Stop', service, run, interactive, log)) {
    log(interactive
      ? `伺服器沒有關成功（Windows 的確認視窗按了「否」，或服務停不下來）。請用系統管理員的 PowerShell 跑 Stop-Service ${service}。`
      : `伺服器沒有關成功（你的帳號沒有停止這個服務的權限，或服務停不下來）。給權限：在電腦前用系統管理員的 PowerShell 跑一次 ` +
        `installer\\dev-service.ps1 -Name ${service} -Update；或直接跑 Stop-Service ${service}。`);
    return { status: 'failed' };
  }
  log('伺服器關掉了。要再開：點一鍵啟動，或在控制面板按「開始」。');
  log('提醒：每天 18:00 後自動補當天的資料（官方日 K 等），要伺服器開著才會做；沒做到的，下次開著時補。');
  return { status: 'stopped' };
}

async function askYesNo(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(question)).trim()); } finally { rl.close(); }
}

function parseArgs(argv) {
  const options = { service: 'istock', yes: false, interactive: process.stdin.isTTY === true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--service' && argv[i + 1]) options.service = argv[++i];
    else if (arg === '--yes') options.yes = true;
    else throw new Error(`不認得的參數：${arg}（用法：pnpm istock-stop [--service <名稱>] [--yes]）`);
  }
  return options;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const result = await stop(parseArgs(process.argv.slice(2)));
    process.exitCode = result.status === 'stopped' || result.status === 'stopped-already' ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
