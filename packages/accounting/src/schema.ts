// 帳務資料庫的格式（第 2 版）：建表、檢視表、開檔與升級。每一欄的意思與單位寫在 FORMAT.md，改這裡要一起改那裡（測試會比對欄位）。
// - 原始層（fetch、raw_row、symbol_fact）只增不改：觸發器擋掉更新與刪除。
// - 整理層只從原始層算出來（derive.ts），隨時可以整個刪掉重算；改算法不用升格式。
// - 使用者自己寫的重抓不回來，重算不碰：check_state，和第 2 版的 USER_TABLES（只增不改：改一次、拿掉一次都是多一列）。
// - 升級不能產生隨機的編號或帶時間的列：兩台各自升級同一份，內容要一模一樣。
// - 不用 STRICT 與數學函式：別的軟體帶的 SQLite 可能比較舊，讀不了。
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { isSealed, openSealed, SealError, sealedFormat } from './sealed.ts';
import type { Bytes, SaveStep, SealedFile, Unsealed } from './sealed.ts';

export const FORMAT_NAME = 'istock-accounting';
export const MAX_DECIMALS = 8;

const RAW = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE fetch (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  query TEXT NOT NULL,
  account TEXT NOT NULL,
  account_type TEXT NOT NULL,
  trading_day TEXT,
  purpose TEXT NOT NULL,
  day_from TEXT,
  day_to TEXT,
  unit TEXT,
  parent_fetch TEXT REFERENCES fetch(id),
  parent_seq INTEGER,
  fetched_at INTEGER NOT NULL,
  client_version TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  row_count INTEGER NOT NULL,
  content_hash TEXT,
  same_as TEXT REFERENCES fetch(id)
);
CREATE INDEX fetch_condition ON fetch (account, query, parent_fetch, parent_seq, day_from, day_to, fetched_at);
CREATE TABLE raw_row (
  fetch_id TEXT NOT NULL REFERENCES fetch(id),
  seq INTEGER NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (fetch_id, seq)
);
CREATE TABLE symbol_fact (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  symbol TEXT NOT NULL,
  venue TEXT,
  name TEXT,
  currency TEXT NOT NULL,
  price_decimals INTEGER NOT NULL,
  quantity_decimals INTEGER NOT NULL,
  multiplier INTEGER NOT NULL,
  observed_day TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
CREATE INDEX symbol_fact_symbol ON symbol_fact (source, symbol);
CREATE TABLE check_state (
  item_id TEXT PRIMARY KEY,
  handled INTEGER NOT NULL,
  note TEXT,
  updated_at INTEGER NOT NULL
);
${['fetch', 'raw_row', 'symbol_fact'].flatMap((t) => ['UPDATE', 'DELETE'].map((op) => `CREATE TRIGGER ${t}_no_${op.toLowerCase()} BEFORE ${op} ON ${t} BEGIN SELECT RAISE(ABORT, '${t} only grows'); END;`)).join('\n')}
${/* INSERT OR REPLACE 不會叫起刪除的觸發器：已經有的編號直接擋。存好的那一次查詢也不能再多塞幾筆。 */''}
CREATE TRIGGER fetch_no_replace BEFORE INSERT ON fetch WHEN EXISTS (SELECT 1 FROM fetch WHERE id = NEW.id) BEGIN SELECT RAISE(ABORT, 'fetch only grows'); END;
CREATE TRIGGER symbol_fact_no_replace BEFORE INSERT ON symbol_fact WHEN EXISTS (SELECT 1 FROM symbol_fact WHERE id = NEW.id) BEGIN SELECT RAISE(ABORT, 'symbol_fact only grows'); END;
CREATE TRIGGER raw_row_no_replace BEFORE INSERT ON raw_row WHEN EXISTS (SELECT 1 FROM raw_row WHERE fetch_id = NEW.fetch_id AND seq = NEW.seq)
  OR NOT EXISTS (SELECT 1 FROM fetch WHERE id = NEW.fetch_id AND same_as IS NULL AND NEW.seq >= 0 AND NEW.seq < row_count) BEGIN SELECT RAISE(ABORT, 'raw_row only grows'); END;
`;

const DERIVED = `
CREATE TABLE currency (currency TEXT PRIMARY KEY, amount_decimals INTEGER NOT NULL);
CREATE TABLE account (
  account TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  type TEXT NOT NULL,
  currency TEXT
);
CREATE TABLE instrument (
  instrument TEXT PRIMARY KEY,
  venue TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT,
  currency TEXT NOT NULL,
  price_decimals INTEGER NOT NULL,
  quantity_decimals INTEGER NOT NULL,
  multiplier INTEGER NOT NULL
);
CREATE TABLE covered_day (
  account TEXT NOT NULL,
  what TEXT NOT NULL,
  day TEXT NOT NULL,
  state TEXT NOT NULL,
  late INTEGER NOT NULL,
  fetch_id TEXT NOT NULL,
  PRIMARY KEY (account, what, day)
);
CREATE TABLE position_day (
  trading_day TEXT NOT NULL,
  account TEXT NOT NULL,
  instrument TEXT NOT NULL,
  kind TEXT NOT NULL,
  direction TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  avg_price INTEGER NOT NULL,
  last_price INTEGER,
  unrealized INTEGER,
  currency TEXT NOT NULL,
  late INTEGER NOT NULL,
  lots_complete INTEGER NOT NULL,
  PRIMARY KEY (trading_day, account, instrument, kind, direction)
);
CREATE TABLE open_lot (
  lot_id TEXT PRIMARY KEY,
  trade_id TEXT,
  as_of_day TEXT NOT NULL,
  account TEXT NOT NULL,
  instrument TEXT NOT NULL,
  kind TEXT NOT NULL,
  direction TEXT NOT NULL,
  open_day TEXT NOT NULL,
  price INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  fee INTEGER,
  currency TEXT NOT NULL,
  order_no TEXT
);
CREATE TABLE realized (
  realized_id TEXT PRIMARY KEY,
  close_day TEXT NOT NULL,
  account TEXT NOT NULL,
  instrument TEXT NOT NULL,
  kind TEXT NOT NULL,
  direction TEXT NOT NULL,
  price INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  pnl INTEGER NOT NULL,
  return_ratio REAL,
  close_cost INTEGER,
  day_trade_quantity INTEGER,
  currency TEXT NOT NULL,
  order_no TEXT,
  lots_complete INTEGER NOT NULL
);
CREATE INDEX realized_day ON realized (close_day);
CREATE TABLE closed_lot (
  realized_id TEXT NOT NULL REFERENCES realized(realized_id),
  lot_no INTEGER NOT NULL,
  trade_id TEXT,
  open_day TEXT NOT NULL,
  price INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  cost INTEGER,
  fee INTEGER,
  tax INTEGER,
  interest INTEGER,
  borrow_fee INTEGER,
  day_trade INTEGER NOT NULL,
  currency TEXT NOT NULL,
  order_no TEXT,
  PRIMARY KEY (realized_id, lot_no)
);
CREATE TABLE trade (
  trade_id TEXT PRIMARY KEY,
  trading_day TEXT NOT NULL,
  account TEXT NOT NULL,
  instrument TEXT NOT NULL,
  kind TEXT NOT NULL,
  direction TEXT NOT NULL,
  side TEXT NOT NULL,
  role TEXT NOT NULL,
  price INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  fee INTEGER,
  tax INTEGER,
  day_trade_quantity INTEGER,
  currency TEXT NOT NULL,
  order_no TEXT,
  complete INTEGER NOT NULL
);
CREATE INDEX trade_day ON trade (trading_day);
CREATE TABLE trade_part (
  trade_id TEXT NOT NULL REFERENCES trade(trade_id),
  part_no INTEGER NOT NULL,
  what TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  lot_no INTEGER,
  quantity INTEGER NOT NULL,
  PRIMARY KEY (trade_id, part_no)
);
CREATE TABLE check_item (
  item_id TEXT PRIMARY KEY,
  what TEXT NOT NULL,
  day TEXT NOT NULL,
  account TEXT NOT NULL,
  instrument TEXT,
  kind TEXT,
  direction TEXT,
  expected INTEGER,
  actual INTEGER,
  unit TEXT,
  reason TEXT NOT NULL,
  ref_id TEXT
);
`;
/** 整理層的表，刪的順序（有引用的先刪）。 */
export const DERIVED_TABLES = ['trade_part', 'trade', 'closed_lot', 'realized', 'open_lot', 'position_day', 'covered_day', 'check_item', 'instrument', 'account', 'currency'] as const;
export const RAW_TABLES = ['fetch', 'raw_row', 'symbol_fact'] as const;
/** 使用者自己寫的、只增不改的（user.ts）：每個對象看 written_at 最新的那一列，那一列的值是空的就是拿掉了。 */
export const USER_TABLES = ['holding_mark', 'dividend_received', 'fee_plan'] as const;

/** 10 的幾次方，寫成 CASE：不是每個軟體帶的 SQLite 都有 pow()。 */
const power = (column: string) => `CASE ${column} ${Array.from({ length: MAX_DECIMALS + 1 }, (_, d) => `WHEN ${d} THEN 1${'0'.repeat(d)}.0`).join(' ')} END`;
const price = (c: string) => `${c} / (${power('i.price_decimals')})`;
const shares = (c: string) => `CASE i.quantity_decimals WHEN 0 THEN ${c} ELSE ${c} / (${power('i.quantity_decimals')}) END`;
const money = (c: string) => `CASE c.amount_decimals WHEN 0 THEN ${c} ELSE ${c} / (${power('c.amount_decimals')}) END`;
const WHO = 't.account, t.instrument, i.venue, i.symbol, i.name, t.kind, t.direction';
const FROM = (table: string) => `FROM ${table} t JOIN instrument i ON i.instrument = t.instrument JOIN currency c ON c.currency = t.currency`;

/** 給外面讀的檢視表：名稱與欄位固定，整數已經換回一般的小數。以後只加欄位（加在最後面），不改、不刪。 */
const VIEWS = `
CREATE VIEW v_trade AS SELECT t.trade_id, t.trading_day, ${WHO}, t.side, t.role, ${shares('t.quantity')} AS quantity, ${price('t.price')} AS price,
  ${money('t.fee')} AS fee, ${money('t.tax')} AS tax, ${shares('t.day_trade_quantity')} AS day_trade_quantity, t.currency, t.order_no, t.complete ${FROM('trade')};
CREATE VIEW v_realized AS SELECT t.realized_id, t.close_day, ${WHO}, ${shares('t.quantity')} AS quantity, ${price('t.price')} AS price, ${money('t.pnl')} AS pnl,
  t.return_ratio, ${money('t.close_cost')} AS close_cost, ${shares('t.day_trade_quantity')} AS day_trade_quantity, t.currency, t.order_no, t.lots_complete ${FROM('realized')};
CREATE VIEW v_closed_lot AS SELECT t.realized_id, l.lot_no, l.trade_id, l.open_day, t.close_day, ${WHO}, ${shares('l.quantity')} AS quantity, ${price('l.price')} AS open_price,
  ${price('t.price')} AS close_price, ${money('l.cost')} AS cost, ${money('l.fee')} AS fee, ${money('l.tax')} AS tax, ${money('l.interest')} AS interest,
  ${money('l.borrow_fee')} AS borrow_fee, l.day_trade, t.currency, l.order_no
  FROM closed_lot l JOIN realized t ON t.realized_id = l.realized_id JOIN instrument i ON i.instrument = t.instrument JOIN currency c ON c.currency = t.currency;
CREATE VIEW v_open_lot AS SELECT t.trade_id, t.as_of_day, t.open_day, ${WHO}, ${shares('t.quantity')} AS quantity, ${price('t.price')} AS price, ${money('t.fee')} AS fee,
  t.currency, t.order_no ${FROM('open_lot')};
CREATE VIEW v_position_day AS SELECT t.trading_day, ${WHO}, ${shares('t.quantity')} AS quantity, ${price('t.avg_price')} AS avg_price, ${price('t.last_price')} AS last_price,
  ${money('t.unrealized')} AS unrealized, t.currency, t.late, t.lots_complete ${FROM('position_day')};
CREATE VIEW v_covered_day AS SELECT account, what, day, state, late FROM covered_day;
CREATE VIEW v_check_item AS SELECT t.item_id, t.what, t.day, t.account, t.instrument, i.symbol, i.name, t.kind, t.direction, t.expected, t.actual, t.unit, t.reason, t.ref_id,
  COALESCE(s.handled, 0) AS handled, s.note
  FROM check_item t LEFT JOIN instrument i ON i.instrument = t.instrument LEFT JOIN check_state s ON s.item_id = t.item_id;
`;

/** 每個對象現在算數的那一列：時間一樣的看編號大的，兩台算出來才會一樣。 */
const current = (table: string, value: string, keys: readonly string[], columns: string) => `SELECT ${columns}, t.written_at AS updated_at FROM ${table} t WHERE t.${value} IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM ${table} n WHERE ${keys.map((k) => `n.${k} = t.${k}`).join(' AND ')} AND (n.written_at > t.written_at OR (n.written_at = t.written_at AND n.id > t.id)))`;
const VERSION_2 = `
CREATE TABLE holding_mark (
  id TEXT PRIMARY KEY,
  instrument TEXT NOT NULL,
  mark TEXT,
  written_at INTEGER NOT NULL
);
CREATE INDEX holding_mark_key ON holding_mark (instrument, written_at);
CREATE TABLE dividend_received (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  instrument TEXT NOT NULL,
  ex_day TEXT NOT NULL,
  amount REAL,
  written_at INTEGER NOT NULL
);
CREATE INDEX dividend_received_key ON dividend_received (account, instrument, ex_day, written_at);
CREATE TABLE fee_plan (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  from_day TEXT NOT NULL,
  discount REAL,
  min_fee REAL,
  basis TEXT,
  written_at INTEGER NOT NULL
);
CREATE INDEX fee_plan_key ON fee_plan (account, from_day, written_at);
${USER_TABLES.map((t) => `CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} only grows'); END;
CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} only grows'); END;
CREATE TRIGGER ${t}_no_replace BEFORE INSERT ON ${t} WHEN EXISTS (SELECT 1 FROM ${t} WHERE id = NEW.id) BEGIN SELECT RAISE(ABORT, '${t} only grows'); END;`).join('\n')}
ALTER TABLE closed_lot ADD COLUMN ex_dividend INTEGER;
DROP VIEW v_closed_lot;
CREATE VIEW v_closed_lot AS SELECT t.realized_id, l.lot_no, l.trade_id, l.open_day, t.close_day, ${WHO}, ${shares('l.quantity')} AS quantity, ${price('l.price')} AS open_price,
  ${price('t.price')} AS close_price, ${money('l.cost')} AS cost, ${money('l.fee')} AS fee, ${money('l.tax')} AS tax, ${money('l.interest')} AS interest,
  ${money('l.borrow_fee')} AS borrow_fee, l.day_trade, t.currency, l.order_no, ${money('l.ex_dividend')} AS ex_dividend
  FROM closed_lot l JOIN realized t ON t.realized_id = l.realized_id JOIN instrument i ON i.instrument = t.instrument JOIN currency c ON c.currency = t.currency;
