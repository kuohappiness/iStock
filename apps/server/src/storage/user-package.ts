// 使用者資料包（docs/tasks/linux-host.md 3.5）：在兩台之間搬的只有「跟著人走」的資料，裝置、網址、補資料的進度與查詢的帳各留各的。
// - 資料包就是一個 userdata.sqlite，只留下面 PERSONAL 列的表格，其他的清空、重新整理過（刪掉的內容不會留在檔裡）。
//   格式版本跟著走：比較舊的收進來時照平常的升級，比程式新的不收。
// - 收進來要伺服器停著（拿資料夾的鎖）。先備份自己的，再在一個交易裡整份換掉：中途斷電不是舊的就是新的。
// - 世代編號（generation.ts）：收進來、或決定用自己這一份，就變成兩邊最大的加一。比較舊的不收，要使用者明白說放棄比較新的。
// - 編號看不出兩邊都改過（接手用的是昨天的備份、接手到一半又回來用原本的）：收進來時記下那一份內容的指紋（BASE），跟著資料包走。
//   自己現在的內容不是對方分出去的那一份，也和資料包不一樣，就是有對方沒有的改動：一樣要使用者說放棄才收。
// - 那一天不查歷史（TOOK_OVER_SETTING，core/scheduler.ts）：不知道另一台今天已經向來源查了多少，額度是合起來算的。
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FormatTooNewError, inTransaction, readFormat } from './format.ts';
import { generationOf, isGeneration, present, readGeneration, TOOK_OVER_SETTING, USERDATA_FILE } from './generation.ts';
import { lockDir } from './lock.ts';
import { openUserdata, USERDATA_FORMAT } from './userdata-db.ts';
import { removeFile } from './user-dir.ts';

/** 跟著人走的表格，被別張引用的在前面。其他的表格都跟著機器：新加的表格要在這裡或測試的另一份裡選一邊。 */
export const PERSONAL = ['watchlist_group', 'watchlist_item', 'watchlist_note', 'alert', 'alert_event', 'user_setting', 'drawing', 'market_closed'] as const;

/** 資料包最多幾個位元組：5,000 條線、10,000 條刪掉的線也遠遠不到。 */
export const PACKAGE_MAX = 64 * 1024 * 1024;
/** 收進來之前備份自己的，留幾份。 */
const KEEP_BACKUPS = 3;
/** 伺服器的資料夾裡做到一半的東西；當掉留下的，過這麼久之後下一次用時清掉。 */
const WORK = 'user-data-work-';
const WORK_OLD_MS = 60 * 60_000;
/** meta 的欄位：什麼時候做成資料包的（毫秒）；收進來那一刻內容的指紋；收進來的時間、那一份最後改的時間（微秒）。 */
const MARK = 'package';
const BASE = 'user-data.base';
const TAKEN_AT = 'user-data.taken-at';
const CHANGED_AT = 'user-data.changed-at';

export type UserDataErrorCode = 'no-data' | 'not-package' | 'too-new' | 'old-generation' | 'both-changed' | 'running' | 'exists';
/** 沒有做的原因；文字可以直接給人看，不帶路徑。這幾種都沒有動到使用者的資料。 */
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
  /** 最後一次改是什麼時候（刪除也算）；沒改過是 null。 */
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
  // 刪掉的看做過的指令：收進來之前的是原本那一份的，不算。
  const changed = Math.max(...['watchlist_group', 'watchlist_note', 'alert', 'user_setting', 'drawing'].map((table) => one(table, 'max(updated_at)')), one('market_closed', 'max(marked_at)'),
    one('watchlist_op', `max(CASE WHEN done_at > ${Number(metaOf(db, TAKEN_AT) ?? 0)} THEN done_at END)`), Number(metaOf(db, CHANGED_AT) ?? 0));
  const exported = metaOf(db, MARK);
  return {
    generation: readGeneration(db), format: readFormat(db), exportedAt: exported === undefined ? null : Number(exported), changedAt: changed ? Math.floor(changed / 1000) : null,
    groups: one('watchlist_group', 'count(*)'), instruments: one('watchlist_item', 'count(DISTINCT instrument)'), notes: one('watchlist_note', 'count(*)'), alerts: one('alert', 'count(*)'),
    drawings: one('drawing', 'sum(deleted_at IS NULL)'), settings: one('user_setting', 'count(*)'), closedDays: one('market_closed', 'count(*)'),
  };
}

