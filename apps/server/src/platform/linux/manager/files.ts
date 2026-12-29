// 管家的檔案小工具（docs/tasks/linux-host.md 3.3）。整個 manager/ 只用 Node 內建的模組與 admin/ 的管理通道：
// 第一次安裝時套件還沒裝好，管家就要跑得起來。
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 先寫暫存檔、寫進硬碟再改名：斷電時不是舊的就是新的，不會是一半的。 */
export function writeAtomic(path: string, text: string, mode = 0o600): void {
  const temporary = `${path}.tmp`;
  const fd = openSync(temporary, 'w', mode);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, path);
  const folder = openSync(dirname(path), 'r');
  try { fsyncSync(folder); } finally { closeSync(folder); }
}

/**
 * 讀別的容器寫的檔：不跟著捷徑走、不是一般的檔（具名管道會一直等）或太大就不讀。看和讀是同一個開好的檔。
 * 不在、不能讀都是 undefined。
 */
export function readUntrusted(path: string, max: number): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return undefined;
    const buffer = Buffer.alloc(stat.size);
    let length = 0;
    while (length < stat.size) {
      const read = readSync(fd, buffer, length, stat.size - length, length);
      if (read === 0) break;
      length += read;
    }
    return buffer.toString('utf8', 0, length);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** 讀成 JSON 物件；讀不到、看不懂、不是物件都是 undefined。 */
export function parseObject(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}