CREATE VIEW v_holding_mark AS ${current('holding_mark', 'mark', ['instrument'], 't.instrument, t.mark')};
CREATE VIEW v_dividend_received AS ${current('dividend_received', 'amount', ['account', 'instrument', 'ex_day'], 't.account, t.instrument, t.ex_day, t.amount')};
CREATE VIEW v_fee_plan AS ${current('fee_plan', 'discount', ['account', 'from_day'], 't.account, t.from_day, t.discount, t.min_fee, t.basis')};
`;
export const VIEW_NAMES = ['v_trade', 'v_realized', 'v_closed_lot', 'v_open_lot', 'v_position_day', 'v_covered_day', 'v_check_item', 'v_holding_mark', 'v_dividend_received', 'v_fee_plan'] as const;

/** 第 n 個把第 n 版轉成第 n+1 版（在同一個交易裡跑）。 */
export type Migration = (db: DatabaseSync) => void;
export const MIGRATIONS: readonly Migration[] = [(db) => db.exec(RAW + DERIVED + VIEWS), (db) => db.exec(VERSION_2)];
export const FORMAT_VERSION = MIGRATIONS.length;

/** 不是這個程式開得了的檔：tooNew 格式比程式新；foreign 不是帳務資料庫。 */
export class AccountingFormatError extends Error {
  readonly code: 'tooNew' | 'foreign';
  constructor(code: 'tooNew' | 'foreign', message: string) {
    super(message);
    this.name = 'AccountingFormatError';
    this.code = code;
  }
}

/** 檔的格式版本；全新的空檔是 0。是別的東西、或版本看不懂就丟出錯誤。 */
export function readFormatVersion(db: DatabaseSync, supported = FORMAT_VERSION): number {
  const names = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
  if (names.size === 0) return 0;
  const meta = names.has('meta') ? new Map((db.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[]).map((r) => [r.key, r.value])) : new Map<string, string>();
  const version = meta.get('formatVersion') ?? '';
  if (meta.get('format') !== FORMAT_NAME || !/^[1-9]\d{0,8}$/.test(version)) throw new AccountingFormatError('foreign', '這個檔不是帳務資料庫，不打開');
  if (Number(version) > supported) throw new AccountingFormatError('tooNew', `帳務資料庫的格式是第 ${version} 版，這個程式只認得到第 ${supported} 版：請更新程式`);
  return Number(version);
}

export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  // 已經在交易裡：併進外面那一個，一起成功或一起取消。
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    // 有些錯誤（例如磁碟滿了）SQLite 自己已經退回：再退一次會失敗，不要蓋掉原本的錯誤。
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** 記憶體裡的資料庫。image 是整份 SQLite 的內容（會被改到開頭的兩個位元組）。 */
export function openMemory(image?: Buffer): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  try {
    // 排序用的暫存檔也不寫到硬碟：裡面會有沒加密的內容。
    db.exec('PRAGMA temp_store = MEMORY');
    if (image) {
      // WAL 模式的檔在記憶體裡打不開：開頭這兩個位元組改成一般模式，內容不受影響。
      if (image[18] === 2) image[18] = image[19] = 1;
      db.deserialize(image);
    }
    return db;
  } catch (error) { db.close(); throw error; }
}
/** 整份 SQLite 現在的內容，拿去加密。 */
export function imageOf(db: DatabaseSync): Unsealed {
  const bytes = db.serialize();
  return { image: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), format: readFormatVersion(db, Infinity) };
}

/** 用唯讀的連線看：不動那個檔。加密的檔要給 key，讀進來的是那一刻存好的，之後別人存的看不到。 */
export function openReadOnly(path: string, supported = FORMAT_VERSION, key?: Bytes): DatabaseSync {
  const sealed = key ? openSealed(path, key, { supported, readOnly: true }) : undefined;
  if (key && !sealed?.content) throw new AccountingFormatError('foreign', '找不到帳務資料庫');
  if (!key && isSealed(path)) throw new SealError('needKey');
  const db = sealed ? openMemory(sealed.content!.image) : new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  try {
    if (readFormatVersion(db, supported) === 0) throw new AccountingFormatError('foreign', '這個檔是空的，不是帳務資料庫');
    if (sealed) db.exec('PRAGMA query_only = ON');
    return db;
  } catch (error) { db.close(); throw error; }
}

export interface OpenOptions {
  /** 現在的時間（毫秒），只用在備份的檔名。 */
  now(): number;
  /**
   * 32 個位元組的鑰匙。給了就只收加密的檔（沒有就建一個），整個資料庫放在記憶體，改了要叫 save 才寫到硬碟。
   * 同一時間只能有一個人打開來寫。沒給就是一般的 SQLite 檔。
   */
  key?: Bytes | undefined;
  /** 測試換掉。 */
  migrations?: readonly Migration[] | undefined;
  /** 測試用：存到哪一步。 */
  onStep?: ((step: SaveStep) => void) | undefined;
}
export interface OpenedAccounting {
  db: DatabaseSync;
  /** 升級之前備份到哪裡；沒有升級就沒有。 */
  backupPath: string | undefined;
  /** 把記憶體裡的存到硬碟，回來了才算存好。丟出錯誤的話，記憶體裡的就不能再用：關掉、重新打開。一般的檔本來就寫在硬碟，什麼都不做。
   * lastGood：剛存好的這一份也留成前一晚的（匯入之後用）。 */
  save(lastGood?: boolean): void;
  /** 加密的檔不見或壞了，改用前一晚留的那一份。 */
  recovered: SealedFile['recovered'];
}

/** 比程式舊的升級到最新，在一個交易裡，失敗就整個退回。 */
export function upgrade(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS): void {
  inTransaction(db, () => {
    // 上面讀版本到現在，別的程序可能已經升級過了：拿到寫入的鎖之後再讀一次，不把同一步做兩次。
    const current = readFormatVersion(db, migrations.length);
    for (const migrate of migrations.slice(current)) migrate(db);
    const set = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
    set.run('format', FORMAT_NAME);
    set.run('formatVersion', String(migrations.length));
  });
}
function backupPathFor(path: string, version: number, now: number): string {
  const dir = join(dirname(path), 'backups');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${basename(path, '.sqlite')}-format${version}-${new Date(now).toISOString().replace(/[-:]|\.\d+/g, '')}-${randomUUID().slice(0, 8)}.sqlite`);
}
/** 沒升成、原本的檔沒有變：剛抄的那一份是多的。伺服器每幾分鐘會再試一次，不刪會一直疊。 */
function dropBackup(path: string | undefined): void { if (path) try { unlinkSync(path); } catch { /* 沒抄成，或下次再說 */ } }

