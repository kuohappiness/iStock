// FinLab 子程序送來的訊息換成標準資料模型（docs/tasks/finlab-adapter.md 3.4；核心格式草案 1.2、2.5、2.10）：
// - 價格是小數：乘上 10 的 priceDecimals 次方要是整數（容許浮點誤差 1e-6），不是的那筆不收、算進 offTick。
// - 代號對到商品清單裡的那一檔（市場來自清單，FinLab 的欄位只有代號）；清單裡沒有的不收。
// - 日 K 只收 cutoff（不含）以前的日子：今天那一根由伺服器自己從收盤快照寫，隔天再由這裡蓋掉。
import type { Bar, CorporateAction, InstrumentId, Micros, TradingDay } from '@istock/sdk';
import { isTradingDayText, localToMicros, parseInstrumentId } from '@istock/sdk';

export const FINLAB_SOURCE = 'finlab';

export interface InstrumentRef {
  instrument: InstrumentId;
  priceDecimals: number;
}

/** 小數的價格換成整數；不是正數、不在小數位數上的回 undefined。 */
export function toPrice(value: unknown, decimals: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const scaled = value * 10 ** decimals;
  const rounded = Math.round(scaled);
  return Math.abs(scaled - rounded) < 1e-6 && rounded > 0 ? rounded : undefined;
}

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && Math.abs(value - Math.round(value)) < 1e-6 ? Math.round(value) : undefined;

export interface BarsResult {
  bars: Bar[];
  /** 價格不在小數位數上、或欄位壞掉而沒收的天數。 */
  offTick: number;
}

const arrayOf = (m: Record<string, unknown>, key: string): unknown[] => (Array.isArray(m[key]) ? (m[key] as unknown[]) : []);

/** 一檔的日 K（訊息 type 是 bars）。 */
export function barsFromMessage(m: Record<string, unknown>, ref: InstrumentRef, cutoff: TradingDay): BarsResult {
  const days = arrayOf(m, 'days');
  const [open, high, low, close, volume, turnover] = ['open', 'high', 'low', 'close', 'volume', 'turnover'].map((k) => arrayOf(m, k)) as [unknown[], unknown[], unknown[], unknown[], unknown[], unknown[]];
  const venue = parseInstrumentId(ref.instrument).venue;
  const bars: Bar[] = [];
  let offTick = 0;
  for (let i = 0; i < days.length; i++) {
    const day = days[i];
    if (typeof day !== 'string' || !isTradingDayText(day)) { offTick++; continue; }
    if (day >= cutoff) continue;
    const o = toPrice(open[i], ref.priceDecimals);
    const h = toPrice(high[i], ref.priceDecimals);
    const l = toPrice(low[i], ref.priceDecimals);
    const c = toPrice(close[i], ref.priceDecimals);
    const v = count(volume[i]);
    if (o === undefined || h === undefined || l === undefined || c === undefined || v === undefined || h < Math.max(o, c, l) || l > Math.min(o, c)) { offTick++; continue; }
    const start: Micros = localToMicros(venue, day);
    const bar: Bar = {
      type: 'bar', v: 0, instrument: ref.instrument, source: FINLAB_SOURCE, ts: localToMicros(venue, day, 13, 30), interval: '1d',
      start, tradingDay: day, open: o, high: h, low: l, close: c, volume: v, final: true,
    };
    const t = count(turnover[i]);
    if (t !== undefined) bar.turnover = t;
    bars.push(bar);
  }
  return { bars, offTick };
}

const KINDS = new Set(['dividend', 'capitalReduction']);

/** 一筆除權息或減資（訊息 type 是 event）；欄位壞掉或價格不在小數位數上回 undefined。 */
export function actionFromMessage(m: Record<string, unknown>, ref: InstrumentRef, now: Micros): CorporateAction | undefined {
  const day = m.day;
  if (typeof day !== 'string' || !isTradingDayText(day)) return undefined;
  const prevClose = toPrice(m.prevClose, ref.priceDecimals);
  const referencePrice = toPrice(m.referencePrice, ref.priceDecimals);
  if (prevClose === undefined || referencePrice === undefined) return undefined;
  const action: CorporateAction = { type: 'corporateAction', v: 0, instrument: ref.instrument, source: FINLAB_SOURCE, ts: now, tradingDay: day, prevClose, referencePrice };
  if (typeof m.kind === 'string' && KINDS.has(m.kind)) action.kind = m.kind as 'dividend' | 'capitalReduction';
  return action;
}

/** 代號 → 商品（同一個代號在兩個市場都有時不收：FinLab 分不出來）。 */
export function codeMap(instruments: readonly { instrument: InstrumentId; symbol: string; priceDecimals: number; venue: string }[], venues: readonly string[]): Map<string, InstrumentRef> {
  const map = new Map<string, InstrumentRef>();
  const dup = new Set<string>();
  for (const i of instruments) {
    if (!venues.includes(i.venue)) continue;
    if (map.has(i.symbol)) dup.add(i.symbol);
    map.set(i.symbol, { instrument: i.instrument, priceDecimals: i.priceDecimals });
  }
  for (const s of dup) map.delete(s);
  return map;
}
