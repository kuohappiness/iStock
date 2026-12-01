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
    execFile(file, [...prefix, 'serve', 'status', '--json'], { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20, encoding: 'utf8' }, (error, stdout) => {
      if (!error) { resolve({ kind: 'ok', stdout }); return; }
      const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      if (e.code === 'ENOENT') resolve({ kind: 'missing' });
      else if (e.killed || e.signal === 'SIGTERM' || e.code === 'ETIMEDOUT') resolve({ kind: 'timeout' });
      else resolve({ kind: 'failed' });
    });
  });
}