/** 使用者自己改得到的內容的指紋；什麼都沒有是 undefined。伺服器自己會改的（提醒現在在哪一邊、紀錄、版本號、時間）不算。加了欄位就會不一樣：多問一次而已。 */
function contentOf(db: DatabaseSync): string | undefined {
  const rows = [
    'SELECT id, name, position, live FROM watchlist_group ORDER BY id', 'SELECT group_id, instrument, position FROM watchlist_item ORDER BY group_id, instrument', 'SELECT instrument, note FROM watchlist_note ORDER BY instrument',
    'SELECT id, instrument, condition, value, enabled, daily FROM alert ORDER BY id', 'SELECT key, value FROM user_setting ORDER BY key', 'SELECT id, body FROM drawing WHERE deleted_at IS NULL ORDER BY id',
    'SELECT venue, trading_day FROM market_closed ORDER BY venue, trading_day',
  ].map((sql) => db.prepare(sql).all());
  return rows.some((some) => some.length) ? createHash('sha256').update(JSON.stringify(rows)).digest('hex') : undefined;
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
      // 我們做的只有表格與索引；沒有記什麼時候做的（exportedAt 是空的）下面會擋。
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type NOT IN ('table', 'index')").get()) throw new Error('not ours');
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
  return present(ownFile(dataDir)) ? reading(ownFile(dataDir), describe) : undefined;
}

const flush = (path: string) => { const fd = openSync(path, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); } };

/** 在伺服器的資料夾裡開一個暫時的資料夾做 work，做完就刪：做到一半的檔裡有不該帶出去的。 */
async function inWork<T>(dataDir: string, work: (folder: string) => Promise<T> | T): Promise<T> {
  for (const name of readdirSync(dataDir)) if (name.startsWith(WORK) && Date.now() - statSync(join(dataDir, name)).mtimeMs > WORK_OLD_MS) rmSync(join(dataDir, name), { recursive: true, force: true });
  const folder = mkdtempSync(join(dataDir, WORK));
  try { return await work(folder); } finally { rmSync(folder, { recursive: true, force: true }); }
}

/** 做一個資料包，存成 target（不能已經有）。伺服器開著也能做；做不完就把 target 拿掉。 */
export async function exportPackage(dataDir: string, target: string, now: number): Promise<UserDataInfo> {
  if (!present(ownFile(dataDir))) throw new UserDataError('no-data', '這一台還沒有使用者的資料');
  // 先佔住名稱，只有自己讀得到。
  try { closeSync(openSync(target, 'wx', 0o600)); } catch (error) {
    if ((error as { code?: string }).code === 'EEXIST') throw new UserDataError('exists', '已經有這個檔了：換一個名稱');
    throw error;
  }
  try {
    // 清好了才放到使用者的資料夾。
    await inWork(dataDir, (folder) => {
      const path = join(folder, 'package.sqlite');
      // 複製過去時權限也跟著。
      closeSync(openSync(path, 'wx', 0o600));
      reading(ownFile(dataDir), (db) => { db.prepare('VACUUM INTO ?').run(path); });
      const copy = new DatabaseSync(path);
      try {
        const { changedAt } = describe(copy);
        const keep = new Set<string>([...PERSONAL, 'meta']);
        for (const table of tablesOf(copy)) if (!keep.has(table)) copy.exec(`DELETE FROM "${table}"`);
        setMeta(copy, CHANGED_AT, String((changedAt ?? 0) * 1000));
        setMeta(copy, MARK, String(now));
        // 刪掉的內容還在檔裡，重新整理一次才真的不見。
        copy.exec('VACUUM');
      } finally { copy.close(); }
      copyFileSync(path, target);
    });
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
    return work(db);
  } finally { db.close(); }
}

const tookOver = (db: DatabaseSync, generation: number, now: number) => {
  setMeta(db, 'generation', String(generation));
  db.prepare('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(TOOK_OVER_SETTING, String(now * 1000), now * 1000);
};

/** 收進來之前的那一份，照它是第幾代之前的取名；只留最近幾份。 */
function backupOwn(db: DatabaseSync, dataDir: string, generation: number): void {
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `userdata-before-generation${generation}.sqlite`);
  // 做好了才用這個名稱：空間滿了不會留下像備份的空檔。
  const half = `${path}.tmp`;
  rmSync(half, { force: true });
  try {
    db.prepare('VACUUM INTO ?').run(half);
    flush(half);
    renameSync(half, path);
  } catch (error) {
    rmSync(half, { force: true });
    throw error;
  }
  const older = readdirSync(dir).filter((name) => /^userdata-before-generation\d+\.sqlite$/.test(name)).map((name) => join(dir, name)).filter((one) => one !== path);
  for (const one of older.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs).slice(KEEP_BACKUPS - 1)) rmSync(one, { force: true });
}

