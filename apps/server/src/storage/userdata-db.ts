// userdata.sqlite：自選股、配對過的裝置、當天停掉查詢的狀態（D-005；docs/tasks/skeleton.md 3b；草案 6.5）。重抓不回來，要一起寫的放在這個檔。
// 第 2 版（骨架第 4 段）加上：設定（私人網路的網址）、使用者標記的休市日、裝置的推播訂閱（撤銷裝置時同一個交易刪掉）。
// 只在寫入的背景執行緒裡開（writer-worker.ts）；測試直接呼叫這裡的函式。
// - 格式版本記在整個檔一個（meta 的 format）。開啟時比程式新就拒絕、不動那個檔（先用唯讀的連線看）；要升級時先用 SQLite 的備份功能備份，
//   再在一個交易裡轉換，失敗就整個退回，原本的檔不變（D-004 第 5 點）。
// - 自選股的正本在伺服器。每個指令帶 op_id：收過的照原本的結果回、不再做一次；做指令與記 op_id 在同一個交易裡。watchlist_op 💡 留 7 天。
// - 排序與改名帶 revision，舊了就拒絕；群組的增刪與排序看整份清單的 revision（meta 的 groups_revision，規格的表格之外加的）。
// - 上限 💡 50 個群組、每個群組 500 檔、名稱 50 個字；被拒絕的指令什麼都不改。
// - 裝置的名稱（label）、鑰匙的雜湊都不寫進 log（log 模組也會擋）。
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { parseInstrumentId } from '@istock/model';
import type { InstrumentId, Micros, TradingDay } from '@istock/model';
import { FormatTooNewError, hasTables, inTransaction, readFormat } from './format.ts';

export const LIMITS = { groups: 50, itemsPerGroup: 500, nameLength: 50 } as const;
/** 💡 做過的指令留 7 天（系統時鐘）。 */
export const OP_RETENTION_MICROS = 7 * 24 * 3600 * 1_000_000;

