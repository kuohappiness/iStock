// market.sqlite：K 棒、水位與缺口（D-005；草案 6.5；docs/tasks/skeleton.md 3a 第 6 點）。可以重抓：刪掉之後從來源補回來。
// 只在背景執行緒裡開（node:sqlite 的讀寫是同步的，在主執行緒跑會卡住即時推播）；寫入在 writer-worker.ts，K 線歷史的讀取在 reader-worker.ts。
// - bar：正式的 K 棒（1 分 K 與日 K），只存收完的；價格、數量、時間都是整數（草案第 1 節）。
// - bar_live：即時合成的那一份，不被歷史 K 蓋掉（第 8 段拿它和來源的歷史 K 對照）。
// - watermark：每條資料流「已寫入到哪一根」，和 K 棒在同一個交易裡寫；重開時從水位補到現在。
// - gap：接不起來、或寫入的佇列滿了丟掉的那幾分鐘；補好之後記 resolved_at。
// - instrument_cache：當天的商品資料與參考價（向來源查到的那一份）。重開時先用這一份，不再查一次；查詢停掉的那天重開也有參考價。
//   只留最新的一天。
// - snapshot_cache：最後一次全市場快照刷新回來的那一份（每次刷新後存）。伺服器在同一個時段裡重開時不再查，先用這一份。
//   只留最新的一天。
import type { DatabaseSync } from 'node:sqlite';
import type { Bar, Instrument, InstrumentDay, InstrumentId, Micros, Snapshot, TradingDay } from '@istock/model';
import { FormatTooNewError, inTransaction, readFormat } from './format.ts';

