// Windows（第一階段：伺服器裝成 Windows 服務）。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { readServeStatusFiles, runServeStatus } from '../shared.ts';
import type { Platform } from '../types.ts';
import { extraSids, restrict } from './acl.ts';
import { createDpapiVault } from './vault.ts';
import { keepAwake } from './keep-awake.ts';
import { restrictPipe } from './pipe-acl.ts';
import { windowsMeasure } from './measure.ts';

/** 資料夾的真正位置（長檔名）；還不存在時用正規化過的寫法。 */
const realPath = (dir: string): string => {
  try { return realpathSync.native(dir); } catch { return win32.resolve(dir); }
};

/**
 * Tailscale 的 Windows 版裝在 Program Files。只用那一份：不照 PATH 找，不然排在前面的假 tailscale.exe 回一句「沒有轉送」，
 * 查 TCP 轉送與別的服務的那一道就失效了（第 4 段第一輪審查 R1-M1）。不在那裡就當成沒裝（空字串）。
 */
function tailscaleCommand(): string {
  const installed = win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe');
  return existsSync(installed) ? installed : '';
}

export const windows: Platform = {
  name: 'windows',
  processStart: () => undefined,
  defaultDataDir(env) {
    const base = env.LOCALAPPDATA;
    if (!base || !win32.isAbsolute(base)) throw new Error('找不到 LOCALAPPDATA（用服務帳號跑時是那個帳號的資料夾）：用設定指定資料夾');
    return win32.join(base, 'iStock');
  },
  // NTFS 預設不分大小寫：比對前一律換成小寫、斜線統一成反斜線。
  pathKey: (path) => win32.normalize(path).toLowerCase(),

  // 具名管道的名稱由資料夾算出來（同一台電腦上不同資料夾的伺服器不會撞名）；名稱本身不帶路徑與使用者名稱。
  // 名稱照資料夾的真正位置算：同一個資料夾的短檔名（RUNNER~1）與長檔名、大小寫不同的寫法，伺服器與 istock-admin 算出同一個名稱。
  adminEndpoint: (dataDir) => `\\\\.\\pipe\\istock-admin-${createHash('sha256').update(realPath(dataDir).toLowerCase()).digest('hex').slice(0, 16)}`,
  preparePrivateDir(dir) {
    mkdirSync(dir, { recursive: true });
    restrict(dir, true);
  },
  restrictFile: (path, readers) => restrict(path, false, readers),
  // 具名管道在伺服器結束時就沒了，沒有留下的檔。被別的程式先佔住時，伺服器 listen 會失敗（libuv 用 FILE_FLAG_FIRST_PIPE_INSTANCE）。
  clearStaleEndpoint: async () => 'clear',
  // Node 不能設具名管道的權限：沒有 readers 時用 libuv 預設的（別的帳號只讀、連不進來）；有 readers 時 pipe-acl.ts 換成只給該給的帳號。
  async secureEndpoint(endpoint, readers) {
    if (readers?.length) await restrictPipe(endpoint, readers);
  },
  checkPrivate(path, kind, readers) {
    if (kind === 'socket') {
      return { ok: true, detail: readers?.length ? `只給自己、SYSTEM、Administrators 與 ${readers.length} 個使用者帳號` : '預設的權限：別的帳號連不進來' };
    }
    try {
      const extra = extraSids(path, readers);
      return { ok: extra === 0, detail: extra === 0 ? '只有自己、SYSTEM、Administrators' : `另外還有 ${extra} 個帳號讀得到` };
    } catch {
      return { ok: false, detail: '讀不到權限' };
    }
  },

  // 系統匣的 Tailscale 開著時，tailscaled 只回答 SYSTEM 與那個使用者，服務帳號會收到「Tailscale already in use」：
  // installer/dev-service.ps1 建一個用 SYSTEM 每分鐘跑的排程，把結果寫進只有 SYSTEM 與 Administrators 寫得進去的資料夾（伺服器的 --serve-status-dir；
  // 之前裝、還沒跑 -Update 的寫在伺服器的資料夾），這裡讀它（dataDir 是伺服器給的那一個）。沒有排程時自己跑。
  async queryServe({ command, timeoutMs, dataDir }) {
    if (command !== undefined) return runServeStatus(command, timeoutMs);
    const installed = tailscaleCommand();
    if (!installed) return { kind: 'missing' };
    return (dataDir ? readServeStatusFiles(dataDir, Date.now()) : undefined) ?? runServeStatus(installed, timeoutMs);
  },

  vaultFile: (dataDir) => win32.join(dataDir, 'vault.json'),
  userVaultFile() {
    const base = process.env.APPDATA;
    return base && win32.isAbsolute(base) ? win32.join(base, 'iStock', 'accounting-backup.json') : undefined;
  },
  createVault: (file) => createDpapiVault(file),
  // rundll32 的 FileProtocolHandler 照預設的瀏覽器打開；網址當成一個參數給、不經過 cmd（網址裡的 & 不會被當成指令）。
  openUrl(url) {
    if (!/^https:\/\/[^\s"]+$/.test(url)) return false;
    try {
      const child = spawn(win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', () => undefined);
      child.unref();
      return true;
    } catch {
      return false;
    }
  },

  keepAwake,
  measure: windowsMeasure,
};
