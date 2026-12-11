// 兩個平台共用、但只有 platform/ 才准寫的小工具。
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ServeQuery } from '../net/funnel.ts';

/**
 * 跑 tailscale 的指令，只回分類的結果；輸出只交給呼叫的人判斷（有私人網路的網址，不寫進 log）。
 * 找不到指令是 missing；逾時是 timeout（子程序被結束）；結束代碼不是 0 是 failed。
 */
export function runServeStatus(command: string | readonly string[], timeoutMs: number): Promise<ServeQuery> {
  const [file, ...prefix] = typeof command === 'string' ? [command] : command;
  return new Promise((resolve) => {
    if (!file) { resolve({ kind: 'missing' }); return; }
    execFile(file, [...prefix, 'serve', 'status', '--json'], { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) { resolve({ kind: 'ok', stdout }); return; }
      const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      if (e.code === 'ENOENT') resolve({ kind: 'missing' });
      else if (e.killed || e.signal === 'SIGTERM' || e.code === 'ETIMEDOUT') resolve({ kind: 'timeout' });
      else resolve({ kind: 'failed', detail: maskServeError(stderr) });
    });
  });
}

/**
 * tailscale 錯誤輸出的最後一行，只留看得出原因的字（例如服務帳號查不到時的「access denied」）：
 * 帶數字或點的字（IP、網址、主機名稱、版本）、路徑、email 都換成「…」，最多 160 個字。
 */
export function maskServeError(stderr: string | undefined): string | undefined {
  const last = String(stderr ?? '').trim().split(/\r?\n/).at(-1) ?? '';
  const masked = last
    .replace(/\S*[@\\/]\S*/g, '…')
    .replace(/\S*[0-9.]\S*/g, (t) => (/^[A-Za-z]+[.,:;]?$/.test(t) ? t : '…'))
    .replace(/\s+/g, ' ')
    .trim();
  return masked ? masked.slice(0, 160) : undefined;
}

/** 系統排程寫的檔名（Windows，installer/dev-service.ps1）：成功時的輸出、失敗時的錯誤輸出，都在 --serve-status-dir（之前裝、還沒跑 -Update 的在伺服器的資料夾）。 */
export const SERVE_STATUS_FILE = 'serve-status.json';
export const SERVE_ERROR_FILE = 'serve-status.err';
/** 排程每分鐘寫一次；超過這麼久沒更新就當成查詢失敗（排程被停掉或刪掉）。 */
export const SERVE_FILE_MAX_AGE_MS = 150_000;

/**
 * 讀系統排程查到的結果（Windows：Tailscale 的小圖示程式開著時，只有 SYSTEM 與那個使用者問得到 tailscaled，服務帳號會被拒絕）。
 * 兩個檔都沒有：回 undefined（沒裝排程，呼叫的人自己跑指令）。比較新的那個是錯誤輸出：failed；太舊：failed。
 */
export function readServeStatusFiles(dir: string, nowMs: number, maxAgeMs = SERVE_FILE_MAX_AGE_MS): ServeQuery | undefined {
  const mtime = (name: string): number | undefined => {
    try { return statSync(join(dir, name)).mtimeMs; } catch { return undefined; }
  };
  const okAt = mtime(SERVE_STATUS_FILE);
  const errAt = mtime(SERVE_ERROR_FILE);
  if (okAt === undefined && errAt === undefined) return undefined;
  const latest = Math.max(okAt ?? -Infinity, errAt ?? -Infinity);
  if (nowMs - latest > maxAgeMs) return { kind: 'failed', detail: `系統排程 ${Math.round((nowMs - latest) / 1000)} 秒沒有更新` };
  try {
    if (errAt !== undefined && (okAt === undefined || errAt > okAt)) return { kind: 'failed', detail: maskServeError(readFileSync(join(dir, SERVE_ERROR_FILE), 'utf8')) };
    return { kind: 'ok', stdout: readFileSync(join(dir, SERVE_STATUS_FILE), 'utf8') };
  } catch {
    return { kind: 'failed' };
  }
}
