// 控制面板的「裝置」頁（installer/istock-panel.ps1，安裝說明第 16 步）：產生配對碼、列出配對過的裝置、撤銷一台。
// 經 admin-cli 的 --json 跟正在跑的伺服器講話，用的是跑這支的帳號（和手動打 istock-admin 一樣的權限）；
// 伺服器的資料夾從服務設定讀（和一鍵啟動同一個）。輸出只有一行 JSON 給面板讀：
//   {"ok":true,"result":…} 或 {"ok":false,"error":"給人看的一句話"}
// 配對碼只在這一行裡（面板顯示），不寫檔、不進 log。錯誤訊息只轉 admin-cli 自己寫的那種（它不印路徑、網址、金鑰）；
// Node 沒接住的例外（第一行帶檔案路徑）不轉，改寫「伺服器沒有回應」。
// 伺服器給的時間都是微秒（apps/server/src/server.ts 的 systemNow），這裡先換成毫秒再算。
// 裝置的名字（使用者自己取的，同一種裝置有好幾台時用來分辨）只存在這台電腦、這個帳號的 %APPDATA%\iStock\device-names.json，
// 不送到伺服器：伺服器的名稱會印在 istock-admin 的輸出與 log，不能帶人名（apps/server/src/net/devices.ts 開頭）。
// 名字經命令列傳進來時用 base64url（只有英數字、- 與 _），cmd.exe 不會把它當成特殊字元。
// 用法（面板經 installer\istock-devices.cmd 叫）：node tools/panel-devices.mjs pair|devices|revoke <裝置代號>|rename <裝置代號> [<名字的 base64url>]
//   [--service <名稱>] [--data-dir <資料夾>]
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serviceDataDir } from './start-server.mjs';
import { SERVICE_NAME } from './windows-service.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_CLI = join(REPO, 'apps', 'server', 'src', 'admin-cli.ts');
/** 伺服器給的裝置代號：18 個小寫十六進位字（apps/server/src/net/devices.ts）。 */
const DEVICE_ID = /^[0-9a-f]{18}$/;
/** admin-cli 最多等這麼久（管理通道的指令本身沒有時限；面板等 60 秒，這裡先結束）。 */
const CALL_TIMEOUT_MS = 20_000;
/** 名字最多幾個字（中文、英文都算一個字）。 */
export const NAME_MAX = 20;
/** 微秒換毫秒。 */
const ms = (micros) => (typeof micros === 'number' ? Math.floor(micros / 1000) : null);

function captureWithTimeout(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: CALL_TIMEOUT_MS, windowsHide: true });
  return { code: result.status ?? 1, stdout: `${result.stdout ?? ''}`, stderr: `${result.stderr ?? ''}` };
}

/** admin-cli 的錯誤訊息能不能照轉：它自己處理的錯誤（結束代碼 1、2）不帶路徑；看起來像路徑或堆疊的不轉。 */
export function readableError(code, stderr) {
  const line = stderr.split(/\r?\n/).map((x) => x.trim()).find(Boolean);
  if ((code === 1 || code === 2) && line && !/file:|node:|[A-Za-z]:\\|\/[\w.-]+\/|\bat\s/.test(line)) return line;
  return `伺服器沒有回應（代碼 ${code}）`;
}

/** 名字檔的位置：這個帳號的 %APPDATA%\iStock\device-names.json；沒有 APPDATA 時是 undefined。 */
export function namesFile(env) {
  return env.APPDATA ? join(env.APPDATA, 'iStock', 'device-names.json') : undefined;
}
/** 讀名字（裝置代號 → 名字）；檔不在、壞了都當沒有，只收代號與名字都合格的。 */
export function loadNames(file) {
  if (!file) return {};
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
  const names = {};
  for (const [id, name] of Object.entries(data?.names ?? {})) {
    if (DEVICE_ID.test(id) && typeof name === 'string' && cleanName(name) === name && name) names[id] = name;
  }
  return names;
}
/** 存名字：先寫暫存檔再換名，寫到一半不會留下壞掉的檔。 */
export function saveNames(file, names) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, names }, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}
/** 名字整理：先拿掉控制字元與看不見的字元（空白類除外），再把連續的空白（含換行、Tab）變一個空格、去掉前後空白，最多 NAME_MAX 個字。 */
export function cleanName(text) {
  return [...text.replace(/(?!\s)[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/gu, ' ').trim()].slice(0, NAME_MAX).join('').trim();
}
/** base64url 的名字解回文字；不是合格的 base64url 或不是 UTF-8 就回 undefined。 */
export function decodeName(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{0,200}$/.test(encoded) || encoded.length % 4 === 1) return undefined;
  const bytes = Buffer.from(encoded, 'base64url');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return undefined; }
}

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

