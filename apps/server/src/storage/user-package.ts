// 使用者資料包（docs/tasks/linux-host.md 3.5）：在兩台之間搬的只有「跟著人走」的資料，裝置、網址、補資料的進度與查詢的帳各留各的。
// - 資料包就是一個 userdata.sqlite，只留下面 PERSONAL 列的表格，其他的清空、重新整理過（刪掉的內容不會留在檔裡）。
//   格式版本跟著走：比較舊的收進來時照平常的升級，比程式新的不收。
// - 收進來要伺服器停著（拿資料夾的鎖）。先備份自己的，再在一個交易裡整份換掉：中途斷電不是舊的就是新的。
// - 世代編號（generation.ts）：收進來、或決定用自己這一份，就變成兩邊最大的加一。比較舊的不收，要使用者明白說放棄比較新的。
// - 那一天不查歷史（TOOK_OVER_SETTING，core/scheduler.ts）：不知道另一台今天已經向來源查了多少，額度是合起來算的。
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FormatTooNewError, inTransaction, readFormat } from './format.ts';
import { generationOf, readGeneration, TOOK_OVER_SETTING, USERDATA_FILE } from './generation.ts';
import { lockDir } from './lock.ts';
import { openUserdata, USERDATA_FORMAT } from './userdata-db.ts';
import { removeFile } from './user-dir.ts';

/** 跟著人走的表格，被別張引用的在前面。其他的表格都跟著機器：新加的表格要在這裡或測試的另一份裡選一邊。 */
export const PERSONAL = ['watchlist_group', 'watchlist_item', 'watchlist_note', 'alert', 'alert_event', 'user_setting', 'drawing', 'market_closed'] as const;

/** 資料包最多幾個位元組：5,000 條線、10,000 條刪掉的線也遠遠不到。 */
export const PACKAGE_MAX = 64 * 1024 * 1024;
/** 收進來之前備份自己的，留幾份。 */
const KEEP_BACKUPS = 3;
const MARK = 'package';

export type UserDataErrorCode = 'no-data' | 'not-package' | 'too-new' | 'old-generation' | 'running' | 'exists';
/** 沒有做的原因；文字可以直接給人看，不帶路徑。這幾種都什麼都沒改。 */
export class UserDataError extends Error {
  readonly code: UserDataErrorCode;
  constructor(code: UserDataErrorCode, message: string) {
    super(message);
    this.name = 'UserDataError';
    this.code = code;
  }
}

/** 給人比「這一份是什麼時候的、有多少東西」。時間是毫秒。 */
export interface UserDataInfo {
  generation: number;
  format: number;
  /** 什麼時候做成資料包的；不是資料包（自己正在用的）是 null。 */
  exportedAt: number | null;
  /** 最後一次改是什麼時候；什麼都沒有是 null。 */
  changedAt: number | null;
  groups: number;
  /** 不重複的股票。 */
  instruments: number;
  notes: number;
  alerts: number;
  /** 沒刪的線。 */
  drawings: number;
  settings: number;
  closedDays: number;
}

const tablesOf = (db: DatabaseSync) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((row) => row.name);
const metaOf = (db: DatabaseSync, key: string) => (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
const setMeta = (db: DatabaseSync, key: string, value: string) => { db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value); };

function describe(db: DatabaseSync): UserDataInfo {
  const has = new Set(tablesOf(db));
  const one = (table: string, sql: string) => (has.has(table) ? Number((db.prepare(`SELECT ${sql} AS n FROM ${table}`).get() as { n: number | null }).n ?? 0) : 0);
  const changed = Math.max(...['watchlist_group', 'watchlist_note', 'alert', 'user_setting', 'drawing'].map((table) => one(table, 'max(updated_at)')), one('market_closed', 'max(marked_at)'));
  const exported = metaOf(db, MARK);
  return {
    generation: readGeneration(db), format: readFormat(db), exportedAt: exported === undefined ? null : Number(exported), changedAt: changed ? Math.floor(changed / 1000) : null,
    groups: one('watchlist_group', 'count(*)'), instruments: one('watchlist_item', 'count(DISTINCT instrument)'), notes: one('watchlist_note', 'count(*)'), alerts: one('alert', 'count(*)'),
    drawings: one('drawing', 'sum(deleted_at IS NULL)'), settings: one('user_setting', 'count(*)'), closedDays: one('market_closed', 'count(*)'),
  };
}

function reading<T>(path: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout = 5000'); return work(db); } finally { db.close(); }
}

