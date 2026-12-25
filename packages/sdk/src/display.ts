// 畫面模組共用的顯示格式（docs/tasks/skeleton.md 5a 第 3 點）：漲跌、漲跌幅、量、時間。純計算，伺服器也載得了。
import { displayOffsetMinutes, displayParts, formatPrice, kindRules, marketOf, minutesOf, parseInstrumentId, serverListed, tickRule, tickSize, utcOffsetMinutes } from '@istock/model';
import type { Instrument, InstrumentId, Micros } from '@istock/model';
import type { Quote } from './index.ts';

export type Direction = 'up' | 'down' | 'flat';
export interface Change { diff: number; pct: number; direction: Direction }

/** 和參考價比的漲跌（整數價格）、方向與漲跌幅（%）。沒有成交價或參考價時是 undefined。 */
export function change(last: number | undefined, reference: number | undefined): Change | undefined {
  if (last === undefined || reference === undefined || reference <= 0) return undefined;
  const diff = last - reference;
  return { diff, pct: (diff / reference) * 100, direction: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat' };
}

/**
 * 不是真的成交、只是畫面上一個位置的價格（價格軸、十字線、手畫的線、均線的值）寫到小數第幾位：存的位數比畫面多的市場（美股存 4 位）
 * 照那個價位的升降單位，1 美元以上 2 位、以下 4 位；其他市場就是 decimals。真的成交價照 formatPrice，有幾位寫幾位。
 */
export function shownDecimals(instrument: InstrumentId, decimals: number, price: number | undefined): number {
  if (decimals <= 2 || price === undefined) return decimals;
  const rule = marketOf(parseInstrumentId(instrument).venue).rules.kinds.stock?.tickRule;
  if (rule === undefined) return decimals;
  let d = decimals;
  for (let tick = tickSize(tickRule(rule), Math.abs(price) * 10 ** decimals); d > 2 && tick % 10 === 0; tick /= 10) d--;
  return d;
}

/** 畫面上一個位置的價格寫成字（shownDecimals）。value 是實際價格；at 是照哪個價位看幾位（寫價差時給那個價位）。 */
export function formatPointed(instrument: InstrumentId, value: number, decimals: number, at = value): string {
  const d = shownDecimals(instrument, decimals, at);
  return formatPrice(Math.round(value * 10 ** d), d);
}

type Priced = Pick<Quote, 'last' | 'referencePrice' | 'outside'>;
/** 最新價的漲跌和誰比：參考價；盤外時段的，正規盤收盤之後的成交和當天正規盤的收盤比（美股第 1 段第 3 點）。 */
export const changeBase = (q: Priced | undefined): number | undefined => (q?.outside?.after === undefined ? q?.referencePrice : q.outside.regularLast);
/** 最新價的漲跌。 */
export const quoteChange = (q: Priced | undefined): Change | undefined => change(q?.last, changeBase(q));

/** 一個價格和它的漲跌；都可能還沒有。 */
export interface PriceLine { price: number | undefined; change: Change | undefined }
export interface StockPrices {
  /** 主要的那一個：有盤外時段的市場是正規盤的（還沒開盤時是上一個正規盤的收盤），其他市場是最新價。 */
  main: PriceLine;
  /** 盤外的那一行：label 是哪一段；今天正規盤中、收盤後沒有再成交、沒有盤外的市場是 undefined。 */
  outside: (PriceLine & { label: string }) | undefined;
  /** 盤外那一行後面寫的「休市」；四段有開著的、已經當成 label 寫了的是空的。 */
  closed: string;
}

/**
 * 個股頁要寫的價格（D-020 第 4 點：正規盤與盤外兩種都寫）。beforeLast：上一個正規盤的再前一個收盤（最近兩根日 K，outside-hours.ts），
 * 夜盤、盤前時算「上一個正規盤那天的漲跌」用；不知道就不寫漲跌。
 */
export function stockPrices(q: Priced | undefined, beforeLast?: number): StockPrices {
  const lines = priceLines(q, beforeLast);
  return { ...lines, closed: q?.outside?.now === CLOSED && lines.outside?.label !== CLOSED ? CLOSED : '' };
}

function priceLines(q: Priced | undefined, beforeLast: number | undefined): Omit<StockPrices, 'closed'> {
  const outside = q?.outside;
  const latest = { price: q?.last, change: quoteChange(q) };
  if (!q || !outside) return { main: latest, outside: undefined };
  if (outside.regularLast === undefined) {
    const main = { price: q.referencePrice, change: change(q.referencePrice, beforeLast) };
    // 正規盤剛開、第一筆還沒到：最新價是盤前的
    return { main, outside: q.last === undefined && (!outside.now || outside.now === CLOSED) ? undefined : { label: outside.now || '盤外', ...latest } };
  }
  const main = { price: outside.regularLast, change: change(outside.regularLast, q.referencePrice) };
  if (outside.after !== undefined) return { main, outside: { label: outside.after, ...latest } };
  return { main, outside: outside.now && outside.now !== CLOSED ? { label: outside.now, price: undefined, change: undefined } : undefined };
}

/** 有盤外時段的市場，四段都沒開時價格旁寫的。 */
export const CLOSED = '休市';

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

/** 畫面上的主要名稱（D-020 第 6 點）：清單留在伺服器的市場（美股，來源沒有中文名）是代號，其他是商品清單的名稱。 */
export const mainName = (info: { instrument: InstrumentId; symbol: string; name: string }): string => (marketTag(info.instrument) ? info.symbol : info.name);

/** 列、標題上的主要名稱：主要名稱是代號的市場不用等報價，剛加進來、來源還沒回時也認得出是哪一檔；其他的等報價帶名稱來，沒有就空著。 */
export const titleName = (instrument: InstrumentId, q: { name: string } | undefined, info: { symbol: string } | undefined): string =>
  (marketTag(instrument) ? shownSymbol(instrument, info) : q?.name ?? '');

/** 主要名稱旁邊、下面寫的那一個：主要名稱是代號的寫名稱（英文短名，還沒查到是空的），其他寫代號。 */
export const sideName = (instrument: InstrumentId, info: { symbol: string; name: string } | undefined): string =>
  (marketTag(instrument) ? shownName(info && { ...info, instrument }) : shownSymbol(instrument, info));

/** 一句話裡寫是哪一檔：「名稱 代號」；名稱就是代號的只寫一次。 */
export const nameAndCode = (name: string | undefined, code: string): string => (name && name !== code ? `${name} ${code}` : code);
