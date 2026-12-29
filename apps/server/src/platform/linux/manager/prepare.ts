// 一直試到這一版裝好（docs/tasks/linux-host.md 3.3）。裝不起來多半是一時的（網路），也可能這一版本來就是壞的：
// 前兩次隔幾分鐘在原地再試；之後每次等更久，等完重開整個容器，由啟動程式重新查有沒有更新的版本。
// 試過幾次記在硬碟上，重開之後接著算：每試一次要重新下載約一百 MB，不能一直重來。
import { readFileSync, rmSync } from 'node:fs';
import { parseObject, writeAtomic } from './files.ts';

/** 第幾次失敗之後等多久；再多就照最後一個。 */
export const RETRY_MS: readonly number[] = [1, 5, 30, 60, 120].map((minutes) => minutes * 60_000);
/** 失敗這麼多次起，等完就重開容器。 */
export const RESTART_AFTER = 3;

export interface PrepareOptions {
  version: string;
  /** 記「哪一版失敗過幾次」的檔。 */
  file: string;
  install(): Promise<void>;
  /** 等這麼久；被叫停時早點回來。 */
  wait(ms: number): Promise<void>;
  /** 結束管家（整個容器跟著重開）。 */
  restart(): void;
  log(text: string): void;
  signal: AbortSignal;
}

function failuresOf(version: string, file: string): number {
  let text: string | undefined;
  try { text = readFileSync(file, 'utf8'); } catch { /* 沒有失敗過 */ }
  const saved = parseObject(text);
  return saved?.version === version && Number.isSafeInteger(saved.failures) && (saved.failures as number) > 0 ? saved.failures as number : 0;
}

/** 裝好了是 true；被叫停或要重開了是 false。 */
export async function prepareUntilReady(options: PrepareOptions): Promise<boolean> {
  const { version, file, log, signal } = options;
  while (!signal.aborted) {
    try {
      await options.install();
      rmSync(file, { force: true });
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      const failures = failuresOf(version, file) + 1;
      writeAtomic(file, JSON.stringify({ version, failures }));
      const ms = RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!;
      const again = failures >= RESTART_AFTER;
      const { code, message, cause } = error as NodeJS.ErrnoException & { cause?: { code?: string } };
      log(`這一版還沒裝好（第 ${failures} 次）：${cause?.code ?? code ?? message}。${ms / 60_000} 分鐘後${again ? '重開容器，看有沒有更新的版本再試' : '再試'}`);
      await options.wait(ms);
      if (again && !signal.aborted) { options.restart(); return false; }
    }
  }
  return false;
}