/** 認得出是資料包、格式看得懂才回；沒有打開過的檔不信任。 */
export function readPackage(file: string): UserDataInfo {
  let info: UserDataInfo;
  try {
    if (statSync(file).size > PACKAGE_MAX) throw new Error('too big');
    info = reading(file, (db) => {
      // 我們做的只有表格與索引。
      if (metaOf(db, MARK) === undefined || db.prepare("SELECT 1 FROM sqlite_master WHERE type NOT IN ('table', 'index')").get()) throw new Error('not ours');
      if ((db.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check !== 'ok') throw new Error('damaged');
      return describe(db);
    });
    if (info.format < 1 || !Number.isSafeInteger(info.exportedAt)) throw new Error('not ours');
  } catch { throw new UserDataError('not-package', '這不是使用者資料包，或檔壞了'); }
  if (info.format > USERDATA_FORMAT) throw new UserDataError('too-new', '這個資料包是比較新的版本做的：先把這一台更新，再放進去');
  return info;
}

const ownFile = (dataDir: string) => join(dataDir, USERDATA_FILE);

/** 這一台現在的使用者資料；還沒有是 undefined。伺服器開著也能看。 */
export function ownUserData(dataDir: string): UserDataInfo | undefined {
  return existsSync(ownFile(dataDir)) ? reading(ownFile(dataDir), describe) : undefined;
}

const flush = (path: string) => { const fd = openSync(path, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); } };

/** 做一個資料包，存成 target（不能已經有）。伺服器開著也能做；做不完就把 target 拿掉。 */
export function exportPackage(dataDir: string, target: string, now: number): UserDataInfo {
  if (!existsSync(ownFile(dataDir))) throw new UserDataError('no-data', '這一台還沒有使用者的資料');
  // 先建一個只有自己讀得到的空檔。
  try { closeSync(openSync(target, 'wx', 0o600)); } catch (error) {
    if ((error as { code?: string }).code === 'EEXIST') throw new UserDataError('exists', '已經有這個檔了：換一個名稱');
    throw error;
  }
  try {
    reading(ownFile(dataDir), (db) => {
      if (readFormat(db) > USERDATA_FORMAT) throw new UserDataError('too-new', '這一台的資料是比較新的版本寫的：先更新程式');
      db.prepare('VACUUM INTO ?').run(target);
    });
    const copy = new DatabaseSync(target);
    try {
      // 清到一半就壞掉的話整個檔不要了，不用留回復的紀錄（裡面有剛刪掉的）。
      copy.exec('PRAGMA journal_mode = OFF; PRAGMA foreign_keys = OFF; PRAGMA secure_delete = ON');
      const keep = new Set<string>([...PERSONAL, 'meta']);
      for (const table of tablesOf(copy)) if (!keep.has(table)) copy.exec(`DELETE FROM "${table}"`);
      setMeta(copy, MARK, String(now));
      copy.exec('VACUUM');
    } finally { copy.close(); }
    flush(target);
    return readPackage(target);
  } catch (error) {
    removeFile(target);
    throw error;
  }
}

/** 拿資料夾的鎖做 work：伺服器開著就不做。 */
async function alone<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  let lock;
  try { lock = lockDir(dataDir); } catch (error) {
    if ((error as { code?: string }).code === 'LOCKED') throw new UserDataError('running', '伺服器還開著：先停掉再做');
    throw error;
  }
  try { return await work(); } finally { lock.release(); }
}

/** 開自己的資料庫來改（格式比較舊就先升級，還沒有就建一個），存進硬碟才回來。 */
async function changing<T>(dataDir: string, now: number, work: (db: DatabaseSync) => T): Promise<T> {
  let opened;
  try { opened = await openUserdata(ownFile(dataDir), { now: () => now * 1000, busyTimeoutMs: 5000 }); } catch (error) {
    if (error instanceof FormatTooNewError) throw new UserDataError('too-new', '這一台的資料是比較新的版本寫的：先更新程式');
    throw error;
  }
  const { db } = opened;
  try {
    db.exec('PRAGMA synchronous = FULL');
    const value = work(db);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return value;
  } finally { db.close(); }
}

