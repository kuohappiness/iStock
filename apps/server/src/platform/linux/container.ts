// 「Linux 部署」（docs/tasks/linux-host.md 3.1、3.2；run.ts 的 --deployment container）：伺服器跑在容器裡時，和一般 Linux（雲端開發、CI）不一樣的都在這裡。
// - 保管處是加密的檔（vault.ts），放在資料夾裡自己的 vault/（0700）；鑰匙檔在另一個儲存區。沒走這裡的 Linux 照舊一律拒存。
// - 對裝置的連線開在 Unix socket 上，不聽任何 TCP 埠。轉接的 Tailscale 在另一個容器、用另一個帳號，和伺服器共用一個群組：
//   資料夾 0750、socket 0660，擁有者都是伺服器，所以轉接的那邊連得到、放不了自己的 socket 進去；別的帳號連資料夾都進不去。
// - Tailscale 的轉送狀態讀那個容器寫的檔。伺服器碰不到 Tailscale 的控制通道，所以檔不見就是查詢失敗，不會自己跑指令。
import { chmodSync, lchownSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { posix } from 'node:path';
import type { ServeQuery } from '../../net/funnel.ts';
import { readServeStatusFiles, SERVE_ERROR_FILE, SERVE_FILE_MAX_AGE_MS, SERVE_STATUS_FILE } from '../shared.ts';
import type { DeviceSocket, Platform } from '../types.ts';
import { linux } from './index.ts';
import { createFileVault } from './vault.ts';

/** 對裝置的 socket、管家的 socket（第 2 段才有管家）：`tailscale serve` 只准轉到這兩個。 */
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

function deviceSocket(dir: string): DeviceSocket {
  const path = posix.join(dir, SERVER_SOCKET);
  const manager = posix.join(dir, MANAGER_SOCKET);
  return {
    path,
    forwards: [`unix:${path}`, `unix:${manager}`],
    async prepare() {
      if (Buffer.byteLength(manager) > SOCKET_PATH_MAX) throw new DeviceSocketError('SOCKET_PATH_TOO_LONG', '放 socket 的資料夾路徑太長');
      const problem = folderProblem(dir);
      if (problem) throw new DeviceSocketError('SOCKET_FOLDER', problem);
      if ((await linux.clearStaleEndpoint(path)) === 'busy') throw new DeviceSocketError('SOCKET_BUSY', '對裝置的 socket 已經有人在聽，或那裡放著別的檔');
    },
    secure() {
      // 群組跟著資料夾的（和轉接的容器共用的那一個）。先改群組、再開放給群組：不讓原本的群組連得到。
      lchownSync(path, process.geteuid!(), lstatSync(dir).gid);
      chmodSync(path, SOCKET_MODE);
    },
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
    noTcp() {
      const count = listeningTcpPorts();
      return { ok: count === 0, detail: count === undefined ? '讀不到這個程序開了哪些埠' : count === 0 ? '一個都沒有' : `有 ${count} 個` };
    },
  };
}

/**
 * 讀轉接的容器寫的狀態檔。那個容器碰得到的東西比伺服器少，不全信它寫的：不是一般的檔（捷徑會讀到伺服器自己的檔，
 * 具名管道會讓讀的人一直等）、太大的不讀；時間在未來的（時鐘被往回調）不算新，不然停止更新也看不出來。
 */
export function readContainerServeStatus(dir: string, nowMs: number): ServeQuery {
  for (const name of [SERVE_STATUS_FILE, SERVE_ERROR_FILE]) {
    let stat;
    try { stat = lstatSync(posix.join(dir, name)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return { kind: 'failed', detail: '讀不到狀態檔' };
    }
    if (!stat.isFile() || stat.size > STATUS_FILE_MAX) return { kind: 'failed', detail: '狀態檔不是一般的檔，或太大' };
    if (stat.mtimeMs - nowMs > SERVE_FILE_MAX_AGE_MS) return { kind: 'failed', detail: '狀態檔的時間在未來' };
  }
  return readServeStatusFiles(dir, nowMs) ?? { kind: 'failed', detail: '狀態檔不見了' };
}

export function createContainerDeployment(paths: ContainerPaths): ContainerDeployment {
  return {
    deviceSocket: deviceSocket(paths.socketDir),
    platform: {
      ...linux,
      createVault(_file, log) {
        const folder = posix.join(paths.dataDir, VAULT_DIR);
        const vault = createFileVault({ file: posix.join(folder, VAULT_FILE), keyFile: posix.join(paths.keyDir, VAULT_KEY_FILE), log });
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
    },
  };
}
