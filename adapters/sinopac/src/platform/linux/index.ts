// Linux（雲端與 CI；之後的 Linux 部署要明確的設定才打開，現在不寫）。
import { chmodSync, readFileSync, readlinkSync } from 'node:fs';
import type { SinopacPlatform } from '../types.ts';

export const linux: SinopacPlatform = {
  target: 'linux-x64',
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
};
