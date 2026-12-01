// Windows（第一階段：伺服器裝成 Windows 服務）。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { win32 } from 'node:path';
import { runServeStatus } from '../shared.ts';
import type { Platform } from '../types.ts';
import { extraSids, restrict } from './acl.ts';
import { createDpapiVault } from './vault.ts';

/** Tailscale 的 Windows 版預設裝在 Program Files；安裝程式也會把它加進 PATH。 */
function tailscaleCommand(): string {
  const base = process.env.ProgramFiles;
  const installed = base ? win32.join(base, 'Tailscale', 'tailscale.exe') : undefined;
  return installed && existsSync(installed) ? installed : 'tailscale.exe';
}

export const windows: Platform = {
  name: 'windows',
  defaultDataDir(env) {
    const base = env.LOCALAPPDATA;
    if (!base || !win32.isAbsolute(base)) throw new Error('找不到 LOCALAPPDATA（用服務帳號跑時是那個帳號的資料夾）：用設定指定資料夾');
    return win32.join(base, 'iStock');
  },
  // NTFS 預設不分大小寫：比對前一律換成小寫、斜線統一成反斜線。
  pathKey: (path) => win32.normalize(path).toLowerCase(),

  // 具名管道的名稱由資料夾算出來（同一台電腦上不同資料夾的伺服器不會撞名）；名稱本身不帶路徑與使用者名稱。
  adminEndpoint: (dataDir) => `\\\\.\\pipe\\istock-admin-${createHash('sha256').update(win32.normalize(dataDir).toLowerCase()).digest('hex').slice(0, 16)}`,
  preparePrivateDir(dir) {
    mkdirSync(dir, { recursive: true });
    restrict(dir, true);
  },
  restrictFile: (path) => restrict(path, false),
  // 具名管道在伺服器結束時就沒了，沒有留下的檔。被別的程式先佔住時，伺服器 listen 會失敗（libuv 用 FILE_FLAG_FIRST_PIPE_INSTANCE）。
  clearStaleEndpoint: async () => 'clear',
  // Node 不能設具名管道的權限（libuv 用預設的安全屬性）：靠管理通道的互相確認（4b 第 2 點）。
  secureEndpoint() { /* 見上 */ },
  checkPrivate(path, kind) {
    if (kind === 'socket') return { ok: true, detail: '具名管道用預設的權限，由互相確認保護' };
    try {
      const extra = extraSids(path);
      return { ok: extra === 0, detail: extra === 0 ? '只有自己、SYSTEM、Administrators' : `另外還有 ${extra} 個帳號讀得到` };
    } catch {
      return { ok: false, detail: '讀不到權限' };
    }
  },

  queryServe: ({ command, timeoutMs }) => runServeStatus(command ?? tailscaleCommand(), timeoutMs),

  createVault: (file) => createDpapiVault(file),
};
