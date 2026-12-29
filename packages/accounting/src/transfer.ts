// 匯出一份完整的副本給別的軟體讀、把每個檢視表寫成 CSV、把另一份資料庫合併進來（規格 3.5、3.7）。
// 資料夾准不准放（不在 git 的工作樹裡這類）由呼叫的人先檢查。
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { backup } from 'node:sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { hashRows } from './raw.ts';
import { rebuildInside } from './derive.ts';
import { AccountingFormatError, inTransaction, openAccounting, openReadOnly, readFormatVersion, VIEW_NAMES } from './schema.ts';

/** 先寫到同一個資料夾的暫存名稱，完成才換成正式的名稱：中途失敗不會留下半份。 */
function writeAtomically(path: string, write: (temporary: string) => void): void {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  rmSync(temporary, { force: true });
  try {
    write(temporary);
    const file = openSync(temporary, 'r+');
    try { fsyncSync(file); } finally { closeSync(file); }
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

/** 匯出完整的副本（原始層、整理層、使用者標過的與檢視表都在）。已經有的檔不蓋掉。 */
export function exportDatabase(db: DatabaseSync, path: string): void {
  if (existsSync(path)) throw new Error('要匯出的檔已經在了，不蓋掉');
  writeAtomically(path, (temporary) => {
    // VACUUM INTO 寫出來的不用 WAL：放在唯讀的地方也打得開，也不會多出 -wal、-shm 兩個檔。
    db.prepare('VACUUM INTO ?').run(temporary);
  });
}

const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/** 每個檢視表一個 CSV（UTF-8、開頭有 BOM，試算表才認得中文），回傳寫了哪幾個檔。已經有的檔不蓋掉。 */
export function exportCsv(db: DatabaseSync, dir: string): string[] {
  const names = VIEW_NAMES.map((view) => `${view}.csv`);
  if (names.some((name) => existsSync(join(dir, name)))) throw new Error('要匯出的檔已經在了，不蓋掉');
  const written: string[] = [];
  db.exec('BEGIN'); // 每個檢視表讀的是同一個時間點的
  try {
    VIEW_NAMES.forEach((view, i) => {
      const statement = db.prepare(`SELECT * FROM ${view}`);
      const lines = [statement.columns().map((c) => csvCell(c.name)).join(',')];
      for (const row of statement.iterate() as Iterable<Record<string, unknown>>) lines.push(Object.values(row).map(csvCell).join(','));
      writeAtomically(join(dir, names[i]!), (temporary) => writeFileSync(temporary, `\uFEFF${lines.join('\r\n')}\r\n`));
      written.push(names[i]!);
    });
  } catch (error) {
    // 寫到一半失敗：前面寫好的也拿掉，不留下只有幾個表的一份，再匯出一次也不會被擋。
    for (const name of written) rmSync(join(dir, name), { force: true });
    throw error;
  } finally { db.exec('COMMIT'); }
  return names;
}

export interface Imported { fetches: number; rows: number; symbols: number }

/** 匯入的檔有問題：damaged 內容和雜湊對不起來、缺了一段；conflict 同一個編號兩邊的內容不一樣，或同一個代稱是不同的帳戶。都是整份不匯入。 */
export class ImportError extends Error {
  readonly code: 'damaged' | 'conflict';
  constructor(code: 'damaged' | 'conflict') {
    super(code === 'damaged' ? '這個檔的內容不完整，不匯入' : '這個檔和現在的資料衝突，不匯入');
    this.name = 'ImportError';
    this.code = code;
  }
}

/**
 * 把另一份帳務資料庫合併進來：照原始層的編號加沒有的，不換掉已經有的，再重算整理層。同一份檔匯入幾次都一樣。
 * 只讀那個檔、不改它；比較舊的格式先複製一份到暫存資料夾（workDir，只有伺服器的帳號讀得到）升級了再讀。
 */
export async function importDatabase(db: DatabaseSync, path: string, options: { workDir: string; now(): number }): Promise<Imported> {
  const work = mkdtempSync(join(options.workDir, 'accounting-import-'));
  try {
    const copyPath = join(work, 'copy.sqlite');
    const original = openReadOnly(path);
    try { await backup(original, copyPath); } finally { original.close(); }
    const { db: copy } = await openAccounting(copyPath, { now: options.now });
    copy.close();
    return merge(db, copyPath);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** 錯誤裡不帶原文。 */
function isJson(text: string): boolean {
  try { JSON.parse(text); return true; } catch { return false; }
}

function merge(db: DatabaseSync, path: string): Imported {
  const other = openReadOnly(path);
  try {
    if (readFormatVersion(other) !== readFormatVersion(db)) throw new AccountingFormatError('foreign', '兩份帳務資料庫的格式不一樣');
    if (other.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || other.prepare('PRAGMA foreign_key_check').get()) throw new ImportError('damaged');
    return inTransaction(db, () => {
      const jsons = other.prepare('SELECT json FROM raw_row WHERE fetch_id = ? ORDER BY seq');
      const add = (table: 'fetch' | 'symbol_fact', after?: (row: Record<string, string | number | null>) => void): number => {
        const mine = db.prepare(`SELECT * FROM ${table} WHERE id = ?`);
        // 明細的上一層、「和哪一次相同」都指到比較早存的：照原本存的順序加。
        const rows = other.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, string | number | null>[];
        let added = 0;
        for (const row of rows) {
          const have = mine.get(row.id!);
          if (have) { if (JSON.stringify(have) !== JSON.stringify(row)) throw new ImportError('conflict'); continue; }
          db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
          after?.(row);
          added++;
        }
        return added;
      };
      const insertRow = db.prepare('INSERT INTO raw_row (fetch_id, seq, json) VALUES (?, ?, ?)');
      let count = 0;
      const fetches = add('fetch', (row) => {
        if (row.status !== 'ok' || row.same_as !== null) return;
        const texts = (jsons.all(row.id!) as { json: string }[]).map((r) => r.json);
        if (texts.length !== row.row_count || hashRows(texts) !== row.content_hash) throw new ImportError('damaged');
        if (!texts.every(isJson)) throw new ImportError('damaged');
        texts.forEach((text, seq) => insertRow.run(row.id!, seq, text));
        count += texts.length;
      });
      if (db.prepare('SELECT 1 FROM (SELECT DISTINCT account, source, account_type FROM fetch) GROUP BY account HAVING COUNT(*) > 1').get()) throw new ImportError('conflict');
      const symbols = add('symbol_fact');
      const mark = db.prepare(`INSERT INTO check_state (item_id, handled, note, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (item_id)
        DO UPDATE SET handled = excluded.handled, note = excluded.note, updated_at = excluded.updated_at WHERE excluded.updated_at > check_state.updated_at`);
      for (const s of other.prepare('SELECT item_id, handled, note, updated_at FROM check_state').all()) mark.run(s.item_id!, s.handled!, s.note!, s.updated_at!);
      rebuildInside(db);
      return { fetches, rows: count, symbols };
    });
  } finally { other.close(); }
}