export const MARKET_FORMAT = 1;

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE bar (
  instrument TEXT NOT NULL,
  interval TEXT NOT NULL,
  start INTEGER NOT NULL,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  open INTEGER NOT NULL,
  high INTEGER NOT NULL,
  low INTEGER NOT NULL,
  close INTEGER NOT NULL,
  volume INTEGER NOT NULL,
  turnover INTEGER,
  adjusted INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  incomplete INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (instrument, interval, start)
) WITHOUT ROWID;
CREATE TABLE bar_live (
  instrument TEXT NOT NULL,
  interval TEXT NOT NULL,
  start INTEGER NOT NULL,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  open INTEGER NOT NULL,
  high INTEGER NOT NULL,
  low INTEGER NOT NULL,
  close INTEGER NOT NULL,
  volume INTEGER NOT NULL,
  turnover INTEGER,
  incomplete INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (instrument, interval, start)
) WITHOUT ROWID;
CREATE TABLE watermark (
  instrument TEXT NOT NULL,
  interval TEXT NOT NULL,
  last_start INTEGER NOT NULL,
  PRIMARY KEY (instrument, interval)
) WITHOUT ROWID;
CREATE TABLE gap (
  id INTEGER PRIMARY KEY,
  instrument TEXT NOT NULL,
  interval TEXT NOT NULL,
  trading_day TEXT NOT NULL,
  from_start INTEGER NOT NULL,
  to_start INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX gap_open ON gap (trading_day, instrument) WHERE resolved_at IS NULL;
CREATE TABLE instrument_cache (
  trading_day TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  saved_at INTEGER NOT NULL
);
CREATE TABLE snapshot_cache (
  trading_day TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  saved_at INTEGER NOT NULL
);
`;

export interface GapRecord {
  instrument: InstrumentId;
  interval: string;
  tradingDay: TradingDay;
  from: Micros;
  to: Micros;
  /** handoff：交接（盤中才開始、重連、重開）；queue：寫入的佇列滿了丟掉的。 */
  reason: 'handoff' | 'queue';
}

export interface BarRow {
  table: 'bar' | 'bar_live';
  bar: Bar;
}

/** 新的檔建表格；已經有的檔查格式版本（比程式新就丟出 FormatTooNewError）。 */
export function initMarket(db: DatabaseSync): void {
  const format = readFormat(db);
  if (format > MARKET_FORMAT) throw new FormatTooNewError('market.sqlite', format, MARKET_FORMAT);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  if (format === 0) {
    inTransaction(db, () => {
      db.exec(SCHEMA);
      db.prepare("INSERT INTO meta (key, value) VALUES ('format', ?)").run(String(MARKET_FORMAT));
    });
  }
}

export interface MarketWriter {
  /** 一批 K 棒與水位在同一個交易裡寫；resolves（補好的缺口）在同一個交易裡、K 棒之後寫。 */
  writeBars(rows: readonly BarRow[], resolves?: readonly GapRecord[], now?: Micros): void;
  recordGaps(gaps: readonly GapRecord[], now: Micros): void;
}

export function marketWriter(db: DatabaseSync): MarketWriter {
  const upsert = (table: 'bar' | 'bar_live') => db.prepare(table === 'bar'
    ? `INSERT INTO bar (instrument, interval, start, trading_day, ts, open, high, low, close, volume, turnover, adjusted, source, incomplete)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (instrument, interval, start) DO UPDATE SET trading_day = excluded.trading_day, ts = excluded.ts, open = excluded.open,
         high = excluded.high, low = excluded.low, close = excluded.close, volume = excluded.volume, turnover = excluded.turnover,
         adjusted = excluded.adjusted, source = excluded.source, incomplete = excluded.incomplete`
    : `INSERT INTO bar_live (instrument, interval, start, trading_day, ts, open, high, low, close, volume, turnover, incomplete)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (instrument, interval, start) DO UPDATE SET trading_day = excluded.trading_day, ts = excluded.ts, open = excluded.open,
         high = excluded.high, low = excluded.low, close = excluded.close, volume = excluded.volume, turnover = excluded.turnover,
         incomplete = excluded.incomplete`);
  const bar = upsert('bar');
  const live = upsert('bar_live');
  const watermark = db.prepare(`INSERT INTO watermark (instrument, interval, last_start) VALUES (?, ?, ?)
    ON CONFLICT (instrument, interval) DO UPDATE SET last_start = max(last_start, excluded.last_start)`);
  const gap = db.prepare('INSERT INTO gap (instrument, interval, trading_day, from_start, to_start, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const resolve = db.prepare(`UPDATE gap SET resolved_at = ? WHERE resolved_at IS NULL AND instrument = ? AND interval = ? AND trading_day = ?
    AND from_start >= ? AND to_start <= ?`);
  return {
    writeBars(rows, resolves = [], now = 0) {
      inTransaction(db, () => {
        for (const { table, bar: b } of rows) {
          if (!b.final) continue;
          if (table === 'bar') {
            bar.run(b.instrument, b.interval, b.start, b.tradingDay, b.ts, b.open, b.high, b.low, b.close, b.volume, b.turnover ?? null, b.adjusted ? 1 : 0, b.source, b.incomplete ? 1 : 0);
            watermark.run(b.instrument, b.interval, b.start);
          } else {
            live.run(b.instrument, b.interval, b.start, b.tradingDay, b.ts, b.open, b.high, b.low, b.close, b.volume, b.turnover ?? null, b.incomplete ? 1 : 0);
          }
        }
        for (const g of resolves) resolve.run(now, g.instrument, g.interval, g.tradingDay, g.from, g.to);
      });
    },
    recordGaps(gaps, now) {
      inTransaction(db, () => { for (const g of gaps) gap.run(g.instrument, g.interval, g.tradingDay, g.from, g.to, g.reason, now); });
    },
  };
}

export interface BarQuery {
  instrument: InstrumentId;
  interval: '1m' | '1d';
  /** 含頭，epoch 微秒。 */
  from: Micros;
  /** 不含尾。 */
  to: Micros;
  /** 讀 bar_live（即時合成的那一份）而不是正式的。 */
  live?: boolean;
}

/** 資料庫的一列換回 K 棒（bar_live 沒有 source 欄：那是伺服器自己合成的，source 是 core）。 */
export function rowToBar(row: Record<string, unknown>): Bar {
  const bar: Bar = {
    type: 'bar', v: 0, instrument: String(row.instrument), source: typeof row.source === 'string' ? row.source : 'core', ts: Number(row.ts), interval: String(row.interval), start: Number(row.start),
    tradingDay: String(row.trading_day), open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close),
    volume: Number(row.volume), final: true,
  };
  if (row.turnover !== null && row.turnover !== undefined) bar.turnover = Number(row.turnover);
  if (Number(row.incomplete)) bar.incomplete = true;
  if (Number(row.adjusted)) bar.adjusted = true;
  return bar;
}

export interface Watermark { instrument: InstrumentId; interval: string; lastStart: Micros }

/** 每條資料流已經寫到哪一根（重開時從這裡補到現在）。 */
export function readWatermarks(db: DatabaseSync): Watermark[] {
  return (db.prepare('SELECT instrument, interval, last_start FROM watermark').all() as { instrument: string; interval: string; last_start: number }[])
    .map((r) => ({ instrument: r.instrument, interval: r.interval, lastStart: Number(r.last_start) }));
}

/** 還沒補好的缺口。 */
export function openGaps(db: DatabaseSync): GapRecord[] {
  return (db.prepare('SELECT instrument, interval, trading_day, from_start, to_start, reason FROM gap WHERE resolved_at IS NULL ORDER BY id').all() as Record<string, unknown>[])
    .map((r) => ({ instrument: String(r.instrument), interval: String(r.interval), tradingDay: String(r.trading_day), from: Number(r.from_start), to: Number(r.to_start), reason: r.reason === 'queue' ? 'queue' : 'handoff' }));
}

export interface InstrumentCache {
  instruments: Instrument[];
  days: InstrumentDay[];
}

/** 存當天的商品資料（只留最新的一天）。 */
export function saveInstrumentCache(db: DatabaseSync, tradingDay: TradingDay, value: InstrumentCache, now: Micros): void {
  inTransaction(db, () => {
    db.prepare('DELETE FROM instrument_cache WHERE trading_day <> ?').run(tradingDay);
    db.prepare(`INSERT INTO instrument_cache (trading_day, value, saved_at) VALUES (?, ?, ?)
      ON CONFLICT (trading_day) DO UPDATE SET value = excluded.value, saved_at = excluded.saved_at`).run(tradingDay, JSON.stringify(value), now);
  });
}

/** 存最後一次刷新回來的全市場快照（只留最新的一天）。 */
export function saveSnapshotCache(db: DatabaseSync, tradingDay: TradingDay, value: readonly Snapshot[], now: Micros): void {
  inTransaction(db, () => {
    db.prepare('DELETE FROM snapshot_cache WHERE trading_day <> ?').run(tradingDay);
    db.prepare(`INSERT INTO snapshot_cache (trading_day, value, saved_at) VALUES (?, ?, ?)
      ON CONFLICT (trading_day) DO UPDATE SET value = excluded.value, saved_at = excluded.saved_at`).run(tradingDay, JSON.stringify(value), now);
  });
}

/** 讀這一天存過的全市場快照；沒有或讀不懂時是空的。 */
export function loadSnapshotCache(db: DatabaseSync, tradingDay: TradingDay): Snapshot[] {
  const row = db.prepare('SELECT value FROM snapshot_cache WHERE trading_day = ?').get(tradingDay) as { value: string } | undefined;
  if (!row) return [];
  try {
    const value = JSON.parse(row.value) as unknown;
    return Array.isArray(value) ? (value as Snapshot[]).filter((s) => s?.type === 'snapshot' && s.tradingDay === tradingDay) : [];
  } catch {
    return [];
  }
}

/** 讀這一天存過的商品資料；沒有或讀不懂時是 undefined。 */
export function loadInstrumentCache(db: DatabaseSync, tradingDay: TradingDay): InstrumentCache | undefined {
  const row = db.prepare('SELECT value FROM instrument_cache WHERE trading_day = ?').get(tradingDay) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    const value = JSON.parse(row.value) as Partial<InstrumentCache>;
    if (!Array.isArray(value.instruments) || !Array.isArray(value.days)) return undefined;
    return { instruments: value.instruments, days: value.days };
  } catch {
    return undefined;
  }
}