/**
 * 伺服器給的裝置清單（時間是微秒）整理成面板直接顯示的樣子：還能用的在前、最近連線的在前；撤銷過的只算台數。
 * pairedMs 給面板判斷「配對碼產生之後才配的」（同一台電腦的時鐘）。
 */
export function shapeDevices(list, now, names = {}) {
  const active = list.filter((d) => !d.revoked)
    .map((d) => ({ d, created: ms(d.createdAt) ?? 0, seen: ms(d.lastSeenAt) }))
    .sort((a, b) => (b.seen ?? b.created) - (a.seen ?? a.created))
    .map(({ d, created, seen }) => ({ id: d.id, label: d.label, name: names[d.id] ?? '', paired: clock(created), pairedMs: created, lastSeen: ago(seen, now) }));
  return { devices: active, revoked: list.length - active.length };
}

/**
 * 跑一個指令，回傳要印的那個物件。測試會換掉 capture（跑 admin-cli）、read（讀服務設定）與 now。
 */
export function run(argv, { capture = captureWithTimeout, env = process.env, read = undefined, now = Date.now() } = {}) {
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
  // rename 的名字可以不給（面板清空名字時不送空參數：cmd.exe 會把它吃掉），就是拿掉名字。
  const wants = { pair: [0], devices: [0], revoke: [1], rename: [1, 2] }[command ?? ''];
  if (!wants?.includes(rest.length - 1)) return { ok: false, error: '不認得的指令' };
  if (wants[0] > 0 && !DEVICE_ID.test(id)) return { ok: false, error: '裝置代號不對' };
  const file = namesFile(env);
  // 改名不用伺服器開著：只改這台電腦上的檔。
  if (command === 'rename') {
    const decoded = extra.length ? decodeName(extra[0]) : '';
    if (decoded === undefined) return { ok: false, error: '名字看不懂' };
    if (!file) return { ok: false, error: '找不到存名字的資料夾' };
    const name = cleanName(decoded);
    const names = loadNames(file);
    if (name) names[id] = name;
    else delete names[id];
    saveNames(file, names);
    return { ok: true, result: { name } };
  }

  const dir = dataDir ?? serviceDataDir(service, env, read);
  const args = [ADMIN_CLI, command, ...(id ? [id] : []), '--json', '--data-dir', dir];
  const out = capture(process.execPath, args, REPO);
  if (out.code !== 0) return { ok: false, error: readableError(out.code, out.stderr) };
  let result;
  try {
    result = JSON.parse(out.stdout.trim().split(/\r?\n/).at(-1) ?? '');
  } catch {
    return { ok: false, error: '看不懂伺服器的回應' };
  }
  if (command === 'pair') {
    if (typeof result?.code !== 'string' || typeof result?.expiresAt !== 'number') return { ok: false, error: '看不懂伺服器的回應' };
    const expires = ms(result.expiresAt);
    // issued：這組碼是什麼時候拿到的；面板用它分辨之後才配好的裝置（裝置的 pairedMs 不早於它）。
    return { ok: true, result: { code: result.code, seconds: Math.max(0, Math.round((expires - now) / 1000)), until: clock(expires), issued: now } };
  }
  if (command === 'devices') {
    if (!Array.isArray(result)) return { ok: false, error: '看不懂伺服器的回應' };
    const names = loadNames(file);
    const shaped = shapeDevices(result, now, names);
    // 伺服器說已經撤銷的（包括用 istock-admin 撤銷的）名字順手刪掉；寫不了就算了。
    // 只刪撤銷的：名字檔整個帳號一份，別的服務的裝置不在這份清單裡，不能當成不在了。
    const gone = new Set(result.filter((d) => d?.revoked).map((d) => d.id));
    const stale = Object.keys(names).filter((x) => gone.has(x));
    if (file && stale.length) {
      for (const x of stale) delete names[x];
      try { saveNames(file, names); } catch { /* 下次再刪 */ }
    }
    return { ok: true, result: shaped };
  }
  // 撤銷了：這台的名字也拿掉（之後重新配對是另一個代號）。
  const names = loadNames(file);
  if (file && id in names) {
    delete names[id];
    try { saveNames(file, names); } catch { /* 名字沒刪到不影響撤銷 */ }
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
