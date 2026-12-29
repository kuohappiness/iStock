// 「Linux 部署」（docs/tasks/linux-host.md 3.1、3.2；run.ts 的 --deployment container）：伺服器跑在容器裡時，和一般 Linux（雲端開發、CI）不一樣的都在這裡。
// - 保管處是加密的檔（vault.ts），放在資料夾裡自己的 vault/（0700）；鑰匙檔在另一個儲存區。沒走這裡的 Linux 照舊一律拒存。
// - 對裝置的連線開在 Unix socket 上，不聽任何 TCP 埠。轉接的 Tailscale 在另一個容器、用另一個帳號，和伺服器共用一個群組：
//   資料夾 0750、socket 0660，擁有者都是伺服器，所以轉接的那邊連得到、放不了自己的 socket 進去；別的帳號連資料夾都進不去。
// - 真的券商金鑰要先在主機的終端機准許、驗過下單鎖才用得了（key-gate.ts）。
// - Tailscale 的轉送狀態讀那個容器寫的檔。伺服器碰不到 Tailscale 的控制通道，所以檔不見就是查詢失敗，不會自己跑指令。
import { chmodSync, closeSync, constants, fstatSync, lchownSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import type { ServeQuery } from '../../net/funnel.ts';
import { judgeServeFiles, SERVE_ERROR_FILE, SERVE_STATUS_FILE } from '../shared.ts';
import type { ServeFile } from '../shared.ts';
import type { DeviceSocket, Platform } from '../types.ts';
import { readSupportEnds, supportEndsSoon } from './host-facts.ts';
import { linux } from './index.ts';
import { createKeyGate } from './key-gate.ts';
import { createFileVault } from './vault.ts';

/** 對裝置的 socket、管家給控制面板的 socket：`tailscale serve` 只准轉到這兩個。 */
export const SERVER_SOCKET = 'server.sock';
export const MANAGER_SOCKET = 'manager.sock';
export const VAULT_DIR = 'vault';
export const VAULT_FILE = 'vault.json';
export const VAULT_KEY_FILE = 'vault.key';
const SOCKET_DIR_MODE = 0o750;
const SOCKET_MODE = 0o660;
/** Unix socket 的路徑最多 107 個位元組（sun_path 是 108，含結尾的 0）；更長的會被截短或拒絕。 */
const SOCKET_PATH_MAX = 107;
/** 狀態檔正常不到 1 KB。 */
const STATUS_FILE_MAX = 256 * 1024;
/** 兩個容器用同一台主機的時鐘，差幾秒就夠；放寬的話，時鐘往回跳時停止更新會更晚才看出來。 */
const STATUS_FUTURE_MAX_MS = 5_000;

export class DeviceSocketError extends Error {
  readonly code: 'SOCKET_PATH_TOO_LONG' | 'SOCKET_FOLDER' | 'SOCKET_BUSY';
  constructor(code: DeviceSocketError['code'], message: string) {
    super(message);
    this.name = 'DeviceSocketError';
    this.code = code;
  }
}

export interface ContainerPaths {
  dataDir: string;
  /** 只放鑰匙檔的資料夾（另一個儲存區，0700）。 */
  keyDir: string;
  /** 和轉接的容器共用的資料夾（0750）。兩個容器要掛在同一個路徑：狀態檔寫的是那邊看到的路徑。 */
  socketDir: string;
  /** 轉接的容器寫 Tailscale 狀態的資料夾（這邊只讀）。 */
  serveStatusDir: string;
}

export interface ContainerDeployment {
  platform: Platform;
  deviceSocket: DeviceSocket;
  /** 作業系統停止安全更新的那一天，快到（或過了）才有。 */
  supportEnds(): string | undefined;
}

const octal = (mode: number) => mode.toString(8).padStart(4, '0');

/** 共用的資料夾：真的資料夾（不是捷徑）、是自己的、剛好 0750。不對時回原因。 */
function folderProblem(dir: string): string | undefined {
  let stat;
  try { stat = lstatSync(dir); } catch (error) { return `讀不到放 socket 的資料夾（${(error as NodeJS.ErrnoException).code ?? '不明的錯誤'}）`; }
  if (!stat.isDirectory()) return '放 socket 的地方不是資料夾';
  if (stat.uid !== process.geteuid!()) return '放 socket 的資料夾不是自己的';
  const mode = stat.mode & 0o777;
  return mode === SOCKET_DIR_MODE ? undefined : `放 socket 的資料夾權限 ${octal(mode)}（要 ${octal(SOCKET_DIR_MODE)}）`;
}

/** 這個程序在聽幾個 TCP 埠（IPv4 與 IPv6）；讀不到是 undefined。 */
export function listeningTcpPorts(proc = '/proc'): number | undefined {
  try {
    const own = new Set<string>();
    for (const fd of readdirSync(posix.join(proc, 'self/fd'))) {
      // 列資料夾用的那個 fd 這時已經關了。
      try { own.add(readlinkSync(posix.join(proc, 'self/fd', fd))); } catch { /* 剛關掉的 */ }
    }
    let count = 0;
    for (const table of ['tcp', 'tcp6']) {
      let text: string;
      // 沒有開 IPv6 的主機沒有 tcp6。
      try { text = readFileSync(posix.join(proc, 'self/net', table), 'utf8'); } catch (error) { if (table === 'tcp6') continue; throw error; }
      for (const line of text.split('\n').slice(1)) {
        const field = line.trim().split(/\s+/);
        if (field[3] === '0A' && own.has(`socket:[${field[9]}]`)) count++;
      }
    }
    return count;
  } catch {
    return undefined;
  }
}

/** 一個 TCP 埠都沒有在聽才算對；讀不到不算。 */
export function noTcpPorts(proc?: string): { ok: boolean; detail: string } {
  const count = listeningTcpPorts(proc);
  return { ok: count === 0, detail: count === undefined ? '讀不到這個程序開了哪些埠' : count === 0 ? '一個都沒有' : `有 ${count} 個` };
}

/** `tailscale serve` 只准轉到這兩個（狀態裡的寫法）。 */
export const forwardsOf = (dir: string): readonly string[] => [SERVER_SOCKET, MANAGER_SOCKET].map((name) => `unix:${posix.join(dir, name)}`);

/** 共用的資料夾裡的一個 socket：伺服器與管家（控制面板）各一個，檢查與權限一樣。 */
export function sharedSocket(dir: string, name: typeof SERVER_SOCKET | typeof MANAGER_SOCKET): Pick<DeviceSocket, 'path' | 'prepare' | 'secure'> {
  const path = posix.join(dir, name);
  return {
    path,
    async prepare() {
      if (Buffer.byteLength(posix.join(dir, MANAGER_SOCKET)) > SOCKET_PATH_MAX) throw new DeviceSocketError('SOCKET_PATH_TOO_LONG', '放 socket 的資料夾路徑太長');
      const problem = folderProblem(dir);
      if (problem) throw new DeviceSocketError('SOCKET_FOLDER', problem);
      // 不在共用的群組裡，開好之後就換不了 socket 的群組：先說，不要等來源都登入了才失敗。
      const { gid } = lstatSync(dir);
      if (process.geteuid!() !== 0 && gid !== process.getegid!() && !process.getgroups!().includes(gid)) throw new DeviceSocketError('SOCKET_FOLDER', '伺服器的帳號不在放 socket 的資料夾的群組裡');
      if ((await linux.clearStaleEndpoint(path)) === 'busy') throw new DeviceSocketError('SOCKET_BUSY', 'socket 已經有人在聽，或那裡放著別的檔');
    },
    secure() {
      // 群組跟著資料夾的（和轉接的容器共用的那一個）。先改群組、再開放給群組：不讓原本的群組連得到。
      lchownSync(path, process.geteuid!(), lstatSync(dir).gid);
      chmodSync(path, SOCKET_MODE);
    },
  };
}

function deviceSocket(dir: string): DeviceSocket {
  const socket = sharedSocket(dir, SERVER_SOCKET);
  const { path } = socket;
  return {
    ...socket,
    forwards: forwardsOf(dir),
    check() {
      const problem = folderProblem(dir);
      if (problem) return { ok: false, detail: problem };
      try {
        const folder = lstatSync(dir);
        const stat = lstatSync(path);
        const mode = stat.mode & 0o777;
        if (!stat.isSocket() || stat.uid !== folder.uid || stat.gid !== folder.gid) return { ok: false, detail: 'socket 的擁有者或群組和資料夾不一樣' };
        return { ok: mode === SOCKET_MODE, detail: `資料夾 ${octal(SOCKET_DIR_MODE)}、socket ${octal(mode)}（要 ${octal(SOCKET_MODE)}）` };
      } catch (error) {
        return { ok: false, detail: `讀不到 socket（${(error as NodeJS.ErrnoException).code ?? '不明的錯誤'}）` };
      }
    },
    noTcp: () => noTcpPorts(),
  };
}

/** 狀態檔不能用的原因（固定的幾句，不帶路徑）。 */
class StatusFileError extends Error {}

/**
 * 開一個狀態檔、從同一個開好的檔看與讀，中間被換掉也不會讀到別的檔；不跟著捷徑走，具名管道不會讓開的人一直等。不在是 undefined。
 */
function openStatusFile(path: string, nowMs: number): ServeFile | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return undefined;
    throw new StatusFileError(code === 'ELOOP' ? '狀態檔不是一般的檔，或太大' : '讀不到狀態檔');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > STATUS_FILE_MAX) throw new StatusFileError('狀態檔不是一般的檔，或太大');
    if (stat.mtimeMs - nowMs > STATUS_FUTURE_MAX_MS) throw new StatusFileError('狀態檔的時間在未來');
    // 只讀剛才看到的長度：之後再長大的不讀（讀到一半的 JSON 看不懂，照樣擋）。
    const buffer = Buffer.alloc(stat.size);
    const length = readSync(fd, buffer, 0, stat.size, 0);
    const text = buffer.toString('utf8', 0, length);
    return { mtimeMs: stat.mtimeMs, text: () => text };
  } catch (error) {
    throw error instanceof StatusFileError ? error : new StatusFileError('讀不到狀態檔');
  } finally {
    closeSync(fd);
  }
}

