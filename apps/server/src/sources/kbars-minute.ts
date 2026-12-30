// K 棒資料模組的 1 分 K（docs/tasks/minute-kbars.md 3.7）：一個月一個 SQLite 檔 kbars-1m-YYYY-MM.sqlite，沒有來源欄。
// - 收什麼（照 twse-tpex-adapter.md 3.9「只收官方有、或對得上官方的」）：一檔一天的 1 分 K，有成交的那幾根的最高、最低、最後一根的收盤
//   要和那天官方的日 K 一樣才收；對不上、或官方沒有那天的日 K 的整天不收，記在 excludedDays。伺服器自己合成的（core）不收。
//   官方還沒公布的最近幾天（PENDING_DAYS 以內）不收也不算，那個月之後再出一次。
// - 沒有成交的分鐘（來源補的量 0 的 K）不放。
// - 內容和上一次出的一樣（內容的雜湊相同）就不換檔（不重傳）。
import { createHash } from 'node:crypto';
import { renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Bar, Instrument, TradingDay } from '@istock/sdk';
import { addDays, isTradingDayText, localParts, localToMicros } from '@istock/sdk';
import type { Storage } from '../storage/storage.ts';
import { removeFile, sha256File } from './kbars-mirror.ts';

export const MINUTE_FORMAT = 'istock-kbars-1m';
export const MINUTE_FORMAT_VERSION = 1;
/** 💡 官方日 K 還沒公布、這幾天以內的不算對不上（之後再出）。 */
export const PENDING_DAYS = 5;
const OFFICIAL = new Set(['exchange', 'kbars']);

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE instrument (instrument TEXT PRIMARY KEY, venue TEXT NOT NULL, symbol TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, price_decimals INTEGER NOT NULL);
CREATE TABLE bar_1m (
  instrument TEXT NOT NULL, trading_day TEXT NOT NULL, minute INTEGER NOT NULL,
  open INTEGER NOT NULL, high INTEGER NOT NULL, low INTEGER NOT NULL, close INTEGER NOT NULL, volume INTEGER NOT NULL, turnover INTEGER,
  PRIMARY KEY (instrument, trading_day, minute)
) WITHOUT ROWID;
`;

export interface MinuteFile {
  name: string;
  /** YYYY-MM。 */
  month: string;
  /** 檔裡最後一天。 */
  through: string;
  sha256: string;
  /** 內容（不含 meta）的雜湊：一樣就不換檔。 */
  contentSha256: string;
  bytes: number;
  instruments: number;
  bars: number;
  excludedDays: number;
  generatedAt: string;
}

/** 💡 1 分 K 只留最近一年（使用者 2026-12-11 選；docs/tasks/minute-kbars.md 3.9）。 */
export const MINUTE_KEEP_DAYS = 365;
/** 留到哪一天（含）：365 天前那一天所在的月份的 1 日。以月為單位，和一個月一個檔對齊（最多多留快一個月）。 */
export const minuteKeepFrom = (today: TradingDay): TradingDay => `${addDays(today, -MINUTE_KEEP_DAYS).slice(0, 8)}01`;

export const minuteFileName = (month: string) => `kbars-1m-${month}.sqlite`;
export const isMonth = (m: unknown): m is string => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);

const nextMonth = (month: string): TradingDay => addDays(`${month}-28`, 4).slice(0, 7) + '-01';

/** 一天的 1 分 K 對不對得上官方的日 K（只看有成交的那幾根）。 */
export function matchesDaily(bars: readonly Bar[], daily: { high: number; low: number; close: number }): boolean {
  const traded = bars.filter((b) => b.volume > 0).sort((a, b) => a.start - b.start);
  if (!traded.length) return false;
  let high = -Infinity;
  let low = Infinity;
  for (const b of traded) { if (b.high > high) high = b.high; if (b.low < low) low = b.low; }
  return high === daily.high && low === daily.low && traded.at(-1)!.close === daily.close;
}

const yieldNow = () => new Promise<void>((r) => setImmediate(r));

export interface ExportMinuteInput {
  storage: Storage;
  instruments: readonly Instrument[];
  dir: string;
  month: string;
  /** 系統時鐘，epoch 微秒。 */
  now: number;
  previous?: MinuteFile | undefined;
  /** 上一次的檔裡這一檔的 K：資料庫沒有的那幾天照抄（下市、匯入時略過的）。 */
  carried?: (instrument: Instrument) => readonly Bar[];
  stopping: () => boolean;
  progress?: (done: number, total: number) => void;
}

export interface ExportMinuteResult {
  /** 新的檔；沒有任何一根是 undefined。 */
  file?: MinuteFile;
  /** 和上一次一樣，沒換檔。 */
  unchanged: boolean;
  /** 官方日 K 還沒公布、這次沒收的天數（之後再出）。 */
  pending: number;
}

export class MinuteExportError extends Error {}

export async function exportMinuteMonth(input: ExportMinuteInput): Promise<ExportMinuteResult> {
  const { storage, month } = input;
  const today = localParts(input.now, 'TWSE').day;
  const tmp = join(input.dir, `.export-1m-${month}-${input.now}.sqlite`);
  removeFile(tmp);
  const db = new DatabaseSync(tmp);
  const content = createHash('sha256');
  let bars = 0;
  let used = 0;
  let excluded = 0;
  let pending = 0;
  let through = '';
  try {
    db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
    db.exec(SCHEMA);
    const insInst = db.prepare('INSERT INTO instrument VALUES (?, ?, ?, ?, ?, ?)');
    const insBar = db.prepare('INSERT INTO bar_1m VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    // 指數沒有官方日 K，一根都對不上（index-history.ts 收的），不讀、不算進排除的天數。
    const list = input.instruments.filter((i) => i.kind !== 'index').sort((a, b) => (a.instrument < b.instrument ? -1 : 1));
    for (const [n, inst] of list.entries()) {
      if (input.stopping()) throw new MinuteExportError('伺服器要關了');
      input.progress?.(n, list.length);
      const from = localToMicros(inst.venue, `${month}-01`);
      const to = localToMicros(inst.venue, nextMonth(month));
      const minute = await storage.readBars({ instrument: inst.instrument, interval: '1m', from, to });
      if (minute.truncated) throw new MinuteExportError('一檔一個月的 1 分 K 超過一次讀得到的上限');
      const byDay = new Map<string, Bar[]>();
      for (const b of minute.bars) {
        if (b.source === 'core') continue;
        let list2 = byDay.get(b.tradingDay);
        if (!list2) byDay.set(b.tradingDay, (list2 = []));
        list2.push(b);
      }
      const kept = (input.carried?.(inst) ?? []).filter((b) => !byDay.has(b.tradingDay));
      if (!byDay.size && !kept.length) continue;
      const daily = new Map((await storage.readBars({ instrument: inst.instrument, interval: '1d', from, to })).bars
        .filter((b) => OFFICIAL.has(b.source)).map((b) => [b.tradingDay, b]));
      const rows: Bar[] = [...kept];
      for (const day of [...byDay.keys()].sort()) {
        const dayBars = byDay.get(day)!;
        if (!dayBars.some((b) => b.volume > 0)) continue;
        const official = daily.get(day);
        if (!official) { if (day >= addDays(today, -PENDING_DAYS)) pending++; else excluded++; continue; }
        if (!matchesDaily(dayBars, official)) { excluded++; continue; }
        for (const b of dayBars) if (b.volume > 0) rows.push(b);
      }
      if (!rows.length) continue;
      rows.sort((a, b) => (a.tradingDay < b.tradingDay ? -1 : a.tradingDay > b.tradingDay ? 1 : a.start - b.start));
      db.exec('BEGIN');
      insInst.run(inst.instrument, inst.venue, inst.symbol, inst.name, inst.kind, inst.priceDecimals);
      content.update(`i|${inst.instrument}|${inst.venue}|${inst.symbol}|${inst.name}|${inst.kind}|${inst.priceDecimals}\n`);
      for (const b of rows) {
        const m = Math.floor(localParts(b.start, inst.venue).microsOfDay / 60_000_000);
        insBar.run(inst.instrument, b.tradingDay, m, b.open, b.high, b.low, b.close, b.volume, b.turnover ?? null);
        content.update(`${b.tradingDay}|${m}|${b.open}|${b.high}|${b.low}|${b.close}|${b.volume}|${b.turnover ?? ''}\n`);
        if (b.tradingDay > through) through = b.tradingDay;
      }
      db.exec('COMMIT');
      used++;
      bars += rows.length;
      await yieldNow();
    }
    const contentSha256 = content.digest('hex');
    if (!bars || (input.previous && input.previous.contentSha256 === contentSha256 && input.previous.excludedDays === excluded)) {
      db.close();
      removeFile(tmp);
      return { unchanged: !!bars, pending };
    }
    const generatedAt = new Date(input.now / 1000).toISOString();
    const meta: Record<string, string> = {
      format: MINUTE_FORMAT, formatVersion: String(MINUTE_FORMAT_VERSION), month, through, generatedAt,
      instruments: String(used), bars: String(bars), excludedDays: String(excluded),
    };
    const insMeta = db.prepare('INSERT INTO meta VALUES (?, ?)');
    for (const [k, v] of Object.entries(meta)) insMeta.run(k, v);
    db.close();
    const name = minuteFileName(month);
    renameSync(tmp, join(input.dir, name));
    return {
      unchanged: false, pending,
      file: { name, month, through, sha256: await sha256File(join(input.dir, name)), contentSha256, bytes: statSync(join(input.dir, name)).size, instruments: used, bars, excludedDays: excluded, generatedAt },
    };
  } catch (error) {
    try { db.close(); } catch { /* 已經關了 */ }
    removeFile(tmp);
    throw error;
  }
}

/** 1 分 K 的檔裡這一檔的每一根。 */
export function fileMinuteBars(db: DatabaseSync, inst: Instrument): Bar[] {
  const rows = db.prepare('SELECT trading_day, minute, open, high, low, close, volume, turnover FROM bar_1m WHERE instrument = ? ORDER BY trading_day, minute').all(inst.instrument);
  return (rows as Record<string, number | string | null>[]).map((r): Bar => {
    const minute = Number(r.minute);
    const start = localToMicros(inst.venue, String(r.trading_day), Math.floor(minute / 60), minute % 60);
    return {
      type: 'bar', v: 0, instrument: inst.instrument, source: 'kbars', interval: '1m', tradingDay: String(r.trading_day), ts: start + 60_000_000, start,
      open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), final: true,
      ...(r.turnover === null ? {} : { turnover: Number(r.turnover) }),
    };
  });
}

/**
 * 匯入一個 1 分 K 的檔：記成 kbars（只補洞，同 market-db 的 FILL_ONLY）。寫之前先看整個檔：日期是真的日子、分鐘在一天之內、
 * 價格是整數而且開高低收對得上、量不是負的、每一列都屬於檔裡的某一檔；有一處不對整個檔不收。
 */
export async function importMinuteFile(db: DatabaseSync, input: {
  storage: Storage; known: ReadonlyMap<string, Instrument>; stopping: () => boolean; progress?: (done: number, total: number) => void;
}): Promise<{ bars: number; skippedInstruments: number; skippedBars: number }> {
  const list = db.prepare('SELECT instrument, venue, price_decimals FROM instrument').all() as { instrument: string; venue: string; price_decimals: number }[];
  const mismatched = list.filter((r) => { const i = input.known.get(r.instrument); return i && (i.venue !== r.venue || i.priceDecimals !== Number(r.price_decimals)); }).length;
  if (mismatched) throw new MinuteExportError(`檔裡有 ${mismatched} 檔的市場或小數位數和這邊的商品清單不一樣：整個檔不收`);
  const int = (c: string) => `typeof(${c}) <> 'integer'`;
  const bad = db.prepare(`SELECT count(*) AS n FROM bar_1m WHERE instrument = ? AND (
    ${int('open')} OR ${int('high')} OR ${int('low')} OR ${int('close')} OR ${int('volume')} OR ${int('minute')} OR (turnover IS NOT NULL AND (${int('turnover')} OR turnover < 0))
    OR minute < 0 OR minute >= 1440 OR low < 0 OR volume < 0 OR high < max(open, close) OR low > min(open, close))`);
  const days = db.prepare('SELECT DISTINCT trading_day AS d FROM bar_1m WHERE instrument = ?');
  const countBars = db.prepare('SELECT count(*) AS n FROM bar_1m WHERE instrument = ?');
  const count = (id: string) => (countBars.get(id) as { n: number }).n;
  let listed = 0;
  let badRows = 0;
  for (const [n, row] of list.entries()) {
    if (input.stopping()) throw new MinuteExportError('伺服器要關了');
    input.progress?.(n, list.length * 2);
    badRows += (bad.get(row.instrument) as { n: number }).n;
    badRows += (days.all(row.instrument) as { d: unknown }[]).filter((r) => typeof r.d !== 'string' || !isTradingDayText(r.d)).length;
    listed += count(row.instrument);
    if (n % 10 === 9) await yieldNow();
  }
  badRows += (db.prepare('SELECT count(*) AS n FROM bar_1m').get() as { n: number }).n - listed;
  if (badRows) throw new MinuteExportError(`檔裡有 ${badRows} 筆格式不對（日期、分鐘、價格或商品）：整個檔不收`);
  let bars = 0;
  let skippedInstruments = 0;
  let skippedBars = 0;
  for (const [n, row] of list.entries()) {
    if (input.stopping()) throw new MinuteExportError('伺服器要關了');
    input.progress?.(list.length + n, list.length * 2);
    const inst = input.known.get(row.instrument);
    if (!inst) { skippedInstruments++; skippedBars += count(row.instrument); continue; }
    const out = fileMinuteBars(db, inst);
    if (out.length) bars += (await input.storage.importMinuteBars(out)).written;
    await yieldNow();
  }
  return { bars, skippedInstruments, skippedBars };
}