/**
 * 開（沒有就新建）帳務資料庫。格式比程式新、或不是帳務資料庫就丟出 AccountingFormatError，不動那個檔；
 * 比程式舊的先備份到旁邊的 backups/，再在一個交易裡升級，失敗就整個退回。
 * 加密的檔打不開（鑰匙不對、壞了而且沒有前一晚的）丟出 SealError，不動任何檔。
 */
export async function openAccounting(path: string, options: OpenOptions): Promise<OpenedAccounting> {
  const migrations = options.migrations ?? MIGRATIONS;
  if (options.key) return openInMemory(path, options.key, migrations, options);
  if (isSealed(path)) throw new SealError('needKey');
  if (existsSync(path)) {
    const probe = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
    try { readFormatVersion(probe, migrations.length); } finally { probe.close(); }
  }
  const db = new DatabaseSync(path, { timeout: 5_000 });
  try {
    const version = readFormatVersion(db, migrations.length);
    let backupPath: string | undefined;
    if (version < migrations.length) {
      if (version > 0) {
        backupPath = backupPathFor(path, version, options.now());
      }
      try { if (backupPath) await backup(db, backupPath); upgrade(db, migrations); } catch (error) { dropBackup(backupPath); throw error; }
    }
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    return { db, backupPath, save() {}, recovered: undefined };
  } catch (error) { db.close(); throw error; }
}

