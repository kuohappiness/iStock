// Windows 服務的共用操作：一鍵更新（tools/update-server.mjs）重開服務、一鍵啟動（tools/start-server.mjs）啟動服務都用這裡。
// run(cmd, args) 回傳結束代碼；capture(cmd, args) 回傳 { code, stdout }。測試換成假的。
// 服務名稱由呼叫的人先用 SERVICE_NAME 檢查過（會放進 PowerShell 的指令裡）。
import { spawnSync } from 'node:child_process';

export const SERVICE_NAME = /^istock[a-z0-9-]{0,30}$/;

const VERBS = { Restart: '重開', Start: '啟動' };

export function defaultRun(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  return result.status ?? 1;
}

export function defaultCapture(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: result.status ?? 1, stdout: `${result.stdout ?? ''}`, stderr: `${result.stderr ?? ''}` };
}

/**
 * 服務現在的狀態：{ exists: false } 或 { exists: true, status: 'Running' | 'Stopped' | …, startType: 'Manual' | 'Automatic' | 'Disabled' }。
 * 查不到（PowerShell 失敗）時 status 是 undefined。
 */
export function queryWindowsService(name, capture) {
  const { code, stdout } = capture('powershell.exe', ['-NoProfile', '-Command',
    `$s = Get-Service -Name ${name} -ErrorAction SilentlyContinue; if ($s) { "$($s.Status)|$($s.StartType)" } else { 'missing' }`]);
  const line = stdout.trim().split(/\r?\n/).pop() ?? '';
  if (code !== 0) return { exists: true, status: undefined, startType: undefined };
  if (line === 'missing') return { exists: false };
  const [status, startType] = line.split('|');
  return { exists: true, status: status || undefined, startType: startType || undefined };
}

/**
 * 重開（Restart）或啟動（Start）服務，回傳服務現在是不是在跑。
 * 1. 先用自己的帳號：installer/dev-service.ps1 給了伺服器的管理者（--operator-sid）啟動、停止這個服務的權限，
 *    不跳視窗，從別的裝置遠端操作電腦時也能用。
 * 2. 沒有權限（舊的安裝沒跑過 -Update）或沒成功，而且有人在電腦前（prompt）：改用系統管理員身分，跳出一次 Windows 的確認視窗。
 */
export function controlWindowsService(action, name, run, prompt, log) {
  const verb = VERBS[action];
  if (!verb) throw new Error(`不認得的動作：${action}`);
  const running = `if ((Get-Service -Name ${name}).Status -ne 'Running') { exit 1 }`;
  // 沒權限時的錯誤訊息很長、看起來像壞掉：接住，只回結束代碼。
  const direct = run('powershell.exe', ['-NoProfile', '-Command',
    `try { ${action}-Service -Name ${name} -ErrorAction Stop } catch { exit 2 }; ${running}`]);
  if (direct === 0) return true;
  if (!prompt) return false;
  log(`你的帳號還沒有${verb}這個服務的權限（或沒${verb}成功）：改用系統管理員身分，請在 Windows 的確認視窗按「是」。`);
  // 確認視窗按「否」時 Start-Process 丟錯：Stop 讓它變成 exit 1，不會往下看到舊的服務還在跑就當成功。
  const code = run('powershell.exe', ['-NoProfile', '-Command',
    `$ErrorActionPreference = 'Stop'; ` +
    `$p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-Command','${action}-Service -Name ${name}'; ` +
    `if ($p.ExitCode -ne 0) { exit 1 }; ${running}`]);
  return code === 0;
}
