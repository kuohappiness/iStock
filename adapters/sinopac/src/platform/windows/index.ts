// Windows 服務（第一階段）：程式放在只有伺服器的帳號讀得到的資料夾裡，權限跟著資料夾，不另外設。
// 系統工具一律用 System32 底下的完整路徑（照 PATH 找會先找到同名的別的程式：apps/server 的 platform/windows/system.ts）。
import { spawnSync } from 'node:child_process';
import { join, win32 } from 'node:path';
import type { SinopacPlatform } from '../types.ts';

const root = () => process.env['SystemRoot'] || 'C:\\Windows';
const system32 = (exe: string) => win32.join(root(), 'System32', exe);
const powershell = () => win32.join(root(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export const windows: SinopacPlatform = {
  target: 'win32-x64',
  makeExecutable() {},
  processInfo(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { @{ s = $p.CreationDate.ToUniversalTime().ToString('o'); p = $p.ExecutablePath } | ConvertTo-Json -Compress }`;
    const result = spawnSync(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    if (result.status !== 0 || !result.stdout.trim()) return undefined;
    try {
      const value = JSON.parse(result.stdout) as { s?: string; p?: string };
      return value.s && value.p ? { startedAt: value.s, path: value.p } : undefined;
    } catch {
      return undefined;
    }
  },
  kill(pid) {
    spawnSync(system32('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15_000 });
  },
  // Windows 的 Node（libuv）會把 USERPROFILE、PATH 這類幾個從伺服器的環境補給子程序（環境變數裡沒有的才補）：
  // 會影響檔案寫到哪裡、找程式的這幾個自己給，指到 shioaji 自己的資料夾與 System32；其餘補的（USERNAME、WINDIR 這類）不是祕密，照補。
  baseEnv: (homeDir) => ({
    SystemRoot: root(), TEMP: join(homeDir, 'temp'), TMP: join(homeDir, 'temp'),
    USERPROFILE: homeDir, HOMEDRIVE: homeDir.slice(0, 2), HOMEPATH: homeDir.slice(2) || '\\',
    PATH: `${win32.join(root(), 'System32')};${root()}`,
  }),
};
