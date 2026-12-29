// Linux 部署准不准用真的券商金鑰（docs/tasks/linux-host.md 第 4 段）：下單鎖要用真的金鑰登入一次才驗得到，驗過之前先擋著。
// - closed 不准（平常就是這個）；trial 准許驗一次：可以存看盤的金鑰、啟動來源，過了 TRIAL_MS 自己變回不准；open 驗過了，帳務的金鑰與收集也准。
// - 只有主機的終端機打得開（manager/cli.ts 的 keys allow 叫 allowKeyTrial）：伺服器、管家與面板都不叫它，面板只看得到現在是哪一種。
//   trial 變成 open 只有 check-source 全部通過時；下單鎖沒開就馬上關回去（sources/sinopac.ts）。
// - 記在伺服器資料夾的 real-keys.json。不在、讀不到、看不懂、權限或擁有者不對、時間在未來，都當成不准。關上就是刪掉這個檔。
// 只用 Node 內建的模組：管家在外部套件裝好之前就要讀得到。
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import type { KeyGate, KeyGateState } from '../types.ts';

export const KEY_GATE_FILE = 'real-keys.json';
/** 💡 准許驗一次有多久：申請好的金鑰存進去、登入、跑 check-source，有問題還來得及再試一兩次。 */
export const TRIAL_MS = 60 * 60_000;
/** 時鐘往回調一點點不算。 */
const FUTURE_MS = 60_000;
const FILE_MAX = 200;

const gateFile = (dataDir: string) => posix.join(dataDir, KEY_GATE_FILE);

/** 現在是哪一種；trial 另外說到什麼時候（epoch 毫秒）。 */
export function readKeyGate(dataDir: string, nowMs = Date.now()): KeyGateState {
  const closed: KeyGateState = { kind: 'closed' };
  let fd: number;
  try { fd = openSync(gateFile(dataDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return closed; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600 || stat.size > FILE_MAX) return closed;
    const buffer = Buffer.alloc(stat.size);
    const saved = /^\{"v":1,"state":"(trial|open)","since":(\d{1,15})\}$/.exec(buffer.toString('utf8', 0, readSync(fd, buffer, 0, stat.size, 0)));
    if (!saved) return closed;
    const since = Number(saved[2]);
    if (since > nowMs + FUTURE_MS) return closed;
    if (saved[1] === 'open') return { kind: 'open' };
    return nowMs < since + TRIAL_MS ? { kind: 'trial', until: since + TRIAL_MS } : closed;
  } catch { return closed; } finally { closeSync(fd); }
}

/** 先寫暫存檔、寫進硬碟再換上去。 */
function write(dataDir: string, state: 'trial' | 'open', nowMs: number): void {
  const temporary = `${gateFile(dataDir)}.tmp`;
  rmSync(temporary, { force: true });
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    fchmodSync(fd, 0o600); // umask 可能拿掉了自己的權限
    writeFileSync(fd, JSON.stringify({ v: 1, state, since: Math.floor(nowMs) }));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(temporary, gateFile(dataDir));
}

/** 准許驗一次。只給主機的終端機用。已經驗過的不動；還在驗的從現在重新算。 */
export function allowKeyTrial(dataDir: string, nowMs = Date.now()): KeyGateState {
  if (readKeyGate(dataDir, nowMs).kind !== 'open') write(dataDir, 'trial', nowMs);
  return readKeyGate(dataDir, nowMs);
}

/** 驗過了：只有正在驗的才會變成准許，回現在是不是准許了。 */
export function passKeyTrial(dataDir: string, nowMs = Date.now()): boolean {
  if (readKeyGate(dataDir, nowMs).kind === 'trial') write(dataDir, 'open', nowMs);
  return readKeyGate(dataDir, nowMs).kind === 'open';
}

/** 關上：從現在起不准，正在跑的來源幾秒內停。空間滿了也關得上。 */
export function closeKeyGate(dataDir: string): void {
  rmSync(gateFile(dataDir), { force: true });
}

/** 給伺服器的：讀得到、關得上，打不開。刪不掉檔時這次啟動之內照樣當成關上了。 */
export function createKeyGate(dataDir: string): KeyGate {
  let shut = false;
  return {
    state: () => (shut ? { kind: 'closed' } : readKeyGate(dataDir)),
    pass: () => !shut && passKeyTrial(dataDir),
    close() {
      try { closeKeyGate(dataDir); } catch { shut = true; }
    },
  };
}
