// 畫面模組共用的顯示格式（docs/tasks/skeleton.md 5a 第 3 點）：漲跌、漲跌幅、量、時間。純計算，伺服器也載得了。
import { formatPrice, localParts, parseInstrumentId, utcOffsetMinutes } from '@istock/model';
import type { InstrumentId, Micros } from '@istock/model';

export type Direction = 'up' | 'down' | 'flat';

/** 和參考價比的漲跌（整數價格）、方向與漲跌幅（%）。沒有成交價或參考價時是 undefined。 */
export function change(last: number | undefined, reference: number | undefined): { diff: number; pct: number; direction: Direction } | undefined {
  if (last === undefined || reference === undefined || reference <= 0) return undefined;
  const diff = last - reference;
  return { diff, pct: (diff / reference) * 100, direction: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat' };
}

export const formatChange = (diff: number, decimals: number): string => `${diff > 0 ? '+' : ''}${formatPrice(diff, decimals)}`;
export const formatPct = (pct: number): string => `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;

/** 量（股）寫成張（💡 一張 1,000 股，不足一張的捨去），加千分位。 */
export const formatLots = (shares: number | undefined): string => (shares === undefined ? '—' : Math.floor(shares / 1000).toLocaleString('en-US'));

/**
 * 成交金額（元）寫成億：100 億以上寫整數，以下寫到小數一位，加千分位（大盤指數的量欄，大盤指數第 3 段）。unit 為 false 時不加「億」。
 */
export function formatYi(yuan: number | undefined, unit = true): string {
  if (yuan === undefined || !Number.isFinite(yuan)) return '—';
  const yi = yuan / 1e8;
  // 先照一位小數四捨五入再看位數：99.96 億寫「100億」，不寫「100.0億」
  const digits = Math.round(yi * 10) / 10 >= 100 ? 0 : 1;
  return `${yi.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}${unit ? '億' : ''}`;
}

/** 量那一格：指數寫成交金額（億），其他寫張。 */
export const formatQuoteVolume = (q: { volume: number | undefined; turnover?: number | undefined; index?: true } | undefined): string =>
  (q?.index ? formatYi(q.turnover) : formatLots(q?.volume));

/** 時間點寫成那個市場的當地時間 HH:MM（seconds 為 true 時 HH:MM:SS）。 */
export function formatClock(ts: Micros, instrument: InstrumentId, seconds = false): string {
  const { microsOfDay } = localParts(ts, parseInstrumentId(instrument).venue);
  const s = Math.floor(microsOfDay / 1_000_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}${seconds ? `:${pad(s % 60)}` : ''}`;
}

/**
 * 交給 Lightweight Charts 的時間：它把時間當成 UTC 顯示，所以換成秒、加上市場和 UTC 的時差，圖上的 09:00 才是台北的 09:00
 * （docs/tasks/skeleton.md 5b、〈平台事實〉）。別的地方一律用標準的時間（epoch 微秒）。
 */
export function chartTime(start: Micros, instrument: InstrumentId): number {
  return Math.floor(start / 1_000_000) + utcOffsetMinutes(parseInstrumentId(instrument).venue, start) * 60;
}

/**
 * 畫面上寫的代號：商品清單的 symbol（指數是 TAIEX、TPEX，內部代碼不變；使用者 2026-12-16），
 * 清單還沒到（沒有 info）時退回商品代碼冒號後面那段。
 */
export function shownSymbol(instrument: InstrumentId, info: { symbol: string } | undefined): string {
  // 不用 parseInstrumentId：看不懂的代碼它會丟例外，畫面上照原樣寫（第 3 輪小 9）
  return info?.symbol || instrument.slice(instrument.indexOf(':') + 1) || instrument;
}