export interface ImportOptions {
  dataDir: string;
  file: string;
  /** 知道別台有的最新一代（沒聽說過是 0）。 */
  newest: number;
  /** 使用者說了：放棄比較新的、或只有這一台有的那些改動。 */
  discard: boolean;
  /** epoch 毫秒。 */
  now: number;
}

/** 換過之後是第幾代。 */
function after(generation: number): number {
  if (!isGeneration(generation + 1)) throw new Error('世代編號太大，不能再換');
  return generation + 1;
}

/** 把資料包放進這一台，整份換掉跟著人走的資料。回傳現在是第幾代。 */
export function importPackage({ dataDir, file, newest, discard, now }: ImportOptions): Promise<number> {
  return alone(dataDir, () => {
    // 不是的話不用複製一整份；真的用的是複製出來的那一份，下面再看一次。
    readPackage(file);
    return inWork(dataDir, async (folder) => {
      const incoming = join(folder, 'package.sqlite');
      copyFileSync(file, incoming, constants.COPYFILE_EXCL);
      const { generation: theirs, changedAt } = readPackage(incoming);
      const known = Math.max(generationOf(dataDir), newest);
      if (theirs < known && !discard) throw new UserDataError('old-generation', '這個資料包比較舊：放進來會蓋掉比較新的改動');
      const next = after(Math.max(known, theirs));
      // 比較舊的格式在自己的複本上升級，兩邊的欄位才一樣。
      const { db: sent } = await openUserdata(incoming, { now: () => now * 1000 });
      let content: string | undefined;
      let base: string | undefined;
      try { content = contentOf(sent); base = metaOf(sent, BASE); } finally { sent.close(); }
      return changing(dataDir, now, (db) => {
        const own = contentOf(db);
        if (own !== undefined && own !== content && own !== base && !discard) throw new UserDataError('both-changed', '這一台有資料包裡沒有的改動：放進來會蓋掉它們');
        backupOwn(db, dataDir, next);
        db.prepare('ATTACH DATABASE ? AS incoming').run(incoming);
        inTransaction(db, () => {
          replacePersonal(db);
          setMeta(db, BASE, content ?? '');
          setMeta(db, TAKEN_AT, String(now * 1000));
          setMeta(db, CHANGED_AT, String((changedAt ?? 0) * 1000));
          tookOver(db, next, now);
        });
        db.exec('DETACH DATABASE incoming');
        return next;
      });
    });
  });
}

/** 在交易裡：跟著人走的表格整份換成 incoming 的。 */
function replacePersonal(db: DatabaseSync): void {
  const max = (from: string) => Number((db.prepare(`SELECT ${from}`).get() as { n: number | string | null }).n ?? 0);
  // 裝置存著舊的那一份：版本要比它在這一台看過的都大，伺服器才擋得掉照舊的內容做的修改。
  const groups = max('max(revision) AS n FROM main.watchlist_group');
  const alerts = max('max(revision) AS n FROM main.alert');
  for (const table of [...PERSONAL].reverse()) db.exec(`DELETE FROM main.${table}`);
  for (const table of PERSONAL) {
    const columns = (db.prepare(`PRAGMA main.table_info(${table})`).all() as { name: string }[]).map((column) => column.name).join(', ');
    db.exec(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM incoming.${table}`);
  }
  db.prepare('UPDATE main.watchlist_group SET revision = ?').run(groups + 1);
  db.prepare('UPDATE main.alert SET revision = ?').run(alerts + 1);
  setMeta(db, 'groups_revision', String(max("value AS n FROM main.meta WHERE key = 'groups_revision'") + 1));
  // 設定與畫線有自己的身分（epoch）：換掉，裝置就丟掉存著的、重拿整份。
  for (const what of ['user_settings', 'drawings']) {
    setMeta(db, `${what}_revision`, String(max(`value AS n FROM incoming.meta WHERE key = '${what}_revision'`)));
    db.exec(`INSERT INTO main.meta (key, value) VALUES ('${what}_epoch', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
  }
}

/** 就用這一台自己的，放棄別台比較新的改動（最新到第 newest 代）。回傳現在是第幾代。 */
export function keepOwnUserData(dataDir: string, newest: number, now: number): Promise<number> {
  return alone(dataDir, async () => {
    if (!present(ownFile(dataDir))) throw new UserDataError('no-data', '這一台還沒有使用者的資料');
    const next = after(Math.max(generationOf(dataDir), newest));
    return changing(dataDir, now, (db) => { inTransaction(db, () => { tookOver(db, next, now); }); return next; });
  });
}
