// 兩個資料庫檔共用的格式版本工具（D-005：market.sqlite 與 userdata.sqlite 各記自己的格式版本，記在整個檔的 meta 表，不是每一筆各記）。
import type { DatabaseSync } from 'node:sqlite';

/** 格式版本比程式新：不動那個檔、拒絕啟動。 */
export class FormatTooNewError extends Error {
  readonly code = 'FORMAT_TOO_NEW';
  constructor(file: string, found: number, supported: number) {
    super(`${file} 的格式版本是 ${found}，這個版本的程式只認得到 ${supported}：請更新程式，不要用舊的程式打開`);
    this.name = 'FormatTooNewError';
  }
}

/** 檔的格式版本；沒有 meta 表或沒有 format 那一列是 0。 */
export function readFormat(db: DatabaseSync): number {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (!table) return 0;
  const row = db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string } | undefined;
  if (!row) return 0;
  // 空字串、空白、小數這類寫法都看不懂（Number('') 是 0，不能當成第 0 版去升級）：拒絕啟動。
  const format = /^\d{1,9}$/.test(row.value) ? Number(row.value) : NaN;
  if (!Number.isSafeInteger(format)) throw new Error('格式版本看不懂：meta 的 format 不是整數');
  return format;
}

/** 檔裡有沒有任何表格（全新的空檔是 false）。 */
export function hasTables(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get() !== undefined;
}

export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