function openInMemory(path: string, key: Bytes, migrations: readonly Migration[], options: OpenOptions): OpenedAccounting {
  const file = openSealed(path, key, { supported: migrations.length, onStep: options.onStep });
  const db = openMemory(file.content?.image);
  // 打開之後就用資料庫的那一份，原本的內容不用一直佔著記憶體。
  file.content = undefined;
  let version = 0;
  let backupPath: string | undefined;
  try {
    const save = (lastGood?: boolean) => {
      if (db.isTransaction) throw new TypeError('交易還沒結束，不能存');
      file.save(imageOf(db), lastGood);
    };
    version = readFormatVersion(db, migrations.length);
    if (version < migrations.length) {
      if (version > 0) {
        // 照抄加密的檔：不會多出沒加密的一份。
        backupPath = backupPathFor(path, version, options.now());
        copyFileSync(file.source, backupPath);
      }
      upgrade(db, migrations);
    }
    // 新的、升級過的、改用前一晚的：馬上存一次，硬碟上一直有一份完整的。
    if (version < migrations.length || file.recovered) save();
    return { db, backupPath, save, recovered: file.recovered };
  } catch (error) {
    db.close();
    // 存到一半才失敗的，硬碟上可能已經是新的：看檔頭，真的還是原本那一版才刪。
    if (!file.recovered && sealedFormat(path) === version) dropBackup(backupPath);
    throw error;
  }
}
