// 勝率、習慣、成本三頁的圖要的數列：不碰 DOM，Node 的測試直接用。合計用伺服器給的，這裡只分組、排位置、取中位數。
import type { AnalysisReport, Figure } from '@istock/sdk';

type Rows = AnalysisReport['report']['episodes']['list'];
const add = (values: Iterable<number>): number => { let n = 0; for (const v of values) n += v; return n; };
/** 和計算套件一樣，不到 10 段的不寫。 */
const ENOUGH = 10;

/** 由小到大排在 q（0～1）那個位置的數字；中位數是 0.5，剛好在兩個中間的取平均。 */
export function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * q;
  const low = sorted[Math.floor(at)]!;
  return low + (sorted[Math.ceil(at)]! - low) * (at - Math.floor(at));
}

// ---- 勝率 ----

export interface Bin { from: number; to: number; count: number }
/** 報酬率每 step 一層各有幾段；0 一定是分界，賺和賠不會混在同一層。剛好打平的算在下面那一層，和勝負的算法一樣不算賺。 */
export function rateBins(rates: readonly number[], count = 14): Bin[] {
  if (!rates.length) return [];
  const [low, high] = [rates.reduce((a, b) => Math.min(a, b), 0), rates.reduce((a, b) => Math.max(a, b), 0)];
  const step = [0.005, 0.01, 0.02, 0.025, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10].find((s) => (high - low) / s <= count) ?? 100;
  const bins = new Map<number, number>();
  // 1e-9：0.06 ÷ 0.02 這種除不準的不要跑到上一層
  for (const r of rates) { const k = r > 0 ? Math.max(0, Math.ceil(r / step - 1e-9) - 1) : -1 - Math.max(0, Math.ceil(-r / step - 1e-9) - 1); bins.set(k, (bins.get(k) ?? 0) + 1); }
  return [...bins].sort(([a], [b]) => a - b).map(([k, n]) => ({ from: Number((k * step).toPrecision(12)), to: Number(((k + 1) * step).toPrecision(12)), count: n }));
}
/** 橫軸到幾天：少數幾段抱特別久時，不讓其他的全擠在左邊；超過的畫在最右邊。 */
export function dayLimit(days: readonly number[]): { limit: number; over: boolean } {
  const max = days.reduce((a, b) => Math.max(a, b), 0);
  const most = days.length ? quantile(days, 0.95) * 1.15 : 0;
  return max > most * 1.5 && most >= 1 ? { limit: Math.ceil(most), over: true } : { limit: Math.max(5, max), over: false };
}

// ---- 習慣 ----

