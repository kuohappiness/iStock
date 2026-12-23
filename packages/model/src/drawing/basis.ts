// 價格基準的換算（D-014 第 2 點，docs/plans/drawing.md 4.2）：錨點一律存原始價格，顯示時換到看的那種圖。
// - 還原（往前還原，adjust.ts）：那一刻所屬交易日的累積因子 F，還原價 = F × 原始價（和還原的日 K 逐位元同一個因子）。
// - 期貨連續月（D-010）：較早的月份加減換月時的價差，連續價 = 原始價 + offset；offset 由每次換月的價差算（continuousSource，
//   rolls.ts）。沒給時換不了，回 undefined。
// 每一刻都是一個一次式（scale × 原始 + offset），式子只在除權息、換月的那一刻改變，畫圖時一段一段套。
import { factorTable } from '../adjust.ts';
import { addDays } from '../time.ts';
import { rollTable } from '../rolls.ts';
import type { ContinuousRoll } from '../rolls.ts';
import type { CorporateAction, Micros, TradingDay } from '../types.ts';
import type { PriceBasis } from './format.ts';
import type { TradingMinuteAxis } from './trading-minutes.ts';

/** 原始價格換到某個基準的式子：value = scale × raw + offset。 */
export interface Affine { scale: number; offset: number }

/** 期貨連續月的價差（D-010）：continuousSource 從換月的價差做出來。 */
export interface ContinuousSource {
  /** t 那一刻的原始價格要加多少，才是連續月圖上的價格（最新的月份是 0）。 */
  offsetAt(t: Micros): number;
  /** (t0, t1] 之間 offset 改變的時刻（換月），照時間排；t1 可以是 Infinity（之後全部）。 */
  changesBetween(t0: Micros, t1: Micros): Micros[];
}

/** 換月的價差（rolls.ts）換成連續月的式子：每次換月在新的月份第一段開盤那一刻改變。還沒到的換月要先拿掉（currentRolls）。 */
export function continuousSource(axis: TradingMinuteAxis, rolls: readonly ContinuousRoll[]): ContinuousSource {
  const table = rollTable(rolls);
  let changes: Micros[] | undefined;
  return {
    offsetAt: (t) => table.offsetFor(axis.tradingDayOf(t)),
    changesBetween: (t0, t1) => (changes ??= dayOpenings(axis, table.days)).filter((c) => c > t0 && c <= t1),
  };
}

export interface BasisConverter {
  /** t 那一刻，原始價格換到 basis 的式子；換不了（沒有期貨連續月的資料）回 undefined。 */
  affine(basis: PriceBasis, t: Micros): Affine | undefined;
  /** basis 的式子在 (t0, t1] 之間改變的時刻，照時間排：原始沒有；還原是除權息那一天第一段開盤；期貨連續是換月。t1 可以是 Infinity。 */
  changesBetween(basis: PriceBasis, t0: Micros, t1: Micros): Micros[];
}

const IDENTITY: Affine = { scale: 1, offset: 0 };
/** 除權息那一天不是交易日時（資料對不上），式子在之後第一個交易日開盤時改變；最多往後找幾天。 */
const MAX_LOOKAHEAD_DAYS = 31;

/** 每一天（或之後第一個交易日）第一段開盤的時刻，照時間排。 */
function dayOpenings(axis: TradingMinuteAxis, days: readonly TradingDay[]): Micros[] {
  const out: Micros[] = [];
  for (const day of days) {
    let d = day;
    for (let i = 0; i < MAX_LOOKAHEAD_DAYS; i++) {
      const first = axis.day(d).sessions[0];
      if (first) { out.push(first.start); break; }
      d = addDays(d, 1);
    }
  }
  return out.sort((a, b) => a - b);
}

export function basisConverter(axis: TradingMinuteAxis, options: {
  /** 這一檔的價格調整事件（核心格式 2.10）。 */
  actions?: readonly Pick<CorporateAction, 'tradingDay' | 'prevClose' | 'referencePrice'>[];
  continuous?: ContinuousSource;
} = {}): BasisConverter {
  const table = factorTable(options.actions ?? []);
  /** 每個事件的式子在哪一刻改變：那一天（或之後第一個交易日）第一段開盤，照時間排。 */
  let changes: Micros[] | undefined;
  const adjustedChanges = (): Micros[] => (changes ??= dayOpenings(axis, table.days));
  return {
    affine(basis, t) {
      if (basis === 'raw') return IDENTITY;
      if (basis === 'adjusted') return { scale: table.factorFor(axis.tradingDayOf(t)), offset: 0 };
      if (!options.continuous) return undefined;
      return { scale: 1, offset: options.continuous.offsetAt(t) };
    },
    changesBetween(basis, t0, t1) {
      if (basis === 'raw' || !(t1 > t0)) return [];
      if (basis === 'adjusted') return adjustedChanges().filter((c) => c > t0 && c <= t1);
      return options.continuous ? options.continuous.changesBetween(t0, t1) : [];
    },
  };
}

/** 原始價格在 t 那一刻換到 basis；換不了回 undefined。 */
export function fromRaw(converter: BasisConverter, basis: PriceBasis, raw: number, t: Micros): number | undefined {
  const a = converter.affine(basis, t);
  return a && a.scale * raw + a.offset;
}

/** basis 的價格在 t 那一刻換回原始價格；換不了回 undefined。 */
export function toRaw(converter: BasisConverter, basis: PriceBasis, value: number, t: Micros): number | undefined {
  const a = converter.affine(basis, t);
  return a && (value - a.offset) / a.scale;
}

/** from 那種基準的式子換到 to 那種（t 那一刻）：to 的價格 = scale × from 的價格 + offset。 */
export function relativeAffine(converter: BasisConverter, from: PriceBasis, to: PriceBasis, t: Micros): Affine | undefined {
  if (from === to) return IDENTITY;
  const a = converter.affine(from, t);
  const b = converter.affine(to, t);
  if (!a || !b) return undefined;
  return { scale: b.scale / a.scale, offset: b.offset - (b.scale * a.offset) / a.scale };
}