const tookOver = (db: DatabaseSync, generation: number, now: number) => {
  setMeta(db, 'generation', String(generation));
  db.prepare('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(TOOK_OVER_SETTING, '1', now * 1000);
};

/** 收進來之前的那一份，照它是第幾代之前的取名；只留最近幾份。 */
function backupOwn(db: DatabaseSync, dataDir: string, generation: number): void {
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `userdata-before-generation${generation}.sqlite`);
  rmSync(path, { force: true });
  db.prepare('VACUUM INTO ?').run(path);
  flush(path);
  const older = readdirSync(dir).filter((name) => /^userdata-before-generation\d+\.sqlite$/.test(name)).map((name) => join(dir, name)).filter((one) => one !== path);
  for (const one of older.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs).slice(KEEP_BACKUPS - 1)) rmSync(one, { force: true });
}

export interface ImportOptions {
  dataDir: string;
  file: string;
  /** 知道別台有的最新一代（沒聽說過是 0）。 */
  newest: number;
  /** 使用者說了：放棄比較新的那些改動。 */
  discard: boolean;
  /** epoch 毫秒。 */
  now: number;
}

/** 把資料包放進這一台，整份換掉跟著人走的資料。回傳現在是第幾代。 */
export function importPackage({ dataDir, file, newest, discard, now }: ImportOptions): Promise<number> {
  return alone(dataDir, async () => {
    // 不是的話不用複製一整份；真的用的是複製出來的那一份，下面再看一次。
    readPackage(file);
    const work = join(dataDir, 'user-data-incoming');
    rmSync(work, { recursive: true, force: true });
    try {
      mkdirSync(work);
      const incoming = join(work, 'package.sqlite');
      copyFileSync(file, incoming);
      const { generation: theirs } = readPackage(incoming);
      const known = Math.max(generationOf(dataDir), newest);
      if (theirs < known && !discard) throw new UserDataError('old-generation', '這個資料包比較舊：放進來會蓋掉比較新的改動');
      // 比較舊的格式在自己的複本上升級，兩邊的欄位才一樣。
      (await openUserdata(incoming, { now: () => now * 1000 })).db.close();
      const next = Math.max(known, theirs) + 1;
      return await changing(dataDir, now, (db) => {
        backupOwn(db, dataDir, next);
        db.prepare('ATTACH DATABASE ? AS incoming').run(incoming);
        inTransaction(db, () => { replacePersonal(db); tookOver(db, next, now); });
        db.exec('DETACH DATABASE incoming');
        return next;
      });
    } finally { rmSync(work, { recursive: true, force: true }); }
  });
}

/** 在交易裡：跟著人走的表格整份換成 incoming 的。 */
function replacePersonal(db: DatabaseSync): void {
  const max = (from: string) => Number((db.prepare(`SELECT ${from}`).get() as { n: number | string | null }).n ?? 0);
  // 裝置存著舊的那一份：版本要比它看過的都大，伺服器才擋得掉照舊的內容做的修改。
  const groups = max('max(revision) AS n FROM main.watchlist_group');
  const alerts = max('max(revision) AS n FROM main.alert');
  const list = Math.max(...['main', 'incoming'].map((side) => max(`value AS n FROM ${side}.meta WHERE key = 'groups_revision'`)));
  for (const table of [...PERSONAL].reverse()) db.exec(`DELETE FROM main.${table}`);
  for (const table of PERSONAL) {
    const columns = (db.prepare(`PRAGMA main.table_info(${table})`).all() as { name: string }[]).map((column) => column.name).join(', ');
    db.exec(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM incoming.${table}`);
  }
  db.prepare('UPDATE main.watchlist_group SET revision = max(revision, ?) + 1').run(groups);
  db.prepare('UPDATE main.alert SET revision = max(revision, ?) + 1').run(alerts);
  setMeta(db, 'groups_revision', String(list + 1));
  // 設定與畫線有自己的身分（epoch）：換掉，裝置就丟掉存著的、重拿整份。
  for (const what of ['user_settings', 'drawings']) {
    setMeta(db, `${what}_revision`, String(max(`value AS n FROM incoming.meta WHERE key = '${what}_revision'`)));
    db.exec(`INSERT INTO main.meta (key, value) VALUES ('${what}_epoch', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
  }
}

/** 就用這一台自己的，放棄別台比較新的改動（最新到第 newest 代）。回傳現在是第幾代。 */
export function keepOwnUserData(dataDir: string, newest: number, now: number): Promise<number> {
  return alone(dataDir, async () => {
    if (!existsSync(ownFile(dataDir))) throw new UserDataError('no-data', '這一台還沒有使用者的資料');
    const next = Math.max(generationOf(dataDir), newest) + 1;
    return changing(dataDir, now, (db) => { inTransaction(db, () => { tookOver(db, next, now); }); return next; });
  });
}
