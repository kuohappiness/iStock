// 控制面板的「裝置」頁（installer/istock-panel.ps1，安裝說明第 16 步）：產生配對碼、列出配對過的裝置、撤銷一台。
// 經 admin-cli 的 --json 跟正在跑的伺服器講話，用的是跑這支的帳號（和手動打 istock-admin 一樣的權限）；
// 伺服器的資料夾從服務設定讀（和一鍵啟動同一個）。輸出只有一行 JSON 給面板讀：
//   {"ok":true,"result":…} 或 {"ok":false,"error":"給人看的一句話"}
// 配對碼只在這一行裡（面板顯示），不寫檔、不進 log。錯誤訊息照 admin-cli 印的（它本來就不印路徑、網址、金鑰）。
// 用法（面板經 installer\istock-devices.cmd 叫）：node tools/panel-devices.mjs pair|devices|revoke <裝置代號> [--service <名稱>] [--data-dir <資料夾>]
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serviceDataDir } from './start-server.mjs';
import { defaultCapture, SERVICE_NAME } from './windows-service.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_CLI = join(REPO, 'apps', 'server', 'src', 'admin-cli.ts');
/** 伺服器給的裝置代號：18 個小寫十六進位字（apps/server/src/net/devices.ts）。 */
const DEVICE_ID = /^[0-9a-f]{18}$/;

const pad = (n) => String(n).padStart(2, '0');
/** 本機時間的「12/11 21:13」。 */
export function clock(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** 多久以前：剛剛、5 分鐘前、3 小時前，超過一天寫日期時間；沒有寫「—」。 */
export function ago(ms, now) {
  if (ms === null || ms === undefined) return '—';
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return '剛剛';
  if (minutes < 60) return `${minutes} 分鐘前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小時前`;
  return clock(ms);
}

/** 伺服器給的裝置清單整理成面板直接顯示的樣子：還能用的在前、最近連線的在前；撤銷過的只算台數。 */
export function shapeDevices(list, now) {
  const active = list.filter((d) => !d.revoked)
    .sort((a, b) => (b.lastSeenAt ?? b.createdAt) - (a.lastSeenAt ?? a.createdAt))
    .map((d) => ({ id: d.id, label: d.label, paired: clock(d.createdAt), lastSeen: ago(d.lastSeenAt, now) }));
  return { devices: active, revoked: list.length - active.length };
}

/**
 * 跑一個指令，回傳要印的那個物件。測試會換掉 capture（跑 admin-cli）、read（讀服務設定）與 now。
 */
export function run(argv, { capture = defaultCapture, env = process.env, read = undefined, now = Date.now() } = {}) {
  let service = 'istock';
  let dataDir;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--service' && argv[i + 1]) service = argv[++i];
    else if (argv[i] === '--data-dir' && argv[i + 1]) dataDir = argv[++i];
    else rest.push(argv[i]);
  }
  const [command, id, ...extra] = rest;
  if (!SERVICE_NAME.test(service)) return { ok: false, error: '服務名稱不對' };
  if (extra.length || !['pair', 'devices', 'revoke'].includes(command ?? '')) return { ok: false, error: '不認得的指令' };
  if ((command === 'revoke') !== (id !== undefined)) return { ok: false, error: '不認得的指令' };
  if (command === 'revoke' && !DEVICE_ID.test(id)) return { ok: false, error: '裝置代號不對' };

  const dir = dataDir ?? serviceDataDir(service, env, read);
  const args = [ADMIN_CLI, command, ...(id ? [id] : []), '--json', '--data-dir', dir];
  const out = capture(process.execPath, args, REPO);
  if (out.code !== 0) {
    const message = out.stderr.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return { ok: false, error: message || '伺服器沒有回應' };
  }
  let result;
  try {
    result = JSON.parse(out.stdout.trim().split(/\r?\n/).at(-1) ?? '');
  } catch {
    return { ok: false, error: '看不懂伺服器的回應' };
  }
  if (command === 'pair') {
    if (typeof result?.code !== 'string' || typeof result?.expiresAt !== 'number') return { ok: false, error: '看不懂伺服器的回應' };
    return { ok: true, result: { code: result.code, seconds: Math.max(0, Math.round((result.expiresAt - now) / 1000)), until: clock(result.expiresAt) } };
  }
  if (command === 'devices') {
    if (!Array.isArray(result)) return { ok: false, error: '看不懂伺服器的回應' };
    return { ok: true, result: shapeDevices(result, now) };
  }
  return { ok: true, result: { revoked: 1 } };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  let answer;
  try {
    answer = run(process.argv.slice(2));
  } catch {
    answer = { ok: false, error: '出錯了，沒有做' };
  }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exitCode = answer.ok ? 0 : 1;
}
