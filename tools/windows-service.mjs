// Windows 服務的共用操作：一鍵更新（tools/update-server.mjs）重開服務、一鍵啟動（tools/start-server.mjs）啟動服務都用這裡。
// run(cmd, args) 回傳結束代碼；capture(cmd, args) 回傳 { code, stdout }。測試換成假的。
// 服務名稱由呼叫的人先用 SERVICE_NAME 檢查過（會放進 PowerShell 的指令裡）。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';

export const SERVICE_NAME = /^istock[a-z0-9-]{0,30}$/;

const VERBS = { Restart: '重開', Start: '啟動', Stop: '停止' };

export function defaultRun(cmd, args, cwd, vars = process.env) {
  const result = spawnSync(cmd, args, { cwd, env: vars, stdio: 'inherit' });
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
 * 重開（Restart）、啟動（Start）或停止（Stop）服務，回傳服務是不是到了該有的狀態（停止是 Stopped，其他是 Running）。
 * 1. 先用自己的帳號：installer/dev-service.ps1 給了伺服器的管理者（--operator-sid）啟動、停止這個服務的權限，
 *    不跳視窗，從別的裝置遠端操作電腦時也能用。
 * 2. 沒有權限（舊的安裝沒跑過 -Update）或沒成功，而且有人在電腦前（prompt）：改用系統管理員身分，跳出一次 Windows 的確認視窗。
 */
export function controlWindowsService(action, name, run, prompt, log) {
  const verb = VERBS[action];
  if (!verb) throw new Error(`不認得的動作：${action}`);
  const want = action === 'Stop' ? 'Stopped' : 'Running';
  const running = `if ((Get-Service -Name ${name}).Status -ne '${want}') { exit 1 }`;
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

const unescapeXml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** installer/dev-service.ps1 寫的服務設定（%ProgramData%\\iStock\\service\\<名稱>\\<名稱>.xml，一般帳號讀得到）；讀不到是 undefined。 */
export function readServiceXml(name, env = process.env, read = (path) => readFileSync(path, 'utf8')) {
  try { return read(win32.join(env.ProgramData || 'C:\\ProgramData', 'iStock', 'service', name, `${name}.xml`)); } catch { return undefined; }
}

/** 服務設定裡的一欄（<arguments>、<executable>），XML 的跳脫字還原；沒有是 undefined。 */
export function serviceXmlField(xml, field) {
  const raw = xml === undefined ? undefined : new RegExp(`<${field}>([^<]*)</${field}>`).exec(xml)?.[1];
  return raw === undefined ? undefined : unescapeXml(raw);
}

/** 服務用的 Node 不對時，給人看的修法（服務名稱由呼叫的人先檢查過）。 */
export const fixServiceNode = (name) =>
  `用系統管理員的 PowerShell 在 repo 的資料夾跑 powershell -ExecutionPolicy Bypass -File installer\\dev-service.ps1 -Name ${name} -Update，` +
  '服務就改用 repo 固定的 Node（安裝說明第 12 步）。';

/**
 * 用系統管理員身分跑 installer/dev-service.ps1 -Name <名稱> -Update（跳出一次 Windows 的確認視窗）：服務改用 repo 固定版本的 Node。
 * 要跑的指令用 -EncodedCommand 帶過去：repo 的路徑有中文、空白時不用再處理一層引號（Start-Process 的 -ArgumentList 不幫忙加引號）。
 * 失敗時那個視窗停著讓人看原因，按 Enter 才關。回傳成功與否（確認視窗按「否」也是 false）。服務名稱由呼叫的人先檢查過。
 */
export function updateServiceNode(name, repo, run) {
  const code = run('powershell.exe', ['-NoProfile', '-Command',
    `$ErrorActionPreference = 'Stop'; ` +
    `$p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${devServiceUpdateCommand(name, repo)}'; ` +
    `if ($p.ExitCode -ne 0) { exit 1 }`]);
  return code === 0;
}

/** 系統管理員身分的那個視窗要跑的指令（給 -EncodedCommand 的 base64；Windows 的測試不跳確認視窗、直接跑它）。 */
export function devServiceUpdateCommand(name, repo) {
  // PowerShell 把 ‘ ’ ‚ ‛ 也當單引號：一起重複一次（只跳脫 ' 的話，這類字會讓字串提早結束）。
  const script = win32.join(repo, 'installer', 'dev-service.ps1').replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&');
  const inner = `try { & '${script}' -Name ${name} -Update; exit 0 } ` +
    `catch { Write-Host $_.Exception.Message; Read-Host '服務的 Node 沒有換成（原因在上面），按 Enter 關閉'; exit 1 }`;
  return Buffer.from(inner, 'utf16le').toString('base64');
}

/**
 * 服務設定裡的那個 node 跑不跑得了這份 repo 的伺服器：用它執行 apps/server/src/node-version.ts，
 * 和伺服器啟動時的檢查是同一支（骨架回顧改善 6，S8）。版本不對的伺服器一啟動就停下，所以重開、啟動之前先查。
 * @returns {{ ok: true, unknown?: true } | { ok: false, reason: string }} 沒有設定檔（不是 dev-service.ps1 裝的）時 ok、unknown
 */
export function checkServiceNode(name, { repo, env = process.env, read, capture = defaultCapture } = {}) {
  const node = serviceXmlField(readServiceXml(name, env, read), 'executable');
  if (!node) return { ok: true, unknown: true };
  const result = capture(node, [join(repo, 'apps', 'server', 'src', 'node-version.ts')], repo);
  if (result.code === 0) return { ok: true };
  // exit 3 是版本不對：第一句是「iStock 的伺服器要 Node …，現在是 …」，不帶路徑。其他的（找不到 node、太舊跑不了 .ts）只說結束代碼。
  const said = /^iStock 的伺服器要 Node [^\n：]{1,80}/.exec(result.stderr ?? '')?.[0];
  return { ok: false, reason: result.code === 3 && said ? said : `服務設定裡的 Node 跑不了伺服器的版本檢查（結束代碼 ${result.code}）` };
}