/**
 * 讀轉接的容器寫的狀態檔。那個容器碰得到的東西比伺服器少，不全信它寫的：不是一般的檔（捷徑會讀到伺服器自己的檔，
 * 具名管道會讓讀的人一直等）、太大的不讀；時間在未來的（時鐘被往回調）不算新，不然停止更新也看不出來。
 */
export function readContainerServeStatus(dir: string, nowMs: number): ServeQuery {
  try {
    const [ok, err] = [SERVE_STATUS_FILE, SERVE_ERROR_FILE].map((name) => openStatusFile(posix.join(dir, name), nowMs));
    return judgeServeFiles(ok, err, nowMs, '狀態檔') ?? { kind: 'failed', detail: '狀態檔不見了' };
  } catch (error) {
    return { kind: 'failed', detail: error instanceof StatusFileError ? error.message : '讀不到狀態檔' };
  }
}

/** 是自己的、只有自己讀寫得到。 */
function ownPrivate(path: string, kind: 'file' | 'dir') {
  const check = linux.checkPrivate(path, kind);
  if (!check.ok) return check;
  return lstatSync(path).uid === process.geteuid!() ? check : { ok: false, detail: '擁有者不是伺服器的帳號' };
}

const vaultFile = (dataDir: string) => posix.join(dataDir, VAULT_DIR, VAULT_FILE);

