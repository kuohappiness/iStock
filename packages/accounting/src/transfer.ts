// 匯出一份完整的副本給別的軟體讀、把每個檢視表寫成 CSV、把另一份資料庫合併進來（規格 3.5、3.7）。
// 資料夾准不准放（不在 git 的工作樹裡這類）由呼叫的人先檢查。
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { backup } from 'node:sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { hashRows } from './raw.ts';
import { rebuild, rebuildInside } from './derive.ts';
import { readProgress } from './progress.ts';
import { AccountingFormatError, imageOf, inTransaction, openAccounting, openMemory, openReadOnly, readFormatVersion, upgrade, USER_TABLES, VIEW_NAMES } from './schema.ts';
import { readSealed, writeSealed } from './sealed.ts';
import type { Bytes } from './sealed.ts';
import { lacking, NEWER_STATE } from './user.ts';

/** 不用 rmSync：Node 23～24 在 Windows 上用它刪中文路徑的檔，整個程式會當掉（nodejs/node#56049）。 */
function removeFile(path: string): void {
  try { unlinkSync(path); } catch (error) { if ((error as { code?: unknown }).code !== 'ENOENT') throw error; }
}

/** 先寫到同一個資料夾的暫存名稱，完成才換成正式的名稱：中途失敗不會留下半份。 */
function writeAtomically(path: string, write: (temporary: string) => void): void {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  removeFile(temporary);
  try {
    write(temporary);
    const file = openSync(temporary, 'r+');
    try { fsyncSync(file); } finally { closeSync(file); }
    renameSync(temporary, path);
  } finally { removeFile(temporary); }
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
    for (const name of written) removeFile(join(dir, name));
    throw error;
  } finally { db.exec('COMMIT'); }
  return names;
}

const WORK_PREFIX = 'accounting-import-';
/** marks：加了幾筆使用者自己寫的。 */
export interface Imported { fetches: number; rows: number; symbols: number; marks: number }

/** 兩份都有、可是沒有一次共同的查詢的代稱：不知道是不是同一個帳戶。same、differ：兩份都查過的那幾天，有幾筆已實現兩邊都有、幾筆只有一邊有。 */
export interface Unrelated { account: string; same: number; differ: number }

const IMPORT_ERRORS = {
  damaged: '這個檔的內容不完整，不匯入',
  conflict: '這個檔和現在的資料衝突，不匯入',
  different: '同一個代稱在兩份裡看起來是不同的帳戶，不匯入',
  unrelated: '同一個代稱在兩份裡不知道是不是同一個帳戶，要先確認',
};
/**
 * 不能匯入，整份都沒有匯入：damaged 內容和雜湊對不起來、缺了一段；conflict 同一個編號兩邊的內容不一樣，或同一個代稱是不同種類的帳戶；
 * different 同一個代稱、同樣的日子，已實現沒有一筆一樣；unrelated 看不出來，要使用者說是同一個（accounts 是哪幾個）。
 */
export class ImportError extends Error {
  readonly code: keyof typeof IMPORT_ERRORS;
  readonly accounts: Unrelated[];
  constructor(code: keyof typeof IMPORT_ERRORS, accounts: Unrelated[] = []) {
    super(IMPORT_ERRORS[code]);
    this.name = 'ImportError';
    this.code = code;
    this.accounts = accounts;
  }
}

/**
 * 把另一份帳務資料庫合併進來：照原始層的編號加沒有的，不換掉已經有的，再重算整理層。同一份檔匯入幾次都一樣。
 * 只讀那個檔、不改它；比較舊的格式先複製一份升級了再讀。複製到暫存資料夾（workDir，只有伺服器的帳號讀得到），沒給就只放記憶體，不寫硬碟。
 * key：那個檔是加密的，用這把打開（只放記憶體，不用 workDir）。maxBytes：加密的檔超過這麼大就不讀。
 * 資料庫裡只有代稱：兩份各自開始收集的，同一個代稱可能是不同的帳戶，混在一起就分不開。沒有共同的查詢的代稱要列在 sure（使用者說是同一個）才匯入。
 * beforeWrite：都檢查過了、真的有東西要加（只多了使用者寫的也算），寫進去以前（例如先備份）。沒叫就是什麼都沒加，不用存。
 */
