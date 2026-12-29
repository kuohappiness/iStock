// Linux：雲端、CI，與裝在一直開著的 Linux 主機的那一份（docs/tasks/linux-host.md 第 4 段）。
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { SinopacPlatform } from '../types.ts';

export const linux: SinopacPlatform = {
  target: 'linux-x64',
  accountingVerified: false,
  makeExecutable(path) { chmodSync(path, 0o700); },
  processInfo(pid) {
    try {
      // /proc/<編號>/stat 的第 22 欄是開機後第幾個時脈開始的；程式名稱可能有空白與括號，從最後一個「)」之後算。
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const startedAt = fields[19];
      if (startedAt === undefined) return undefined;
      return { startedAt, path: readlinkSync(`/proc/${pid}/exe`) };
    } catch {
      return undefined;
    }
  },
  kill(pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已經不在 */ } },
  baseEnv: () => ({}),
  privateDir: (dir) => { chmodSync(dir, 0o700); },
  oneShotStdin(text, dir) {
    const path = join(dir, 'stdin.fifo');
    rmSync(path, { force: true }); // 上次剛好在這裡被強制結束留下的（裡面沒有東西）
    let both: number | undefined;
    let fd: number | undefined;
    try {
      // Node 沒有 mkfifo。文字不經過這個程序。
      const made = spawnSync('mkfifo', ['-m', '600', path], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 5_000 });
      if (made.status !== 0) throw Object.assign(new Error('mkfifo'), { code: (made.error as NodeJS.ErrnoException | undefined)?.code ?? 'MKFIFO' });
      // 整段先寫進 FIFO 的緩衝區、關掉寫的那一端，才交給子程序：不用等它來讀；它沒讀就結束的話，跟著 FIFO 一起不見。
      // 讀寫一起開不用等另一端；檔名馬上刪掉，讀的那一端從已經開好的這個再開（不帶 O_NONBLOCK：那會跟著交給子程序）。
      both = openSync(path, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      rmSync(path);
      if (!fstatSync(both).isFIFO()) throw Object.assign(new Error('fifo'), { code: 'NOT_FIFO' });
      fd = openSync(`/proc/self/fd/${both}`, constants.O_RDONLY);
      if (writeSync(both, text) !== Buffer.byteLength(text)) throw Object.assign(new Error('fifo'), { code: 'SHORT_WRITE' });
      const reader = fd;
      return { fd: reader, close: () => closeSync(reader) };
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      rmSync(path, { force: true });
      throw error;
    } finally {
      if (both !== undefined) closeSync(both);
    }
  },
  async listeners(port) {
    // /proc/net/tcp(6) 找狀態是 LISTEN（0A）、本機埠是 port 的 socket 的 inode，再從每個程序的 fd 找誰拿著它。
    const inodes = new Map<string, string>();
    try {
      for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
        let text: string;
        try { text = readFileSync(file, 'utf8'); } catch { continue; }
        for (const line of text.split('\n').slice(1)) {
          const f = line.trim().split(/\s+/);
          if (f.length < 10 || f[3] !== '0A') continue;
          const [hexAddr, hexPort] = f[1]!.split(':');
          if (parseInt(hexPort!, 16) !== port) continue;
          inodes.set(f[9]!, hexAddress(hexAddr!));
        }
      }
      if (!inodes.size) return [];
      const out: { pid: number; address: string }[] = [];
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        let fds: string[];
        try { fds = readdirSync(`/proc/${name}/fd`); } catch { continue; }
        for (const fd of fds) {
          let target: string;
          try { target = readlinkSync(`/proc/${name}/fd/${fd}`); } catch { continue; }
          const m = /^socket:\[(\d+)\]$/.exec(target);
          const address = m ? inodes.get(m[1]!) : undefined;
          if (address !== undefined) out.push({ pid: Number(name), address });
        }
      }
      return out;
    } catch {
      return undefined;
    }
  },
};

/** /proc/net/tcp 的位址（主機位元組順序的十六進位）換成文字；IPv6 只分得出「全部」與本機迴路，其他照原樣。 */
function hexAddress(hex: string): string {
  if (hex.length === 8) return [0, 1, 2, 3].map((i) => parseInt(hex.slice(6 - i * 2, 8 - i * 2), 16)).join('.');
  if (/^0+$/.test(hex)) return '::';
  if (hex === '00000000000000000000000001000000') return '::1';
  return hex;
}
