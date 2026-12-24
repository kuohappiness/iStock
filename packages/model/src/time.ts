// 時間的換算（docs/plans/core-formats.md 1.5）：時間點是 epoch 微秒；交易日、K 棒的切法與顯示用市場的時區。
// 不靠執行環境的時區設定（TZ）：時差照市場規則（market.ts）。台股寫固定的 +08:00，直接加減；有日光節約時間的市場查時區表。
import { localMicrosToTs, marketOf, requireMarkets } from './market.ts';
import type { InstrumentId, Micros, TradingDay, Venue } from './types.ts';

export const MICROS_PER_SECOND = 1_000_000;
export const MICROS_PER_MINUTE = 60 * MICROS_PER_SECOND;
export const MICROS_PER_DAY = 24 * 60 * MICROS_PER_MINUTE;

/** 商品代碼拆成市場與代號（草案 1.1）：SIM:A001 → { venue: 'SIM', symbol: 'A001' }。代號照原樣當成文字。 */
export function parseInstrumentId(id: InstrumentId): { venue: Venue; symbol: string } {
  const at = id.indexOf(':');
  if (at <= 0 || at === id.length - 1) throw new Error(`商品代碼要寫成「市場:代號」：${id}`);
  const venue = id.slice(0, at);
  marketOf(venue);
  return { venue, symbol: id.slice(at + 1) };
}

/** 代號的格式：英數開頭，只有英數與 . _ -，最多 20 個字。 */
const SYMBOL_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]{0,19}$/;

/**
 * 商品代碼的格式：「市場:代號」，市場要認得，代號只有英數與 . _ -（最多 32 個字）。
 * 伺服器收指令與裝置上收別的模組給的（自動群組、最近看過）用同一個，兩邊認得的一樣（自選股第 5 段獨立查核第 1 輪 8）。
 */
export function isValidInstrument(value: unknown): value is InstrumentId {
  if (typeof value !== 'string' || value.length > 32) return false;
  requireMarkets();
  try {
    return SYMBOL_PATTERN.test(parseInstrumentId(value as InstrumentId).symbol);
  } catch {
    return false;
  }
}

/**
 * 不帶時區的當地時間文字換成時間點：2026-12-01T09:00:00 或 2026-12-01 09:00:00.123456（小數的位數不固定，最多到微秒，
 * 多的捨去）。永豐的 HTTP 與 SSE 都是這種寫法的台北時間（docs/tasks/skeleton.md〈平台事實〉）。格式不對時丟出錯誤。
 */
export function localTextToMicros(text: string, venue: Venue = 'TWSE'): Micros {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/.exec(text.trim());
  if (!m) throw new Error(`時間的格式不對：${JSON.stringify(text.slice(0, 40))}`);
  const [, y, mo, d, h, mi, s = '0', frac = ''] = m;
  const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  const check = new Date(ms);
  if (check.getUTCMonth() !== Number(mo) - 1 || check.getUTCDate() !== Number(d) || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) {
    throw new Error(`時間不存在：${text}`);
  }
  const micros = Number(frac.slice(0, 6).padEnd(6, '0'));
  return localMicrosToTs(marketOf(venue), ms * 1000 + micros);
}

/** 當地的年月日時分秒換成時間點；hour、minute 可以超過一天（29 時是隔天當地的 05:00）。 */
export function localToMicros(venue: Venue, day: TradingDay, hour = 0, minute = 0, second = 0): Micros {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
  return localMicrosToTs(marketOf(venue), Date.UTC(y, mo - 1, d, hour, minute, second) * 1000);
}

/** 那個市場在這個時間點和 UTC 差幾分鐘（東邊是正的）。 */
export const utcOffsetMinutes = (venue: Venue, ts: Micros): number => marketOf(venue).offsetAt(ts);

/** 同上，畫面上寫時間用的時區（市場規則的 displayTimeZone；沒寫就是市場自己的）。 */
export const displayOffsetMinutes = (venue: Venue, ts: Micros): number => marketOf(venue).displayOffsetAt(ts);

/** 時間點在那個市場是哪一天、當天的第幾微秒（從當地的 00:00 算）。 */
export const localParts = (ts: Micros, venue: Venue): { day: TradingDay; microsOfDay: number } => partsAt(ts, utcOffsetMinutes(venue, ts));

/** 同上，照畫面上寫時間的時區。只用在顯示：交易日、K 棒的切法用 localParts。 */
export const displayParts = (ts: Micros, venue: Venue): { day: TradingDay; microsOfDay: number } => partsAt(ts, displayOffsetMinutes(venue, ts));

function partsAt(ts: Micros, offset: number): { day: TradingDay; microsOfDay: number } {
  const local = ts + offset * MICROS_PER_MINUTE;
  const dayIndex = Math.floor(local / MICROS_PER_DAY);
  const date = new Date(dayIndex * 86_400_000);
  const day = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  return { day, microsOfDay: local - dayIndex * MICROS_PER_DAY };
}

/** 時間點寫成當地時間的文字（不帶時區），例如 2026-12-01T09:00:00.000000。測試與除錯用。 */
export const microsToLocalText = (ts: Micros, venue: Venue = 'TWSE'): string => partsText(localParts(ts, venue));

/** 同上，照畫面上寫時間的時區（推播的文字）。 */
export const microsToDisplayText = (ts: Micros, venue: Venue): string => partsText(displayParts(ts, venue));

function partsText({ day, microsOfDay }: { day: TradingDay; microsOfDay: number }): string {
  const s = Math.floor(microsOfDay / MICROS_PER_SECOND);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${day}T${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}.${pad(microsOfDay % MICROS_PER_SECOND, 6)}`;
}

/** 日期加減幾天（日曆天）。 */
export function addDays(day: TradingDay, n: number): TradingDay {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, mo - 1, d + n));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

/** 星期幾：0 是星期日。 */
export function weekday(day: TradingDay): number {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

/** 兩個日期差幾天（b − a）。 */
export function daysBetween(a: TradingDay, b: TradingDay): number {
  const ms = (day: TradingDay) => {
    const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
    return Date.UTC(y, mo - 1, d);
  };
  return Math.round((ms(b) - ms(a)) / 86_400_000);
}

export const isTradingDayText = (text: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(text) && addDays(text, 0) === text;
