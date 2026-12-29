// 使用者資料的世代編號（docs/tasks/linux-host.md 3.5〈哪一份是新的〉）：兩台都有一份資料，換到哪一台用，那一台就加一，編號大的是新的。
// 存在 userdata.sqlite 的 meta 表，還沒換過是 0。單獨一個檔、只用 Node 內建的：管家裝好外部套件之前也要讀。
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasTables } from './format.ts';

export const USERDATA_FILE = 'userdata.sqlite';

/** setting 表裡記「什麼時候換到這一台」（epoch 微秒）的那一列：那個交易日伺服器不查歷史（core/core.ts、core/scheduler.ts）。 */
export const TOOK_OVER_SETTING = 'user-data.took-over';

export const isGeneration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1_000_000_000;

export function readGeneration(db: DatabaseSync): number {
  if (!hasTables(db)) return 0;
  const saved = db.prepare("SELECT value FROM meta WHERE key = 'generation'").get() as { value: string } | undefined;
  if (!saved) return 0;
  const generation = /^\d+$/.test(saved.value) ? Number(saved.value) : NaN;
  if (!isGeneration(generation)) throw new Error('世代編號看不懂');
  return generation;
}

/** 這個檔在不在；沒有權限看之類的不當成不在，丟出錯誤。 */
export const present = (path: string): boolean => statSync(path, { throwIfNoEntry: false }) !== undefined;

/** 這個資料夾裡的使用者資料是第幾代，伺服器開著也能看；還沒有資料是 0。 */
export function generationOf(dataDir: string): number {
  const path = join(dataDir, USERDATA_FILE);
  if (!present(path)) return 0;
  const db = new DatabaseSync(path, { readOnly: true });
  try { return readGeneration(db); } finally { db.close(); }
}
