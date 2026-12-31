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
// - corporate_action：除權息與其他價格調整（草案 2.10；格式 2 加的）。同一檔同一天只留一筆；還原權息的 K 線圖要用
//   （docs/tasks/skeleton.md 5b）。可以重抓：伺服器換日時從參考價看出來，以前的由歷史資料的來源補（第一版）。
// - dividend_notice、dividend_notice_day：除權息公告的原文，刪掉就補不回來（notices-db.ts）。
import type { DatabaseSync } from 'node:sqlite';
import type { Bar, CorporateAction, Instrument, InstrumentDay, InstrumentId, Micros, Snapshot, TradingDay } from '@istock/model';
import { localToMicros, MICROS_PER_MINUTE, parseInstrumentId } from '@istock/model';
import { dailyFromMinutes } from '../core/daily.ts';
import { FormatTooNewError, inTransaction, readFormat } from './format.ts';
import { initNotices } from './notices-db.ts';
import { initShares } from './shares-db.ts';

export const MARKET_FORMAT = 2;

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

/** 格式 2：除權息與其他價格調整。 */
const SCHEMA_2 = `
CREATE TABLE corporate_action (
  instrument TEXT NOT NULL,
  trading_day TEXT NOT NULL,
  prev_close INTEGER NOT NULL,
  reference_price INTEGER NOT NULL,
  kind TEXT,
  source TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (instrument, trading_day)
) WITHOUT ROWID;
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
      db.exec(SCHEMA_2);
      db.prepare("INSERT INTO meta (key, value) VALUES ('format', ?)").run(String(MARKET_FORMAT));
    });
  } else if (format === 1) {
    // 格式 1 → 2：只加一張表，原本的資料不動（market.sqlite 可以重抓，不另外備份：D-005）。
    inTransaction(db, () => {
      db.exec(SCHEMA_2);
      db.prepare("UPDATE meta SET value = ? WHERE key = 'format'").run(String(MARKET_FORMAT));
    });
  }
  initNotices(db);
  initShares(db);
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

export interface Watermark {
  instrument: InstrumentId;
  interval: string;
  lastStart: Micros;
  /** 那一根只收到一部分（收到一半斷線）：重開時從那一根開始補，不是下一根。 */
  incomplete?: true;
}

/** 每條資料流已經寫到哪一根（重開時從這裡補到現在）。 */
export function readWatermarks(db: DatabaseSync): Watermark[] {
  return (db.prepare(`SELECT w.instrument, w.interval, w.last_start, b.incomplete FROM watermark w
    LEFT JOIN bar b ON b.instrument = w.instrument AND b.interval = w.interval AND b.start = w.last_start`).all() as { instrument: string; interval: string; last_start: number; incomplete: number | null }[])
    .map((r) => ({ instrument: r.instrument, interval: r.interval, lastStart: Number(r.last_start), ...(r.incomplete ? { incomplete: true as const } : {}) }));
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

/**
 * 快取的鍵：主要市場是交易日，別的市場是「市場規則的 id｜交易日」（同一張表；格式不變，舊版的程式只看自己的那一份）。
 * 每個市場各留最新的一天，存一個市場的不動別的市場的。
 */
const cacheKey = (tradingDay: TradingDay, market?: string) => (market === undefined ? tradingDay : `${market}|${tradingDay}`);
function clearOldCache(db: DatabaseSync, table: 'instrument_cache' | 'snapshot_cache', tradingDay: TradingDay, market?: string): void {
  // 「|」以前的是市場；主要市場的沒有「|」，是空的。
  db.prepare(`DELETE FROM ${table} WHERE substr(trading_day, 1, instr(trading_day, '|')) = ? AND trading_day <> ?`)
    .run(market === undefined ? '' : `${market}|`, cacheKey(tradingDay, market));
}

/** 存當天的商品資料（只留最新的一天）。 */
export function saveInstrumentCache(db: DatabaseSync, tradingDay: TradingDay, value: InstrumentCache, now: Micros, market?: string): void {
  inTransaction(db, () => {
    clearOldCache(db, 'instrument_cache', tradingDay, market);
    db.prepare(`INSERT INTO instrument_cache (trading_day, value, saved_at) VALUES (?, ?, ?)
      ON CONFLICT (trading_day) DO UPDATE SET value = excluded.value, saved_at = excluded.saved_at`).run(cacheKey(tradingDay, market), JSON.stringify(value), now);
  });
}

/** 存最後一次刷新回來的全市場快照（只留最新的一天）。 */
export function saveSnapshotCache(db: DatabaseSync, tradingDay: TradingDay, value: readonly Snapshot[], now: Micros, market?: string): void {
  inTransaction(db, () => {
    clearOldCache(db, 'snapshot_cache', tradingDay, market);
    db.prepare(`INSERT INTO snapshot_cache (trading_day, value, saved_at) VALUES (?, ?, ?)
      ON CONFLICT (trading_day) DO UPDATE SET value = excluded.value, saved_at = excluded.saved_at`).run(cacheKey(tradingDay, market), JSON.stringify(value), now);
  });
}

/** 讀這一天存過的全市場快照；沒有或讀不懂時是空的。 */
export function loadSnapshotCache(db: DatabaseSync, tradingDay: TradingDay, market?: string): Snapshot[] {
  const row = db.prepare('SELECT value FROM snapshot_cache WHERE trading_day = ?').get(cacheKey(tradingDay, market)) as { value: string } | undefined;
  if (!row) return [];
  try {
    const value = JSON.parse(row.value) as unknown;
    return Array.isArray(value) ? (value as Snapshot[]).filter((s) => s?.type === 'snapshot' && s.tradingDay === tradingDay) : [];
  } catch {
    return [];
  }
}

/** 讀這一天存過的商品資料；沒有或讀不懂時是 undefined。 */
export function loadInstrumentCache(db: DatabaseSync, tradingDay: TradingDay, market?: string): InstrumentCache | undefined {
  const row = db.prepare('SELECT value FROM instrument_cache WHERE trading_day = ?').get(cacheKey(tradingDay, market)) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    const value = JSON.parse(row.value) as Partial<InstrumentCache>;
    if (!Array.isArray(value.instruments) || !Array.isArray(value.days)) return undefined;
    return { instruments: value.instruments, days: value.days };
  } catch {
    return undefined;
  }
}

// ---- 除權息與其他價格調整（格式 2）----

const KINDS = new Set(['dividend', 'capitalReduction', 'parValue', 'split']);

/**
 * 存事件：同一檔同一天只留一筆，後到的蓋掉先到的，只有一個例外：伺服器從參考價看出來的（source 是 core）不蓋掉
 * 歷史資料的來源給的那一筆（草案 2.10：來源給的那一筆蓋掉從參考價看出來的，反過來不行）。
 */
/**
 * 同一檔同一天有好幾個來源的事件時留哪一筆（核心格式草案 2.10；docs/tasks/twse-tpex-adapter.md 3.3，使用者 2026-12-06 選交易所的參考價為準）：
 * 交易所的表 ＞ 其他歷史來源的表（有 kind）＞ 其他歷史來源反推的（沒有 kind）＞ 伺服器自己從參考價看出來的（core）。一樣高的後來的蓋掉先來的，
 * 只有 K 棒資料模組（kbars）例外：它只補洞，不蓋一樣高的（見 FILL_ONLY）。
 */
const actionRank = (t: string) => `(CASE WHEN ${t}.source IN ('exchange', 'kbars') THEN 4 WHEN ${t}.source = 'core' THEN 1 WHEN ${t}.kind IS NOT NULL THEN 3 ELSE 2 END)`;
/**
 * 日 K：交易所 ＞ Tiingo（美股的，docs/tasks/us-stocks.md 第 4 段：每晚用永豐的 1 分 K 合的不蓋掉它）＞ 其他歷史來源 ＞ 伺服器自己存的。
 * K 棒資料模組（kbars，P7）是篩過的官方資料，和交易所一樣。
 */
const barRank = (t: string) => `(CASE WHEN ${t}.source IN ('exchange', 'kbars') THEN 4 WHEN ${t}.source = 'tiingo' THEN 3 WHEN ${t}.source = 'core' THEN 1 ELSE 2 END)`;
const BAR_RANK: Record<string, number> = { exchange: 4, kbars: 4, tiingo: 3, core: 1 };
const rankOfBarSource = (source: string) => BAR_RANK[source] ?? 2;
/**
 * 只補洞的來源：K 棒資料模組的資料包可能比資料庫裡的舊（匯入一個舊的完整檔），所以一樣高的不蓋，
 * 只蓋比較不優先的；更正一律由交易所的同步來（交易所蓋得掉 kbars）。
 */
const FILL_ONLY = 'kbars';
/** excluded（要寫的）蓋得掉 t（已經有的）：比較優先，或一樣高而且不是只補洞的來源。 */
const overrides = (rank: (t: string) => string, t: string) =>
  `(${rank('excluded')} > ${rank(t)} OR (${rank('excluded')} = ${rank(t)} AND excluded.source <> '${FILL_ONLY}'))`;

export function saveCorporateActions(db: DatabaseSync, actions: readonly CorporateAction[]): number {
  const upsert = db.prepare(`INSERT INTO corporate_action (instrument, trading_day, prev_close, reference_price, kind, source, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (instrument, trading_day) DO UPDATE SET prev_close = excluded.prev_close, reference_price = excluded.reference_price,
      kind = excluded.kind, source = excluded.source, ts = excluded.ts
    WHERE ${overrides(actionRank, 'corporate_action')}`);
  let changed = 0;
  inTransaction(db, () => {
    for (const a of actions) changed += Number(upsert.run(a.instrument, a.tradingDay, a.prevClose, a.referencePrice, a.kind ?? null, a.source, a.ts).changes);
  });
  // 真的寫進去（新增或蓋掉）的筆數；比較不優先、被擋下的不算。
  return changed;
}

/** 一檔的所有事件（照日期排好）。 */
export function loadCorporateActions(db: DatabaseSync, instrument: InstrumentId): CorporateAction[] {
  return (db.prepare('SELECT instrument, trading_day, prev_close, reference_price, kind, source, ts FROM corporate_action WHERE instrument = ? ORDER BY trading_day').all(instrument) as Record<string, unknown>[])
    .map((r) => {
      const action: CorporateAction = {
        type: 'corporateAction', v: 0, instrument: String(r.instrument), source: String(r.source), ts: Number(r.ts),
        tradingDay: String(r.trading_day), prevClose: Number(r.prev_close), referencePrice: Number(r.reference_price),
      };
      if (typeof r.kind === 'string' && KINDS.has(r.kind)) action.kind = r.kind as NonNullable<CorporateAction['kind']>;
      return action;
    });
}

export interface LastClose { instrument: InstrumentId; tradingDay: TradingDay; close: number }

/**
 * 前一個交易日每一檔有成交（量大於 0）的日 K 的收盤：換日時看參考價有沒有變（記憶體裡沒有前一天有成交的快照時用）。
 * 量是 0 的日 K 不算（例如匯入的資料包裡沒成交的那天）：那天的收盤不是交易所比參考價用的（docs/tasks/results/skeleton.md 第 21 項）。
 * 有日 K 的商品（水位）逐一照主鍵找 start 那一根，不掃整張表。
 */
export function dailyClosesOn(db: DatabaseSync, day: TradingDay, start: Micros): LastClose[] {
  // CROSS JOIN 固定先走水位再照主鍵找（SQLite 不換 CROSS JOIN 的順序），不讓查詢計畫改成從 bar 掃。
  return (db.prepare(`SELECT b.instrument, b.trading_day, b.close FROM watermark w
    CROSS JOIN bar b ON b.instrument = w.instrument AND b.interval = '1d' AND b.start = ?
    WHERE w.interval = '1d' AND b.trading_day = ? AND b.volume > 0`).all(start, day) as { instrument: string; trading_day: string; close: number }[])
    .map((r) => ({ instrument: r.instrument, tradingDay: r.trading_day, close: Number(r.close) }));
}

// ---- 歷史資料的來源（FinLab：docs/tasks/finlab-adapter.md 3.5）----

/**
 * 寫一批日 K（同一根就蓋掉，水位跟著往前）；replaced 是蓋掉別的來源、開高低收量又不一樣的根數。
 * 已經有比較優先的來源（barRank）的那一根不蓋（只補洞的 kbars 連一樣高的也不蓋），不算 written；kept 是這種、而且內容不一樣的根數。
 */
export function importDailyBars(db: DatabaseSync, bars: readonly Bar[]): { written: number; replaced: number; kept: number } {
  return importHistoryBars(db, bars, '1d');
}

/**
 * 同 importDailyBars，給定週期（歷史的 1 分 K：docs/tasks/minute-kbars.md 3.4）。其他週期的、沒收完的略過。
 * replaceCore（只用在 1 分 K）：bars 是來源整天的結果，那幾天伺服器自己合成的（core）先全部刪掉，來源沒有的那幾分鐘才不會留著；
 * 但合成的有成交、來源卻沒有的那一天不刪（來源還不完整）。
 */
export function importHistoryBars(db: DatabaseSync, bars: readonly Bar[], interval: '1d' | '1m', options: { replaceCore?: boolean } = {}): { written: number; replaced: number; kept: number } {
  const dropCore = db.prepare(`DELETE FROM bar WHERE instrument = ? AND interval = ? AND trading_day = ? AND source = 'core'`);
  const coreTraded = db.prepare(`SELECT start FROM bar WHERE instrument = ? AND interval = ? AND trading_day = ? AND source = 'core' AND volume > 0`);
  const existing = db.prepare('SELECT source, open, high, low, close, volume FROM bar WHERE instrument = ? AND interval = ? AND start = ?');
  const upsert = db.prepare(`INSERT INTO bar (instrument, interval, start, trading_day, ts, open, high, low, close, volume, turnover, adjusted, source, incomplete)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0)
    ON CONFLICT (instrument, interval, start) DO UPDATE SET trading_day = excluded.trading_day, ts = excluded.ts, open = excluded.open,
      high = excluded.high, low = excluded.low, close = excluded.close, volume = excluded.volume, turnover = excluded.turnover,
      adjusted = 0, source = excluded.source, incomplete = 0
    WHERE ${overrides(barRank, 'bar')}`);
  const watermark = db.prepare(`INSERT INTO watermark (instrument, interval, last_start) VALUES (?, ?, ?)
    ON CONFLICT (instrument, interval) DO UPDATE SET last_start = max(last_start, excluded.last_start)`);
  let written = 0;
  let replaced = 0;
  let kept = 0;
  inTransaction(db, () => {
    if (options.replaceCore && interval === '1m') {
      const byDay = new Map<string, Set<number>>();
      for (const b of bars) {
        if (b.interval !== interval || !b.final || b.source === 'core') continue;
        const key = `${b.instrument}\u0000${b.tradingDay}`;
        let set = byDay.get(key);
        if (!set) byDay.set(key, (set = new Set()));
        set.add(b.start);
      }
      for (const [key, starts] of byDay) {
        const [instrument, day] = key.split('\u0000');
        // 合成的有成交、來源卻沒有那一分鐘：來源的結果還不完整（和核心補缺口同一個判斷），合成的留著、那一天之後再查。
        const traded = coreTraded.all(instrument!, interval, day!) as { start: number }[];
        if (traded.some((r) => !starts.has(Number(r.start)))) continue;
        dropCore.run(instrument!, interval, day!);
      }
    }
    for (const b of bars) {
      if (b.interval !== interval || !b.final) continue;
      const old = existing.get(b.instrument, b.interval, b.start) as Record<string, unknown> | undefined;
      const differs = !!old && old.source !== b.source && (Number(old.open) !== b.open || Number(old.high) !== b.high || Number(old.low) !== b.low
        || Number(old.close) !== b.close || Number(old.volume) !== b.volume);
      const oldRank = old ? rankOfBarSource(String(old.source)) : 0;
      if (old && (oldRank > rankOfBarSource(b.source) || (oldRank === rankOfBarSource(b.source) && b.source === FILL_ONLY))) {
        if (differs) kept++;
        continue;
      }
      if (differs) replaced++;
      upsert.run(b.instrument, b.interval, b.start, b.tradingDay, b.ts, b.open, b.high, b.low, b.close, b.volume, b.turnover ?? null, b.source);
      watermark.run(b.instrument, b.interval, b.start);
      written++;
    }
  });
  return { written, replaced, kept };
}

/** 寫歷史資料的來源給的事件；mismatched 是蓋掉伺服器從參考價看出來的（source 是 core）、參考價又不一樣的筆數。 */
export function importCorporateActions(db: DatabaseSync, actions: readonly CorporateAction[]): { saved: number; mismatched: number } {
  const existing = db.prepare('SELECT source, reference_price FROM corporate_action WHERE instrument = ? AND trading_day = ?');
  let mismatched = 0;
  const checked: CorporateAction[] = [];
  for (const a of actions) {
    if (a.source === 'core') continue;
    const old = existing.get(a.instrument, a.tradingDay) as Record<string, unknown> | undefined;
    if (old && old.source === 'core' && Number(old.reference_price) !== a.referencePrice) mismatched++;
    checked.push(a);
  }
  return { saved: saveCorporateActions(db, checked), mismatched };
}

/** 一段時間裡的 1 分 K 屬於哪個交易日：[from, to)。 */
export interface DaySpan { tradingDay: TradingDay; from: Micros; to: Micros }

/** reassignDays 改了什麼：written 是重合、寫進去的日 K；days 是哪幾檔的哪幾天變了。 */
export interface ReassignResult { written: Bar[]; days: { instrument: InstrumentId; tradingDay: TradingDay }[] }

/**
 * 休市日改了（標記、取消、更新帶來新的表）：這幾檔存著的 1 分 K（正式的與即時合成的）、還沒補好的缺口與伺服器自己合的日 K，照 spans
 * （一段時間裡每個交易日的每一段，照時間排）重新對一次。只有真的記錯天的才改；一檔一個交易，中途被結束就整件沒做，下次照樣看得出來。
 * - 跨兩個交易日的缺口切開；整段都在休市的那個白天的不動。
 * - 1 分 K 或缺口變了的那幾天，伺服器自己合的日 K（收盤後才會有）刪掉重合：每一段都有 1 分 K、沒有缺口的才寫回去，不留少一段的。
 */
export function reassignDays(db: DatabaseSync, instruments: readonly InstrumentId[], spans: readonly DaySpan[]): ReassignResult {
  const tables = ['bar', 'bar_live'].map((table) => ({
    wrong: db.prepare(`SELECT DISTINCT trading_day AS day FROM ${table} WHERE instrument = ? AND interval = '1m' AND start >= ? AND start < ? AND trading_day <> ?`),
    fix: db.prepare(`UPDATE ${table} SET trading_day = ? WHERE instrument = ? AND interval = '1m' AND start >= ? AND start < ? AND trading_day <> ?`),
  }));
  const gaps = db.prepare(`SELECT id, trading_day, from_start, to_start, reason, created_at FROM gap WHERE resolved_at IS NULL AND interval = '1m' AND instrument = ?`);
  const dropGap = db.prepare('DELETE FROM gap WHERE id = ?');
  const addGap = db.prepare(`INSERT INTO gap (instrument, interval, trading_day, from_start, to_start, reason, created_at) VALUES (?, '1m', ?, ?, ?, ?, ?)`);
  const dropDaily = db.prepare(`DELETE FROM bar WHERE instrument = ? AND interval = '1d' AND start = ? AND source = 'core'`);
  const addDaily = db.prepare(`INSERT INTO bar (instrument, interval, start, trading_day, ts, open, high, low, close, volume, turnover, adjusted, source, incomplete)
    VALUES (?, '1d', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'core', 0)`);
  const minutes = db.prepare(`SELECT * FROM bar WHERE instrument = ? AND interval = '1m' AND start >= ? AND start < ? ORDER BY start`);
  const result: ReassignResult = { written: [], days: [] };
  for (const instrument of instruments) {
    const changed = new Set<TradingDay>();
    const written: Bar[] = [];
    inTransaction(db, () => {
      for (const { tradingDay, from, to } of spans) {
        for (const { wrong, fix } of tables) {
          const days = wrong.all(instrument, from, to, tradingDay) as { day: string }[];
          if (!days.length) continue;
          for (const { day } of days) changed.add(day);
          changed.add(tradingDay);
          fix.run(tradingDay, instrument, from, to, tradingDay);
        }
      }
      for (const g of gaps.all(instrument) as { id: number; trading_day: string; from_start: number; to_start: number; reason: string; created_at: number }[]) {
        const pieces = gapPieces({ from: Number(g.from_start), to: Number(g.to_start) }, spans);
        if (!pieces.length || (pieces.length === 1 && pieces[0]!.tradingDay === g.trading_day)) continue;
        changed.add(g.trading_day);
        dropGap.run(g.id);
        for (const piece of pieces) {
          changed.add(piece.tradingDay);
          addGap.run(instrument, piece.tradingDay, piece.from, piece.to, g.reason, g.created_at);
        }
      }
      const open = changed.size ? gaps.all(instrument) as { from_start: number; to_start: number }[] : [];
      for (const day of [...changed].sort()) {
        // 本來就沒有自己合的（沒收齊、或有比較優先的）：不寫。
        if (!Number(dropDaily.run(instrument, localToMicros(parseInstrumentId(instrument).venue, day)).changes)) continue;
        const sessions = spans.filter((s) => s.tradingDay === day);
        // 整段落在已經取消的那一晚的缺口（留著，標錯了取消時用得到）不算。
        const missing = open.some((g) => sessions.some((s) => Number(g.from_start) < s.to && Number(g.to_start) >= s.from));
        if (!sessions.length || missing) continue;
        const each = sessions.map((s) => (minutes.all(instrument, s.from, s.to) as Record<string, unknown>[]).map(rowToBar));
        const bar = each.every((list) => list.length) ? dailyFromMinutes(each.flat(), day, sessions.map((s) => ({ start: s.from, end: s.to }))) : undefined;
        if (!bar) continue;
        addDaily.run(instrument, bar.start, day, bar.ts, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.turnover ?? null);
        written.push(bar);
      }
    });
    result.written.push(...written);
    for (const tradingDay of changed) result.days.push({ instrument, tradingDay });
  }
  return result;
}

/** 一個缺口照交易日切開：沒碰到任何一段的是空的。從兩段中間開始、補到後面那一段的，算後面那一段的。 */
function gapPieces(gap: { from: Micros; to: Micros }, spans: readonly DaySpan[]): DaySpan[] {
  const pieces: DaySpan[] = [];
  for (const s of spans) {
    if (gap.from >= s.to || gap.to < s.from) continue;
    const last = pieces.at(-1);
    const to = Math.min(gap.to, s.to - MICROS_PER_MINUTE);
    if (last?.tradingDay === s.tradingDay) last.to = to;
    else pieces.push({ tradingDay: s.tradingDay, from: last ? s.from : gap.from, to });
  }
  if (pieces.length) pieces.at(-1)!.to = gap.to;
  return pieces;
}

export interface MinuteCoverage {
  /** 這段時間裡的日 K（照日期排）：official 是交易所或 K 棒資料模組的。 */
  daily: { day: TradingDay; volume: number; high: number; low: number; close: number; official: boolean }[];
  /** 這段時間裡每一天的 1 分 K：core 是伺服器自己合成的根數，history 是其他來源（歷史 K）的根數。 */
  minute: { day: TradingDay; core: number; history: number }[];
}

/** 一檔在 [from, to) 之間（K 棒的開始時間）的日 K 與每一天 1 分 K 的根數：收集 1 分 K 時決定哪幾天要查（docs/tasks/minute-kbars.md 3.4、3.5）。 */
export function minuteCoverage(db: DatabaseSync, instrument: InstrumentId, from: Micros, to: Micros): MinuteCoverage {
  const daily = (db.prepare(`SELECT trading_day, volume, high, low, close, source FROM bar WHERE instrument = ? AND interval = '1d' AND start >= ? AND start < ? ORDER BY start`)
    .all(instrument, from, to) as Record<string, unknown>[])
    .map((r) => ({ day: String(r.trading_day), volume: Number(r.volume), high: Number(r.high), low: Number(r.low), close: Number(r.close), official: r.source === 'exchange' || r.source === 'kbars' }));
  const minute = (db.prepare(`SELECT trading_day, sum(source = 'core') AS core, sum(source <> 'core') AS history
    FROM bar WHERE instrument = ? AND interval = '1m' AND start >= ? AND start < ? GROUP BY trading_day ORDER BY trading_day`)
    .all(instrument, from, to) as Record<string, unknown>[])
    .map((r) => ({ day: String(r.trading_day), core: Number(r.core), history: Number(r.history) }));
  return { daily, minute };
}

/** market.sqlite 的 meta 表裡跟著行情一起的進度（format 是格式版本，不能讀寫）。 */
export function getMarketMeta(db: DatabaseSync, key: string): string | undefined {
  if (key === 'format') throw new Error('format 不能當進度讀寫');
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

/**
 * 刪掉 before 這一天以前的 1 分 K（每一種來源；docs/tasks/minute-kbars.md 3.9）。一檔一檔刪（照主鍵找，不整個表掃），
 * 每一檔各自一個交易：刪到一半關機的話，下一次照樣接著刪。回刪掉的根數。
 */
export function pruneMinuteBars(db: DatabaseSync, before: TradingDay): number {
  const instruments = db.prepare(`SELECT instrument FROM watermark WHERE interval = '1m'`).all() as { instrument: string }[];
  // start 走主鍵的範圍（不讀留下來的那一年）；trading_day 再保險一次。兩個市場同一個時區。
  const drop = db.prepare(`DELETE FROM bar WHERE instrument = ? AND interval = '1m' AND start < ? AND trading_day < ?`);
  const cutoff = localToMicros('TWSE', before);
  let removed = 0;
  for (const { instrument } of instruments) removed += Number(drop.run(instrument, cutoff, before).changes);
  return removed;
}

export function setMarketMeta(db: DatabaseSync, key: string, value: string | undefined): void {
  if (key === 'format') throw new Error('format 不能當進度讀寫');
  if (value === undefined) db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  else db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
}