const SCHEMA_V1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE watchlist_group (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE watchlist_item (
  group_id TEXT NOT NULL REFERENCES watchlist_group(id) ON DELETE CASCADE,
  instrument TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (group_id, instrument)
);
CREATE TABLE watchlist_op (
  op_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  result TEXT NOT NULL,
  done_at INTEGER NOT NULL
);
CREATE INDEX watchlist_op_done ON watchlist_op (done_at);
CREATE TABLE device (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  key_hash BLOB NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
CREATE TABLE source_halt (
  source TEXT PRIMARY KEY,
  trading_day TEXT NOT NULL,
  reason TEXT NOT NULL,
  halted_at INTEGER NOT NULL
);
CREATE TABLE query_ledger (
  source TEXT PRIMARY KEY,
  trading_day TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO meta (key, value) VALUES ('groups_revision', '0');
`;

/** 一個升級：第 n 個把第 n 版轉成第 n+1 版（在同一個交易裡跑）。 */
export type Migration = (db: DatabaseSync) => void;

/** 第 2 版（骨架第 4 段）：設定、使用者標記的休市日、推播訂閱。 */
const SCHEMA_V2 = `
CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE market_closed (
  venue TEXT NOT NULL,
  trading_day TEXT NOT NULL,
  marked_at INTEGER NOT NULL,
  PRIMARY KEY (venue, trading_day)
);
CREATE TABLE push_subscription (
  endpoint TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX push_subscription_device ON push_subscription (device_id);
`;

/** 第 0 版（全新的檔）建出第 1 版的表格；第 1 版升第 2 版。 */
export const MIGRATIONS: readonly Migration[] = [(db) => db.exec(SCHEMA_V1), (db) => db.exec(SCHEMA_V2)];
export const USERDATA_FORMAT = MIGRATIONS.length;

export interface OpenUserdataOptions {
  /** 測試用：換成假的升級（例如第 0 版升第 1 版時失敗）。 */
  migrations?: readonly Migration[];
  /** 系統時鐘（epoch 微秒）：備份檔的名稱用。 */
  now: () => Micros;
  /** 檔被別的連線鎖住時等多久（毫秒）。 */
  busyTimeoutMs?: number;
}

export interface OpenedUserdata {
  db: DatabaseSync;
  /** 升級前做的備份（沒有升級是 undefined）。 */
  backupPath?: string | undefined;
  upgradedFrom?: number | undefined;
}

/**
 * 用唯讀的連線看格式版本。WAL 模式的檔，唯讀的連線也會建出 -wal 與 -shm：原本都沒有的話，看完時 -wal 是空的、
 * -shm 只是共用的索引，就刪掉（格式比程式新而拒絕啟動時，不在別人的檔旁邊留東西）。呼叫的人已經鎖住整個資料夾
 * （lock.ts），沒有別的連線在用這兩個檔。-wal 不是空的就兩個都留著。
 */
export function probeFormat(path: string): number {
  const wal = `${path}-wal`;
  const shm = `${path}-shm`;
  const leftBefore = existsSync(wal) || existsSync(shm);
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    return readFormat(probe);
  } finally {
    probe.close();
    if (!leftBefore) {
      try {
        if (!existsSync(wal) || statSync(wal).size === 0) for (const file of [wal, shm]) rmSync(file, { force: true });
      } catch { /* 刪不掉就留著：下次開檔時 SQLite 照常用 */ }
    }
  }
}

const stamp = (micros: Micros) => new Date(Math.floor(micros / 1000)).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * 開 userdata.sqlite：格式版本比程式新就丟出 FormatTooNewError（用唯讀的連線看，不動那個檔）；比程式舊就先備份到 backups/，
 * 再在一個交易裡升級（失敗時退回、丟出錯誤，原本的檔不變）。WAL 模式在升級成功之後才打開：打開會改檔頭。
 */
export async function openUserdata(path: string, options: OpenUserdataOptions): Promise<OpenedUserdata> {
  const migrations = options.migrations ?? MIGRATIONS;
  const target = migrations.length;
  if (existsSync(path)) {
    const format = probeFormat(path);
    if (format > target) throw new FormatTooNewError(basename(path), format, target);
  }
  const db = new DatabaseSync(path);
  try {
    if (options.busyTimeoutMs !== undefined) db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs)}`);
    const format = readFormat(db);
    if (format > target) throw new FormatTooNewError(basename(path), format, target);
    let backupPath: string | undefined;
    if (format < target) {
      if (hasTables(db)) {
        const dir = join(dirname(path), 'backups');
        mkdirSync(dir, { recursive: true });
        backupPath = join(dir, `${basename(path, '.sqlite')}-format${format}-${stamp(options.now())}.sqlite`);
        await backup(db, backupPath);
      }
      inTransaction(db, () => {
        for (let n = format; n < target; n++) migrations[n]!(db);
        db.prepare("INSERT INTO meta (key, value) VALUES ('format', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(target));
      });
    }
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    return { db, backupPath, upgradedFrom: format < target && backupPath ? format : undefined };
  } catch (error) {
    db.close();
    throw error;
  }
}

// ---- 自選股 ----

export interface WatchlistGroup {
  id: string;
  name: string;
  position: number;
  revision: number;
  items: InstrumentId[];
}

export interface Watchlist {
  format: number;
  /** 群組的增刪、排序每做一次加 1。 */
  groupsRevision: number;
  groups: WatchlistGroup[];
}

export type WatchlistCommand =
  | { op: 'add'; groupId: string; instrument: InstrumentId }
  | { op: 'remove'; groupId: string; instrument: InstrumentId }
  | { op: 'reorder'; groupId: string; revision: number; instruments: InstrumentId[] }
  | { op: 'createGroup'; groupId: string; name: string }
  | { op: 'renameGroup'; groupId: string; revision: number; name: string }
  | { op: 'deleteGroup'; groupId: string }
  | { op: 'reorderGroups'; revision: number; groupIds: string[] };

export interface CommandEnvelope {
  opId: string;
  deviceId: string;
  command: WatchlistCommand;
}

export type RejectCode =
  | 'badOpId' | 'badCommand' | 'unknownGroup' | 'groupExists' | 'badInstrument' | 'badName'
  | 'tooManyGroups' | 'tooManyItems' | 'staleRevision' | 'notSameItems';

export type CommandResult =
  | { ok: true; changedGroups: string[]; deletedGroups: string[]; groupsRevision: number }
  | { ok: false; code: RejectCode };

export interface Applied {
  result: CommandResult;
  /** 這個 op_id 之前做過：回的是原本的結果，什麼都沒改，不用再推給裝置。 */
  repeated: boolean;
}

/** 推給所有連著的裝置的變動：改過的群組整個給、刪掉的給 id、群組的順序整份給。 */
export interface WatchlistChange {
  groupsRevision: number;
  order: string[];
  groups: WatchlistGroup[];
  deleted: string[];
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SYMBOL_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]{0,19}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** 商品代碼的格式：「市場:代號」，市場要認得，代號只有英數與 . _ -。 */
export function isValidInstrument(value: unknown): value is InstrumentId {
  if (typeof value !== 'string' || value.length > 32) return false;
  try {
    return SYMBOL_PATTERN.test(parseInstrumentId(value).symbol);
  } catch {
    return false;
  }
}

function isValidName(value: unknown): value is string {
  // 落單的代理字元（UTF-16 的半個字）進資料庫會變成 U+FFFD：在這裡就拒絕。
  if (typeof value !== 'string' || !value.isWellFormed() || CONTROL.test(value) || value.trim() !== value) return false;
  const length = [...value].length;
  return length >= 1 && length <= LIMITS.nameLength;
}

const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isStringArray = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max && value.every((v) => typeof v === 'string');

/** 指令的形狀對不對（裝置送來的，第 4 段經過 WebSocket）。 */
function checkShape(command: unknown): RejectCode | undefined {
  if (typeof command !== 'object' || command === null) return 'badCommand';
  const c = command as Record<string, unknown>;
  switch (c.op) {
    case 'add':
    case 'remove':
      if (!isValidId(c.groupId)) return 'badCommand';
      return isValidInstrument(c.instrument) ? undefined : 'badInstrument';
    case 'reorder':
      if (!isValidId(c.groupId) || !isRevision(c.revision) || !isStringArray(c.instruments, LIMITS.itemsPerGroup)) return 'badCommand';
      return undefined;
    case 'createGroup':
    case 'renameGroup':
      if (!isValidId(c.groupId) || (c.op === 'renameGroup' && !isRevision(c.revision))) return 'badCommand';
      return isValidName(c.name) ? undefined : 'badName';
    case 'deleteGroup':
      return isValidId(c.groupId) ? undefined : 'badCommand';
    case 'reorderGroups':
      return isRevision(c.revision) && isStringArray(c.groupIds, LIMITS.groups) ? undefined : 'badCommand';
    default:
      return 'badCommand';
  }
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));

/** 被拒絕時用：丟出來讓交易退回，什麼都不改（op_id 另外記）。 */
class Reject extends Error {
  readonly code: RejectCode;
  constructor(code: RejectCode) {
    super(code);
    this.code = code;
  }
}

export interface HaltRecord {
  source: string;
  tradingDay: TradingDay;
  reason: 'rateLimited' | 'empty';
  haltedAt: Micros;
}

/**
 * 向一個來源查詢的帳（docs/tasks/skeleton.md 3a 第 5 點）：送出之前先存，重開伺服器之後照樣算（清掉行情也不會不見，D-005）。
 * 只存當天的；換到新的交易日就重來。
 */
export interface LedgerRecord {
  source: string;
  tradingDay: TradingDay;
  /** 自己記的：今天送出去的查詢估計的流量合計（位元組）。 */
  bytes: number;
  /** 今天送出去的 K 線歷史的次數、全部的次數。 */
  history: number;
  sent: number;
  /** 盤中補過 K 棒的那幾檔與次數。 */
  backfills: Record<string, number>;
  /** 最近送出去的時間（系統時鐘，epoch 微秒）：短時間窗用。 */
  recent: Micros[];
  /** 全市場快照最後一次刷新算在哪一個時段（那個時段開始的時間，行情時鐘）。 */
  snapshotSlot?: Micros | undefined;
}

export interface DeviceRecord {
  id: string;
  label: string;
  /** 裝置鑰匙的 SHA-256（32 位元組）。 */
  keyHash: Uint8Array;
  createdAt: Micros;
  lastSeenAt?: Micros | undefined;
  revokedAt?: Micros | undefined;
}

export interface ClosedDay { venue: string; tradingDay: TradingDay; markedAt: Micros }

export interface PushSubscriptionRecord {
  deviceId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: Micros;
}

export interface UserdataStore {
  getWatchlist(): Watchlist;
  /** 做一個指令（同一個 op_id 只做一次）。 */
  apply(envelope: CommandEnvelope, now: Micros): Applied;
  /** 一個指令改過之後要推給裝置的內容。 */
  changeFor(result: Extract<CommandResult, { ok: true }>): WatchlistChange;
  /** 刪掉超過 7 天的指令紀錄。 */
  pruneOps(now: Micros): number;
  addDevice(device: DeviceRecord): void;
  listDevices(): DeviceRecord[];
  /** 撤銷（推播訂閱同一個交易刪掉）；已經撤銷的不改原本的時間。 */
  revokeDevice(id: string, at: Micros): boolean;
  /** 全部撤銷；回傳這次撤銷的 id。 */
  revokeAllDevices(at: Micros): string[];
  touchDevice(id: string, at: Micros): void;
  getSetting(key: string): string | undefined;
  /** value 是 undefined 就刪掉。 */
  setSetting(key: string, value: string | undefined, now: Micros): void;
  closedDays(): ClosedDay[];
  markClosed(day: ClosedDay): void;
  /** 取消標記；回傳有沒有那一筆。 */
  unmarkClosed(venue: string, tradingDay: string): boolean;
  pushSubscriptions(deviceId?: string): PushSubscriptionRecord[];
  /** 同一個端點再存一次就換成這一台、這一組鑰匙；裝置已經撤銷或不存在就回 false。 */
  savePushSubscription(subscription: PushSubscriptionRecord): boolean;
  deletePushSubscription(endpoint: string): boolean;
  loadHalt(source: string): HaltRecord | undefined;
  saveHalt(halt: HaltRecord): void;
  clearHalt(source: string): void;
  loadLedger(source: string): LedgerRecord | undefined;
  saveLedger(ledger: LedgerRecord, now: Micros): void;
}

export function userdataStore(db: DatabaseSync): UserdataStore {
  const q = {
    groups: db.prepare('SELECT id, name, position, revision FROM watchlist_group ORDER BY position, id'),
    items: db.prepare('SELECT group_id, instrument FROM watchlist_item ORDER BY group_id, position'),
    group: db.prepare('SELECT id, name, position, revision FROM watchlist_group WHERE id = ?'),
    groupItems: db.prepare('SELECT instrument FROM watchlist_item WHERE group_id = ? ORDER BY position'),
    groupCount: db.prepare('SELECT count(*) AS n FROM watchlist_group'),
    itemCount: db.prepare('SELECT count(*) AS n FROM watchlist_item WHERE group_id = ?'),
    hasItem: db.prepare('SELECT 1 FROM watchlist_item WHERE group_id = ? AND instrument = ?'),
    insertItem: db.prepare('INSERT INTO watchlist_item (group_id, instrument, position) VALUES (?, ?, ?)'),
    deleteItem: db.prepare('DELETE FROM watchlist_item WHERE group_id = ? AND instrument = ?'),
    setItemPosition: db.prepare('UPDATE watchlist_item SET position = ? WHERE group_id = ? AND instrument = ?'),
    bump: db.prepare('UPDATE watchlist_group SET revision = revision + 1, updated_at = ? WHERE id = ?'),
    insertGroup: db.prepare('INSERT INTO watchlist_group (id, name, position, revision, updated_at) VALUES (?, ?, ?, 0, ?)'),
    rename: db.prepare('UPDATE watchlist_group SET name = ?, revision = revision + 1, updated_at = ? WHERE id = ?'),
    deleteGroup: db.prepare('DELETE FROM watchlist_group WHERE id = ?'),
    setGroupPosition: db.prepare('UPDATE watchlist_group SET position = ? WHERE id = ?'),
    groupIds: db.prepare('SELECT id FROM watchlist_group ORDER BY position, id'),
    groupsRevision: db.prepare("SELECT value FROM meta WHERE key = 'groups_revision'"),
    bumpGroupsRevision: db.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'groups_revision'"),
    op: db.prepare('SELECT result FROM watchlist_op WHERE op_id = ?'),
    insertOp: db.prepare('INSERT INTO watchlist_op (op_id, device_id, result, done_at) VALUES (?, ?, ?, ?)'),
    pruneOps: db.prepare('DELETE FROM watchlist_op WHERE done_at < ?'),
    insertDevice: db.prepare('INSERT INTO device (id, label, key_hash, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)'),
    devices: db.prepare('SELECT id, label, key_hash, created_at, last_seen_at, revoked_at FROM device ORDER BY created_at, id'),
    revoke: db.prepare('UPDATE device SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    touch: db.prepare('UPDATE device SET last_seen_at = ? WHERE id = ?'),
    activeDevices: db.prepare('SELECT id FROM device WHERE revoked_at IS NULL ORDER BY created_at, id'),
    deviceActive: db.prepare('SELECT 1 FROM device WHERE id = ? AND revoked_at IS NULL'),
    deletePushOfDevice: db.prepare('DELETE FROM push_subscription WHERE device_id = ?'),
    getSetting: db.prepare('SELECT value FROM setting WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'),
    deleteSetting: db.prepare('DELETE FROM setting WHERE key = ?'),
    closedDays: db.prepare('SELECT venue, trading_day, marked_at FROM market_closed ORDER BY venue, trading_day'),
    markClosed: db.prepare('INSERT INTO market_closed (venue, trading_day, marked_at) VALUES (?, ?, ?) ON CONFLICT (venue, trading_day) DO NOTHING'),
    unmarkClosed: db.prepare('DELETE FROM market_closed WHERE venue = ? AND trading_day = ?'),
    pushAll: db.prepare('SELECT device_id, endpoint, p256dh, auth, created_at FROM push_subscription ORDER BY created_at, endpoint'),
    pushOfDevice: db.prepare('SELECT device_id, endpoint, p256dh, auth, created_at FROM push_subscription WHERE device_id = ? ORDER BY created_at, endpoint'),
    savePush: db.prepare(`INSERT INTO push_subscription (endpoint, device_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (endpoint) DO UPDATE SET device_id = excluded.device_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`),
    deletePush: db.prepare('DELETE FROM push_subscription WHERE endpoint = ?'),
    loadHalt: db.prepare('SELECT source, trading_day, reason, halted_at FROM source_halt WHERE source = ?'),
    saveHalt: db.prepare(`INSERT INTO source_halt (source, trading_day, reason, halted_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (source) DO UPDATE SET trading_day = excluded.trading_day, reason = excluded.reason, halted_at = excluded.halted_at`),
    clearHalt: db.prepare('DELETE FROM source_halt WHERE source = ?'),
    loadLedger: db.prepare('SELECT trading_day, value FROM query_ledger WHERE source = ?'),
    saveLedger: db.prepare(`INSERT INTO query_ledger (source, trading_day, value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (source) DO UPDATE SET trading_day = excluded.trading_day, value = excluded.value, updated_at = excluded.updated_at`),
  };

  const groupsRevision = () => Number((q.groupsRevision.get() as { value: string }).value);
  const instrumentsOf = (id: string) => (q.groupItems.all(id) as { instrument: string }[]).map((r) => r.instrument);
  const readGroup = (id: string): WatchlistGroup | undefined => {
    const row = q.group.get(id) as { id: string; name: string; position: number; revision: number } | undefined;
    return row && { id: row.id, name: row.name, position: Number(row.position), revision: Number(row.revision), items: instrumentsOf(id) };
  };
  const renumberGroups = (ids: readonly string[]) => ids.forEach((id, i) => q.setGroupPosition.run(i, id));
  const renumberItems = (groupId: string, instruments: readonly string[]) => instruments.forEach((instrument, i) => q.setItemPosition.run(i, groupId, instrument));
  const currentGroupIds = () => (q.groupIds.all() as { id: string }[]).map((r) => r.id);

  /** 照指令改；被拒絕時丟出 Reject。回傳改過的與刪掉的群組。 */
  const run = (command: WatchlistCommand, now: Micros): { changed: string[]; deleted: string[] } => {
    const requireGroup = (id: string) => {
      const row = q.group.get(id) as { id: string; name: string; revision: number } | undefined;
      if (!row) throw new Reject('unknownGroup');
      return { id: row.id, name: row.name, revision: Number(row.revision) };
    };
    switch (command.op) {
      case 'add': {
        const group = requireGroup(command.groupId);
        if (q.hasItem.get(group.id, command.instrument)) return { changed: [], deleted: [] };
        const count = Number((q.itemCount.get(group.id) as { n: number }).n);
        if (count >= LIMITS.itemsPerGroup) throw new Reject('tooManyItems');
        q.insertItem.run(group.id, command.instrument, count);
        q.bump.run(now, group.id);
        return { changed: [group.id], deleted: [] };
      }
      case 'remove': {
        const group = requireGroup(command.groupId);
        if (!q.hasItem.get(group.id, command.instrument)) return { changed: [], deleted: [] };
        q.deleteItem.run(group.id, command.instrument);
        renumberItems(group.id, instrumentsOf(group.id));
        q.bump.run(now, group.id);
        return { changed: [group.id], deleted: [] };
      }
      case 'reorder': {
        const group = requireGroup(command.groupId);
        if (command.revision !== group.revision) throw new Reject('staleRevision');
        if (!sameSet(command.instruments, instrumentsOf(group.id))) throw new Reject('notSameItems');
        renumberItems(group.id, command.instruments);
        q.bump.run(now, group.id);
        return { changed: [group.id], deleted: [] };
      }
      case 'createGroup': {
        if (q.group.get(command.groupId)) throw new Reject('groupExists');
        const count = Number((q.groupCount.get() as { n: number }).n);
        if (count >= LIMITS.groups) throw new Reject('tooManyGroups');
        q.insertGroup.run(command.groupId, command.name, count, now);
        q.bumpGroupsRevision.run();
        return { changed: [command.groupId], deleted: [] };
      }
      case 'renameGroup': {
        const group = requireGroup(command.groupId);
        if (command.revision !== group.revision) throw new Reject('staleRevision');
        if (group.name === command.name) return { changed: [], deleted: [] };
        q.rename.run(command.name, now, group.id);
        return { changed: [group.id], deleted: [] };
      }
      case 'deleteGroup': {
        requireGroup(command.groupId);
        q.deleteGroup.run(command.groupId);
        renumberGroups(currentGroupIds());
        q.bumpGroupsRevision.run();
        return { changed: [], deleted: [command.groupId] };
      }
      case 'reorderGroups': {
        if (command.revision !== groupsRevision()) throw new Reject('staleRevision');
        if (!sameSet(command.groupIds, currentGroupIds())) throw new Reject('notSameItems');
        renumberGroups(command.groupIds);
        q.bumpGroupsRevision.run();
        return { changed: [], deleted: [] };
      }
    }
  };

  return {
    getWatchlist() {
      const items = new Map<string, InstrumentId[]>();
      for (const row of q.items.all() as { group_id: string; instrument: string }[]) {
        let list = items.get(row.group_id);
        if (!list) { list = []; items.set(row.group_id, list); }
        list.push(row.instrument);
      }
      const groups = (q.groups.all() as { id: string; name: string; position: number; revision: number }[])
        .map((g) => ({ id: g.id, name: g.name, position: Number(g.position), revision: Number(g.revision), items: items.get(g.id) ?? [] }));
      return { format: USERDATA_FORMAT, groupsRevision: groupsRevision(), groups };
    },

    apply(envelope, now) {
      if (!isValidId(envelope?.opId) || !isValidId(envelope.deviceId)) return { result: { ok: false, code: 'badOpId' }, repeated: false };
      const done = q.op.get(envelope.opId) as { result: string } | undefined;
      if (done) return { result: JSON.parse(done.result) as CommandResult, repeated: true };
      const shape = checkShape(envelope.command);
      let result: CommandResult;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (shape) throw new Reject(shape);
        const { changed, deleted } = run(envelope.command, now);
        result = { ok: true, changedGroups: changed, deletedGroups: deleted, groupsRevision: groupsRevision() };
        q.insertOp.run(envelope.opId, envelope.deviceId, JSON.stringify(result), now);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        if (!(error instanceof Reject)) throw error;
        // 被拒絕：清單什麼都沒改；這個 op_id 的結果照樣記下來，重送時回一樣的。
        result = { ok: false, code: error.code };
        q.insertOp.run(envelope.opId, envelope.deviceId, JSON.stringify(result), now);
      }
      return { result, repeated: false };
    },

    changeFor(result) {
      const groups: WatchlistGroup[] = [];
      for (const id of result.changedGroups) {
        const group = readGroup(id);
        if (group) groups.push(group);
      }
      return { groupsRevision: groupsRevision(), order: currentGroupIds(), groups, deleted: [...result.deletedGroups] };
    },

    pruneOps(now) {
      return Number(q.pruneOps.run(now - OP_RETENTION_MICROS).changes);
    },

    addDevice(device) {
      q.insertDevice.run(device.id, device.label, device.keyHash, device.createdAt, device.lastSeenAt ?? null, device.revokedAt ?? null);
    },
    listDevices() {
      return (q.devices.all() as Record<string, unknown>[]).map((r) => {
        const device: DeviceRecord = { id: String(r.id), label: String(r.label), keyHash: new Uint8Array(r.key_hash as Uint8Array), createdAt: Number(r.created_at) };
        if (r.last_seen_at !== null) device.lastSeenAt = Number(r.last_seen_at);
        if (r.revoked_at !== null) device.revokedAt = Number(r.revoked_at);
        return device;
      });
    },
    revokeDevice(id, at) {
      return inTransaction(db, () => {
        q.deletePushOfDevice.run(id);
        return Number(q.revoke.run(at, id).changes) > 0;
      });
    },
    revokeAllDevices(at) {
      return inTransaction(db, () => {
        const ids = (q.activeDevices.all() as { id: string }[]).map((r) => r.id);
        for (const id of ids) { q.deletePushOfDevice.run(id); q.revoke.run(at, id); }
        return ids;
      });
    },
    touchDevice(id, at) { q.touch.run(at, id); },
    getSetting(key) {
      const row = q.getSetting.get(key) as { value: string } | undefined;
      return row?.value;
    },
    setSetting(key, value, now) {
      if (value === undefined) q.deleteSetting.run(key);
      else q.setSetting.run(key, value, now);
    },
    closedDays() {
      return (q.closedDays.all() as { venue: string; trading_day: string; marked_at: number }[])
        .map((r) => ({ venue: r.venue, tradingDay: r.trading_day, markedAt: Number(r.marked_at) }));
    },
    markClosed(day) { q.markClosed.run(day.venue, day.tradingDay, day.markedAt); },
    unmarkClosed(venue, tradingDay) { return Number(q.unmarkClosed.run(venue, tradingDay).changes) > 0; },
    pushSubscriptions(deviceId) {
      const rows = (deviceId === undefined ? q.pushAll.all() : q.pushOfDevice.all(deviceId)) as Record<string, unknown>[];
      return rows.map((r) => ({ deviceId: String(r.device_id), endpoint: String(r.endpoint), p256dh: String(r.p256dh), auth: String(r.auth), createdAt: Number(r.created_at) }));
    },
    savePushSubscription(sub) {
      return inTransaction(db, () => {
        if (!q.deviceActive.get(sub.deviceId)) return false;
        q.savePush.run(sub.endpoint, sub.deviceId, sub.p256dh, sub.auth, sub.createdAt);
        return true;
      });
    },
    deletePushSubscription: (endpoint) => Number(q.deletePush.run(endpoint).changes) > 0,

    loadHalt(source) {
      const row = q.loadHalt.get(source) as { source: string; trading_day: string; reason: string; halted_at: number } | undefined;
      return row && { source: row.source, tradingDay: row.trading_day, reason: row.reason === 'empty' ? 'empty' : 'rateLimited', haltedAt: Number(row.halted_at) };
    },
    saveHalt(halt) { q.saveHalt.run(halt.source, halt.tradingDay, halt.reason, halt.haltedAt); },
    clearHalt(source) { q.clearHalt.run(source); },

    loadLedger(source) {
      const row = q.loadLedger.get(source) as { trading_day: string; value: string } | undefined;
      if (!row) return undefined;
      let value: Partial<LedgerRecord>;
      try { value = JSON.parse(row.value) as Partial<LedgerRecord>; } catch { return undefined; }
      const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0);
      const backfills: Record<string, number> = {};
      for (const [k, v] of Object.entries(value.backfills ?? {})) backfills[k] = count(v);
      const ledger: LedgerRecord = {
        source, tradingDay: row.trading_day, bytes: count(value.bytes), history: count(value.history), sent: count(value.sent), backfills,
        recent: Array.isArray(value.recent) ? value.recent.filter((t): t is number => typeof t === 'number') : [],
      };
      if (typeof value.snapshotSlot === 'number') ledger.snapshotSlot = value.snapshotSlot;
      return ledger;
    },
    saveLedger(ledger, now) {
      const { source, tradingDay, ...value } = ledger;
      q.saveLedger.run(source, tradingDay, JSON.stringify(value), now);
    },
  };
}
