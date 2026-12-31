// 手算小例子用的零件：一份空的輸入、一筆平倉、一批庫存；費用沒寫就是 0，券商的損益照價差減費用算。代號與數字都是編的。
import assert from 'node:assert/strict';
import { analyze } from '../../src/index.ts';
import type { Analysis, AnalysisInput, Bar, ClosedLot, Figure, OpenLot, Period, Realized, Report } from '../../src/index.ts';
import { weekdays } from '../../src/sample.ts';

export const A = 'TWSE:000001';
export const B = 'TWSE:000002';
export const DAYS = weekdays('2026-01-05', 40);
export const day = (i: number): string => DAYS[i]!;

/** 從第 0 天起每天的收盤；null 是那天沒成交。最後一個價格一直用到最後。 */
export const closes = (list: readonly (number | null)[], days: readonly string[] = DAYS, fill = true): Bar[] =>
  days.flatMap((d, i) => { const close = i < list.length ? list[i]! : fill ? list.at(-1)! : null; return close === null ? [] : [{ day: d, close }]; });
/** 預設算到最後一天、大盤一直是 100。 */
export function input(part: Omit<Partial<AnalysisInput>, 'bars'> & { bars?: Record<string, readonly Bar[]> }): AnalysisInput {
  const days = part.days ?? DAYS;
  return { days, through: days.at(-1) ?? '', realized: [], openLots: [], events: [], index: days.map((d) => ({ day: d, value: 100 })), ...part, bars: new Map(Object.entries(part.bars ?? {})) };
}

let id = 0;
type Buy = Partial<ClosedLot> & { openDay: string; openPrice: number; quantity: number };
/** 一筆平倉：cost 是平倉那邊的稅費，included 寫在每一批的 dividendInPnl。 */
export function sale(closeDay: string, price: number, buys: readonly Buy[], part: Partial<Realized> & { cost?: number } = {}): Realized {
  const { cost = 0, ...rest } = part;
  const lots = buys.map((b): ClosedLot => ({ fee: 0, tax: 0, interest: 0, borrowFee: 0, dividendInPnl: 0, ...b }));
  const sign = rest.direction === 'short' ? -1 : 1;
  const pnl = lots.reduce((n, l) => n + sign * (price - l.openPrice) * l.quantity - (l.fee ?? 0) - (l.tax ?? 0) - l.interest - l.borrowFee + (l.dividendInPnl ?? 0), -cost);
  return { id: `r${++id}`, account: 'sample-1', instrument: A, kind: 'cash', direction: 'long', closeDay, price, quantity: lots.reduce((n, l) => n + l.quantity, 0), pnl, closeCost: cost, lots, ...rest };
}
export const held = (openDay: string, openPrice: number, quantity: number, part: Partial<OpenLot> = {}): OpenLot => ({ account: 'sample-1', instrument: A, kind: 'cash', direction: 'long', openDay, openPrice, quantity, asOf: DAYS.at(-1)!, fee: 0, ...part });

export const near = (actual: number | null, expected: number, what = '', within = 1e-6): void => assert.ok(actual !== null && Math.abs(actual - expected) <= within, `${what}：算出 ${actual}，應該是 ${expected}`);
export const list = (actual: readonly (number | null)[], expected: readonly number[], what = ''): void => { assert.equal(actual.length, expected.length, `${what} 的天數`); expected.forEach((v, i) => near(actual[i] ?? null, v, `${what} 第 ${i} 天`)); };
export const why = (f: Figure): string | null => (f.value === null ? f.why : null);

/** 走過每一個數字：不能有 NaN 與無限大。 */
export function finite(value: unknown, path: string): void {
  if (typeof value === 'number') assert.ok(Number.isFinite(value), `${path} 是 ${value}`);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) finite(v, `${path}.${k}`);
}
/** 算一次，順便確認每一份輸出都是正常的數字、每天加起來等於總數。 */
export function run(of: AnalysisInput, period: Period = {}): { a: Analysis; r: Report } {
  const a = analyze(of);
  for (const selection of ['all', 'trade', 'long'] as const) {
    const r = a.report({ ...period, selection });
    finite(r, `report(${selection})`);
    assert.equal(r.totals.check.ok, true, '每天加起來等於總數');
  }
  finite(a.checks, 'checks');
  finite(a.stopLoss(0.1, period), 'stopLoss');
  for (const u of a.units) { finite(a.path(u.id), `path(${u.id})`); finite(a.afterPath(u.id), `afterPath(${u.id})`); finite(a.episode(u.id), `episode(${u.id})`); }
  finite(a.spans(period), 'spans');
  for (const name of new Set(a.units.map((u) => u.instrument))) finite(a.priceChart(name), 'priceChart');
  return { a, r: a.report(period) };
}
