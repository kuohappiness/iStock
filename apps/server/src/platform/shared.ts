// 兩個平台共用、但只有 platform/ 才准寫的小工具。
import { execFile } from 'node:child_process';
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