/** 途中最多賺賠與回吐的中位數：只看抱過夜的（當天買賣的沒有途中）；回吐只看途中賺過的。 */
export function swings(list: Rows): { count: number; mfe: Figure; mae: Figure; giveback: Figure; turned: number } {
  const held = list.filter((e) => e.tradingDays > 0 && e.invested > 0);
  const middle = (values: number[]): Figure => (held.length < ENOUGH ? { value: null, why: 'few' } : values.length ? { value: quantile(values, 0.5) } : { value: null, why: 'noWin' });
  return {
    count: held.length, mfe: middle(held.map((e) => e.mfe / e.invested)), mae: middle(held.map((e) => e.mae / e.invested)),
    giveback: middle(held.filter((e) => e.mfe > 0).map((e) => e.giveback / e.invested)),
    turned: held.filter((e) => e.pnl < 0 && e.mfe / e.invested >= 0.05).length,
  };
}
/** 每一天的平均；剩不到 least 條線的那天起不畫，免得一兩段就把平均拉走。 */
export function meanLine(lines: readonly (readonly number[])[], least = 5): number[] {
  const out: number[] = [];
  for (let d = 0; ; d++) {
    const here = lines.flatMap((l) => (d < l.length ? [l[d]!] : []));
    if (here.length < least) return out;
    out.push(add(here) / here.length);
  }
}
export const HOLDS = [[0, 5, '5 天以內', '～5 天'], [6, 10, '6～10 天', '6～10'], [11, 20, '11～20 天', '11～20'], [21, 40, '21～40 天', '21～40'], [41, 60, '41～60 天', '41～60'], [61, Infinity, '超過 60 天', '61 以上']] as const;
export interface Hold { title: string; count: number; wins: number; losses: number; winRate: number | null; pnl: number }
/** 照抱幾天（日曆天）分組：不到 10 段的不寫勝率。 */
export const holds = (list: Rows): Hold[] => HOLDS.map(([from, to, title]) => {
  const here = list.filter((e) => e.calendarDays >= from && e.calendarDays <= to);
  const wins = here.filter((e) => e.pnl > 0).length;
  return { title, count: here.length, wins, losses: here.filter((e) => e.pnl < 0).length, winRate: here.length < ENOUGH ? null : wins / here.length, pnl: add(here.map((e) => e.pnl)) };
});
/** 一段一段排進時間軸：同一檔同時有好幾段（不同帳戶、抱著又當沖）時往下多排一條，不疊在一起。回傳每一段在第幾條。 */
export function lanes(spans: readonly { from: number; to: number }[]): number[] {
  const ends: number[] = [];
  const out = Array<number>(spans.length).fill(0);
  for (const { s, i } of spans.map((s, i) => ({ s, i })).sort((a, b) => a.s.from - b.s.from || b.s.to - a.s.to)) {
    let k = ends.findIndex((end) => end < s.from);
    if (k < 0) k = ends.push(0) - 1;
    ends[k] = s.to;
    out[i] = k;
  }
  return out;
}
/** 一排圓點：x（px）落在同一格的往上下疊；0 是格子的邊，賺的和賠的不會疊在同一格。回傳每一點的中心與離中線多遠。 */
export function swarm(x: readonly number[], zero: number, size: number, room: number): { x: number; y: number }[] {
  const cells = x.map((v) => Math.floor((v - zero) / size + 1e-9));
  const total = new Map<number, number>();
  for (const c of cells) total.set(c, (total.get(c) ?? 0) + 1);
  const most = Math.max(1, ...total.values());
  // 最高的那一疊放不下時，全部一起疊密一點
  const step = Math.min(size, most > 1 ? (2 * room) / (most - 1) : size);
  const seen = new Map<number, number>();
  return cells.map((c) => {
    const k = seen.get(c) ?? 0;
    seen.set(c, k + 1);
    return { x: zero + (c + 0.5) * size, y: (k % 2 ? 1 : -1) * Math.ceil(k / 2) * step };
  });
}
/** 和 swarm 一樣分格，一格裡有哪幾個（第幾個）；從左到右。太多、疊圓點看不出多少時，改畫一格一根。 */
export function piles(x: readonly number[], zero: number, size: number): { cell: number; at: number[] }[] {
  const cells = Map.groupBy(x.keys(), (i) => Math.floor((x[i]! - zero) / size + 1e-9));
  return [...cells].map(([cell, at]) => ({ cell, at })).sort((a, b) => a.cell - b.cell);
}

// ---- 成本 ----

/** 從賺的那幾檔開始，扣掉賠的，再扣費用，剩下總損益。每一檔都先把費用加回去；加起來剛好是上面的總損益。 */
export function breakdown({ contributions, costs, totals }: Pick<AnalysisReport['report'], 'contributions' | 'costs' | 'totals'>): { wins: number; losses: number; costs: number; total: number } {
  const gross = contributions.map((c) => c.pnl + c.costs);
  return { wins: add(gross.filter((n) => n > 0)), losses: add(gross.filter((n) => n < 0)), costs: -costs.total, total: totals.pnl };
}

// ---- 手續費折扣 ----

/** 「6」「6.5」是六折、六五折，「65」也是六五折；看不懂的是 undefined。「0.6」分不出是六折還是 0.6 折，不收。 */
export function discountOf(text: string): number | undefined {
  const plain = text.normalize('NFKC').trim().replace(/\s*折$/, '');
  const n = Number(plain);
  if (!(n > 10 ? /^\d{2,3}(\.\d{1,2})?$/ : /^\d{1,2}(\.\d{1,3})?$/).test(plain) || n < 1) return undefined;
  const d = n <= 10 ? n / 10 : n / 100;
  return d <= 1 ? Number(d.toPrecision(6)) : undefined;
}
/** 0.6 → 6 折、0.65 → 6.5 折、1 → 不打折。 */
export const discountText = (d: number): string => (d >= 1 ? '不打折' : `${Number((d * 10).toPrecision(6))} 折`);