export async function importDatabase(db: DatabaseSync, path: string, options: { workDir?: string; key?: Bytes; maxBytes?: number; now(): number; sure?: readonly string[]; beforeWrite?(): void }): Promise<Imported> {
  if (options.key || options.workDir === undefined) {
    const copy = openCopy(path, options);
    try { return merge(db, copy, options); } finally { copy.close(); }
  }
  const work = mkdtempSync(join(options.workDir, WORK_PREFIX));
  try {
    const copyPath = join(work, 'copy.sqlite');
    const original = openReadOnly(path);
    try { await backup(original, copyPath); } finally { original.close(); }
    const { db: copy } = await openAccounting(copyPath, { now: options.now });
    try { prepare(copy); } finally { copy.close(); }
    const other = openReadOnly(copyPath);
    try { return merge(db, other, options); } finally { other.close(); }
  } finally {
    // 可能已經存進去了：刪不掉暫存（Windows 上剛關的檔會被別的程式開著一下）不能變成匯入失敗。留下的由 clearImportLeftovers 清。
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 下次清 */ }
  }
}

/** 整份讀進記憶體，檢查過、升級到現在的格式、重算過：拿來核對、匯出或匯入。那個檔不動。 */
export function openCopy(path: string, options?: { key?: Bytes; maxBytes?: number }): DatabaseSync {
  const copy = openUpgraded(path, options);
  try { prepare(copy); return copy; } catch (error) { copy.close(); throw error; }
}
/** 同上，但不逐筆驗、不重算：只拿來看裡面有哪幾筆（lacking）。 */
export function openUpgraded(path: string, { key, maxBytes }: { key?: Bytes; maxBytes?: number } = {}): DatabaseSync {
  let image: Buffer;
  if (key) image = readSealed(path, key, maxBytes).image;
  else { const original = openReadOnly(path); try { ({ image } = imageOf(original)); } finally { original.close(); } }
  const copy = openMemory(image);
  try {
    if (readFormatVersion(copy) === 0) throw new AccountingFormatError('foreign', '這個檔是空的，不是帳務資料庫');
    upgrade(copy);
    return copy;
  } catch (error) { copy.close(); throw error; }
}
/** 匯入之前：檔是好的才算；檔可能是升級前、或還沒重算時複製的，先算過，後面才比得準。 */
function prepare(copy: DatabaseSync): void {
  if (!intact(copy)) throw new ImportError('damaged');
  rebuild(copy);
}

/** 做一份加密的副本給另一台：內容和 exportDatabase 一樣完整，用 key 加密。沒加密的內容只在記憶體。已經有的檔不蓋掉。 */
export function exportSealed(db: DatabaseSync, path: string, key: Bytes): void {
  writeSealed(path, key, imageOf(db));
}

/** 清掉上次匯入到一半（斷電、刪不掉）留下的暫存：裡面是完整的一份帳務。沒有匯入在跑的時候才能叫。 */
export function clearImportLeftovers(workDir: string): void {
  for (const name of readdirSync(workDir)) if (name.startsWith(WORK_PREFIX)) try { rmSync(join(workDir, name), { recursive: true, force: true }); } catch { /* 下次再清 */ }
}

/** 錯誤裡不帶原文。 */
function isJson(text: string): boolean {
  try { JSON.parse(text); return true; } catch { return false; }
}

/** 檔是好的，而且每一次查詢的內容和存的時候記的雜湊、筆數一樣。 */
function intact(db: DatabaseSync): boolean {
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) return false;
  const jsons = db.prepare('SELECT json FROM raw_row WHERE fetch_id = ? ORDER BY seq');
  for (const f of db.prepare("SELECT id, row_count, content_hash FROM fetch WHERE status = 'ok' AND same_as IS NULL").iterate() as Iterable<{ id: string; row_count: number; content_hash: string }>) {
    const texts = (jsons.all(f.id) as { json: string }[]).map((r) => r.json);
    if (texts.length !== f.row_count || hashRows(texts) !== f.content_hash || !texts.every(isJson)) return false;
  }
  return true;
}

