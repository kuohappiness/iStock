// Linux（雲端開發與 CI）。保管處一律拒絕存真的帳密（第 4 段 4b 第 3 點）；「Linux 部署」在 container.ts，要明確的設定才打開。
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { posix } from 'node:path';
import { createRefusingVault } from '../../vault/vault.ts';
import { runServeStatus } from '../shared.ts';
import type { Platform } from '../types.ts';
import { linuxMeasure } from './measure.ts';

const mode = (path: string) => statSync(path).mode & 0o777;
const octal = (n: number) => n.toString(8).padStart(4, '0');

export const linux: Platform = {
  name: 'linux',
  processStart(pid) {
    try {
      // 名稱在括號裡、可以有空白與括號：從最後一個右括號之後算，第 20 個是開始的時間（開機後多久），所以再加上是哪一次開機。
      const started = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[19]!;
      return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}/${started}`;
    } catch { return undefined; }
  },
  defaultDataDir(env, home) {
    const xdg = env.XDG_DATA_HOME;
    // XDG 的規範：沒設、或不是完整路徑時當成沒設。
    if (xdg && posix.isAbsolute(xdg)) return posix.join(xdg, 'istock');
    if (!home || !posix.isAbsolute(home)) throw new Error('找不到家目錄：用設定指定資料夾');
    return posix.join(home, '.local', 'share', 'istock');
  },
  pathKey: (path) => posix.normalize(path),

  adminEndpoint: (dataDir) => posix.join(dataDir, 'admin', 'admin.sock'),
  preparePrivateDir(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  },
  restrictFile(path, readers) {
    if (readers?.length) throw new Error('Linux 不支援另外給讀的帳號');
    chmodSync(path, 0o600);
  },
  async clearStaleEndpoint(endpoint) {
    if (!existsSync(endpoint)) return 'clear';
    if (!lstatSync(endpoint).isSocket()) return 'busy';
    const alive = await new Promise<boolean>((resolve) => {
      const socket = connect(endpoint);
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (alive) return 'busy';
    rmSync(endpoint, { force: true });
    return 'clear';
  },
  secureEndpoint(endpoint) { chmodSync(endpoint, 0o600); },
  checkPrivate(path, kind) {
    try {
      const want = kind === 'dir' ? 0o700 : 0o600;
      const got = mode(path);
      return { ok: got === want, detail: `權限 ${octal(got)}（要 ${octal(want)}）` };
    } catch (error) {
      return { ok: false, detail: `讀不到（${(error as NodeJS.ErrnoException).code ?? '不明的錯誤'}）` };
    }
  },

  queryServe: ({ command, timeoutMs }) => runServeStatus(command ?? 'tailscale', timeoutMs),

  vaultFile: (dataDir) => posix.join(dataDir, 'vault.json'),
  userVaultFile: () => undefined,
  createVault: () => createRefusingVault(),
  openUrl(url) {
    if (!/^https:\/\/[^\s"]+$/.test(url) || !process.env.DISPLAY) return false;
    try {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => undefined);
      child.unref();
      return true;
    } catch {
      return false;
    }
  },

  // 雲端開發與 CI 不睡眠；「Linux 部署」的主機本來就一直開著。
  keepAwake: () => ({ release() {}, onExit() {} }),
  measure: linuxMeasure,
};
