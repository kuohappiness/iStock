// 抱著的期間遇到除權配股、現金增資、換股數的各有幾筆（docs/tasks/trade-analysis.md 3.9）：只數件數，和算不算得出來、移到哪一塊的原因無關。
// 原因一筆只寫一種，前面有別的問題就看不到後面的；這裡遇到什麼就數什麼，同一筆可能在好幾種裡。
import type { Event, Market } from './market.ts';
import type { AnalysisInput } from './types.ts';

/**
 * stock 除權配股、rights 現金增資、resized 減資或分割（股數或成本變了）；pending 官方的數字還沒補齊，可能是前面任何一種，也可能只是現金股利。
 * missing 數不到的：沒有買進的明細、日子不是交易日、沒有行情。
 */
export interface Crossed { stock: number; rights: number; resized: number; pending: number; missing: number }
/** closed 是賣掉的幾筆、open 是還抱著的幾批（算到的那天以後才賣的也是）。融券、借券不算：遇到除權息本來就另外列。 */
export type CrossedCheck = Record<'cash' | 'margin', Record<'closed' | 'open', Crossed>>;

const KINDS: Record<Exclude<keyof Crossed, 'missing'>, (e: Event) => boolean> = {
  stock: (e) => e.stock !== null && e.stock > 0,
  rights: (e) => e.rightsIssue,
  resized: (e) => (e.ratio !== null && e.ratio !== 1) || (e.refund !== null && e.refund > 0),
  pending: (e) => e.stock === null || e.ratio === null || e.refund === null,
};

export function countCrossed(input: Pick<AnalysisInput, 'realized' | 'openLots' | 'holdings' | 'unknown'>, m: Market): CrossedCheck {
  const none = (): Crossed => ({ stock: 0, rights: 0, resized: 0, pending: 0, missing: 0 });
  const out: CrossedCheck = { cash: { closed: none(), open: none() }, margin: { closed: none(), open: none() } };
  const unknown = Map.groupBy(input.unknown ?? [], (u) => u.instrument);
  const see = (to: Crossed, instrument: string, lots: readonly { openDay: string }[], until: number): void => {
    const opens = lots.map((l) => m.cal.at(l.openDay));
    if (!lots.length || until < 0 || opens.includes(-1) || !m.of(instrument).hasPrice) { to.missing++; return; }
    const first = Math.min(...opens);
    // 當天買當天賣的沒有中間；那天以後才買的還沒有。
    if (first >= until) return;
    const met = m.of(instrument).events.filter((e) => e.at > first && e.at <= until);
    for (const kind of ['stock', 'rights', 'resized'] as const) if (met.some(KINDS[kind])) to[kind]++;
    if (met.some(KINDS.pending) || unknown.get(instrument)?.some((u) => u.from <= m.cal.days[until]! && u.to > m.cal.days[first]!)) to.pending++;
  };
  for (const r of input.realized) {
    if (r.kind !== 'cash' && r.kind !== 'margin') continue;
    const end = m.cal.at(r.closeDay);
    // 算到的那天以後才賣的，那天還抱著。
    if (end <= m.last) see(out[r.kind].closed, r.instrument, r.lots ?? [], end);
    else if (!r.lots?.length) out[r.kind].open.missing++;
    else for (const lot of r.lots) see(out[r.kind].open, r.instrument, [lot], m.last);
  }
  for (const o of input.openLots) if (o.kind === 'cash' || o.kind === 'margin') see(out[o.kind].open, o.instrument, [o], m.last);
  for (const h of input.holdings ?? []) if (h.kind === 'cash' || h.kind === 'margin') out[h.kind].open.missing++;
  return out;
}