/** 兩份都有、沒有共同的查詢的代稱。 */
function unrelated(db: DatabaseSync, other: DatabaseSync): Unrelated[] {
  const accounts = (d: DatabaseSync) => (d.prepare('SELECT DISTINCT account FROM fetch ORDER BY account').all() as { account: string }[]).map((r) => r.account);
  const have = db.prepare('SELECT 1 FROM fetch WHERE id = ? AND account = ?');
  const theirs = new Set(accounts(other));
  return accounts(db).filter((account) => theirs.has(account)).flatMap((account) => {
    for (const { id } of other.prepare('SELECT id FROM fetch WHERE account = ? ORDER BY fetched_at, rowid').iterate(account) as Iterable<{ id: string }>) if (have.get(id, account)) return [];
    return [{ account, ...compareRealized(db, other, account) }];
  });
}
/**
 * 兩份都查過的日子裡，已實現有幾筆兩邊都有、幾筆只有一邊有。從檢視表讀：底下的表裡，價格放大幾倍看那份資料庫裡最多有幾位小數，兩份不一定一樣。
 * 不看市場：可能有一邊還不知道。
 */
function compareRealized(db: DatabaseSync, other: DatabaseSync, account: string): { same: number; differ: number } {
  const [x, y] = [db, other].map((d) => readProgress(d).find((p) => p.account === account)?.realized);
  if (!x || !y) return { same: 0, differ: 0 };
  const [from, before] = [x.from > y.from ? x.from : y.from, x.next < y.next ? x.next : y.next];
  const count = new Map<string, number>();
  const each = (d: DatabaseSync, step: number): number => {
    const rows = d.prepare('SELECT close_day, symbol, kind, direction, price, quantity, pnl FROM v_realized WHERE account = ? AND close_day >= ? AND close_day < ?').all(account, from, before);
    for (const r of rows) { const key = JSON.stringify(Object.values(r)); count.set(key, (count.get(key) ?? 0) + step); }
    return rows.length;
  };
  const mine = each(db, 1);
  each(other, -1);
  const left = [...count.values()];
  return { same: mine - left.reduce((n, c) => n + Math.max(c, 0), 0), differ: left.reduce((n, c) => n + Math.abs(c), 0) };
}

function merge(db: DatabaseSync, other: DatabaseSync, options: { sure?: readonly string[]; beforeWrite?(): void }): Imported {
  if (readFormatVersion(other) !== readFormatVersion(db)) throw new AccountingFormatError('foreign', '兩份帳務資料庫的格式不一樣');
  const unsure = unrelated(db, other);
  if (unsure.some((u) => !u.same && u.differ)) throw new ImportError('different', unsure.filter((u) => !u.same && u.differ));
  const ask = unsure.filter((u) => !options.sure?.includes(u.account));
  if (ask.length) throw new ImportError('unrelated', ask);
  const more = lacking(db, other);
  if (more.fetches.length || more.symbols || more.marks) options.beforeWrite?.();
  return inTransaction(db, () => {
    const jsons = other.prepare('SELECT json FROM raw_row WHERE fetch_id = ? ORDER BY seq');
    const add = (table: 'fetch' | 'symbol_fact' | (typeof USER_TABLES)[number], after?: (row: Record<string, string | number | null>) => void): number => {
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
      texts.forEach((text, seq) => insertRow.run(row.id!, seq, text));
      count += texts.length;
    });
    if (db.prepare('SELECT 1 FROM (SELECT DISTINCT account, source, account_type FROM fetch) GROUP BY account HAVING COUNT(*) > 1').get()) throw new ImportError('conflict');
    const symbols = add('symbol_fact');
    const mark = db.prepare(`INSERT INTO check_state (item_id, handled, note, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (item_id)
      DO UPDATE SET handled = excluded.handled, note = excluded.note, updated_at = excluded.updated_at WHERE ${NEWER_STATE}`);
    let marks = USER_TABLES.reduce((n, table) => n + add(table), 0);
    for (const s of other.prepare('SELECT item_id, handled, note, updated_at FROM check_state').all()) marks += Number(mark.run(s.item_id!, s.handled!, s.note!, s.updated_at!).changes);
    rebuildInside(db);
    return { fetches, rows: count, symbols, marks };
  });
}
