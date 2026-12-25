// 畫面模組共用的顯示格式（docs/tasks/skeleton.md 5a 第 3 點）：漲跌、漲跌幅、量、時間。純計算，伺服器也載得了。
import { displayOffsetMinutes, displayParts, formatPrice, kindRules, minutesOf, parseInstrumentId, serverListed, utcOffsetMinutes } from '@istock/model';
import type { Instrument, InstrumentId, Micros } from '@istock/model';

export type Direction = 'up' | 'down' | 'flat';

/** 和參考價比的漲跌（整數價格）、方向與漲跌幅（%）。沒有成交價或參考價時是 undefined。 */
export function change(last: number | undefined, reference: number | undefined): { diff: number; pct: number; direction: Direction } | undefined {
  if (last === undefined || reference === undefined || reference <= 0) return undefined;
  const diff = last - reference;
  return { diff, pct: (diff / reference) * 100, direction: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat' };
}

export const formatChange = (diff: number, decimals: number): string => `${diff > 0 ? '+' : ''}${formatPrice(diff, decimals)}`;
export const formatPct = (pct: number): string => `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;

/** 算量的單位要知道的：商品清單的那一筆（或只有種類）。沒給 instrument 的當成台股。 */
export interface VolumeInfo { kind: string; instrument?: InstrumentId }

/** 這個市場的股票一股就是一個交易單位（美股）；看不懂的代碼當成不是。 */
function soldByShare({ kind, instrument }: VolumeInfo): boolean {
  if (instrument === undefined || kind === 'index') return false;
  try { return kindRules(parseInstrumentId(instrument).venue, kind as Instrument['kind'])?.lotSize === 1; } catch { return false; }
}

/** 量在畫面上的單位：期貨是口（資料就是口），一股一個交易單位的市場是股，其他是張（資料是股，💡 一張 1,000 股）。info 是商品清單的那一筆，還沒到時當成張。 */
export const volumeUnit = (info: VolumeInfo | undefined): { name: '張' | '口' | '股'; size: number } =>
  (info?.kind === 'future' ? { name: '口', size: 1 } : info && soldByShare(info) ? { name: '股', size: 1 } : { name: '張', size: 1000 });
/** 量寫成畫面上的單位（不足一個單位的捨去），加千分位。沒給 info 是張。 */
export const formatLots = (amount: number | undefined, info?: VolumeInfo): string => (amount === undefined ? '—' : Math.floor(amount / volumeUnit(info).size).toLocaleString('en-US'));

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

/** 量那一格：指數寫成交金額（億），期貨寫口，美股寫股，其他寫張。 */
export const formatQuoteVolume = (q: { instrument?: InstrumentId; volume: number | undefined; turnover?: number | undefined; index?: true; future?: true } | undefined): string =>
  (q?.index ? formatYi(q.turnover) : formatLots(q?.volume, q && { kind: q.future ? 'future' : 'stock', ...(q.instrument === undefined ? {} : { instrument: q.instrument }) }));

/** 時間點寫成 HH:MM（seconds 為 true 時 HH:MM:SS）：那個市場的當地時間；說明書寫了 displayTimeZone 的照它（美股寫台北時間）。 */
export function formatClock(ts: Micros, instrument: InstrumentId, seconds = false): string {
  const { microsOfDay } = displayParts(ts, parseInstrumentId(instrument).venue);
  const s = Math.floor(microsOfDay / 1_000_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}${seconds ? `:${pad(s % 60)}` : ''}`;
}

/**
 * 交給 Lightweight Charts 的時間：它把時間當成 UTC 顯示，所以換成秒、加上市場和 UTC 的時差，圖上的 09:00 才是台北的 09:00
 * （docs/tasks/skeleton.md 5b、〈平台事實〉）。別的地方一律用標準的時間（epoch 微秒）。
 * 分 K 照畫面用的時區（displayTimeZone）；日、週、月 K 的 start 是交易日在市場當地的 00:00，寫的是交易日，要給 interval 才會照市場的時區。
 */
export function chartTime(start: Micros, instrument: InstrumentId, interval?: string): number {
  const { venue } = parseInstrumentId(instrument);
  const daily = interval !== undefined && minutesOf(interval) === undefined;
  return Math.floor(start / 1_000_000) + (daily ? utcOffsetMinutes : displayOffsetMinutes)(venue, start) * 60;
}

/**
 * 畫面上寫的代號：商品清單的 symbol（指數是 TAIEX、TPEX，內部代碼不變；使用者 2026-12-16），
 * 清單還沒到（沒有 info）時退回商品代碼冒號後面那段。
 */
export function shownSymbol(instrument: InstrumentId, info: { symbol: string } | undefined): string {
  // 不用 parseInstrumentId：看不懂的代碼它會丟例外，畫面上照原樣寫（第 3 輪小 9）
  return info?.symbol || instrument.slice(instrument.indexOf(':') + 1) || instrument;
}

/** 清單留在伺服器的市場的那一檔，還沒查到名稱、先拿代號頂著的不寫名稱，畫面上才不會同一個字寫兩次；別的市場照原樣寫。 */
export const shownName = (info: { instrument: InstrumentId; symbol: string; name: string } | undefined): string =>
  (info && !(info.name === info.symbol && marketTag(info.instrument)) ? info.name : '');

/** 搜尋結果旁標的市場名稱（說明書的 title，例如「美股」）：只有清單留在伺服器的市場才標，和主要市場的混在一起才分得出來；其他是空的。 */
export const marketTag = (instrument: InstrumentId): string => serverListed(instrument.slice(0, instrument.indexOf(':')))?.rules.title ?? '';