export function createContainerDeployment(paths: ContainerPaths): ContainerDeployment {
  return {
    deviceSocket: deviceSocket(paths.socketDir),
    supportEnds() {
      const day = readSupportEnds(paths.dataDir);
      return day !== undefined && supportEndsSoon(day, Date.now()) ? day : undefined;
    },
    platform: {
      ...linux,
      vaultFile,
      createVault(file, log) {
        const folder = posix.dirname(file);
        const vault = createFileVault({ file, keyFile: posix.join(paths.keyDir, VAULT_KEY_FILE), log });
        return {
          ...vault,
          load() {
            // 第一次啟動才建；已經在的不改它的權限，太寬時由保管處拒絕。建不了的話保管處打不開，由它說原因。
            try { mkdirSync(folder, { mode: 0o700 }); } catch { /* 已經在，或建不了 */ }
            return vault.load();
          },
        };
      },
      queryServe: async () => readContainerServeStatus(paths.serveStatusDir, Date.now()),
      keyGate: createKeyGate(paths.dataDir),
      accountingHost: { scratchDir: tmpdir() },
      vaultChecks: () => ([
        ['保管處的資料夾', posix.join(paths.dataDir, VAULT_DIR), 'dir'], ['放鑰匙檔的資料夾', paths.keyDir, 'dir'], ['保管處的鑰匙檔', posix.join(paths.keyDir, VAULT_KEY_FILE), 'file'],
      ] as const).map(([name, path, kind]) => ({ name: `權限：${name}只有伺服器的帳號`, ...ownPrivate(path, kind) })),
      outsideLog: '沒掃完：容器的記錄在容器外面，這裡讀不到。平常印的和資料夾裡的 log 一樣（掃過了），伺服器自己當掉時的錯誤只在那裡',
    },
  };
}
