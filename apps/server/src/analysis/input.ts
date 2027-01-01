// 把帳務與行情排成計算套件要的輸入（packages/trade-analysis 的 AnalysisInput）。純函式，不讀檔。
import type { TradingFacts } from '@istock/accounting';
import { isChecked, taxClassOf, throughDay } from '@istock/trade-analysis';
import type { AnalysisInput, ShareEvent, TaxClass } from '@istock/trade-analysis';
import { OTHER } from './market-facts.ts';
import type { MarketFacts } from './market-facts.ts';

/** 每一檔最後一次出現在帳務裡是哪天，照那一天的市場。 */
export function lastSeen(facts: TradingFacts): Map<string, string> {
  const latest = new Map<string, string>();
  const see = (id: string, day: string): void => { if (day > (latest.get(id) ?? '')) latest.set(id, day); };
  for (const r of facts.realized) see(r.instrument, r.closeDay);
  for (const o of facts.openLots) see(o.instrument, o.asOf);
  for (const p of facts.positionDays) see(p.instrument, p.day);
  return latest;
}

/**
 * 換過市場的（上櫃轉上市）當成同一檔：帳務寫的是那一天的市場，同一段投資會分在兩個底下。全部改成最近一次出現的那個市場。
 * 標記與實收寫的時候是哪個市場都算；兩邊都標過的，照留下的那個。latest 是 lastSeen 算的。
 */
export function sameInstrument(facts: TradingFacts, latest: ReadonlyMap<string, string>): TradingFacts {
  const now = (id: string): string => {
    const at = id.indexOf(':');
    const venue = id.slice(0, at);
    // 標記與實收寫的時候還找不到市場的（UNKNOWN），之後找到了就跟著過去。
    const others = venue === 'UNKNOWN' ? Object.keys(OTHER) : OTHER[venue] === undefined ? [] : [OTHER[venue]];
    return others.map((v) => `${v}${id.slice(at)}`).reduce((best, other) => ((latest.get(other) ?? '') > (latest.get(best) ?? '') ? other : best), id);
  };
  const moved = <T extends { instrument: string }>(rows: readonly T[]): T[] => rows.map((r) => { const instrument = now(r.instrument); return instrument === r.instrument ? r : { ...r, instrument }; });
  const own = new Set(facts.marks.map((m) => m.instrument));
  return {
    ...facts, realized: moved(facts.realized), openLots: moved(facts.openLots), positionDays: moved(facts.positionDays), received: moved(facts.received),
    marks: moved(facts.marks.filter((m) => now(m.instrument) === m.instrument || !own.has(now(m.instrument)))),
  };
}

/** 每個帳戶最後一次查到的庫存裡，沒有每一批明細的那幾檔。 */
function withoutLots(facts: TradingFacts): TradingFacts['positionDays'] {
  const latest = new Map<string, string>();
  for (const c of facts.covered) if (c.what === 'positions' && isChecked(c) && c.day > (latest.get(c.account) ?? '')) latest.set(c.account, c.day);
  return facts.positionDays.filter((p) => !p.lots && p.day === latest.get(p.account));
}

/** 帳務裡出現過的每一檔，和最早的買進日（沒有明細的是查到庫存那天）；什麼都沒有的是 undefined。 */
export function traded(facts: TradingFacts): { instruments: string[]; from: string } | undefined {
  const bare = withoutLots(facts);
  const all = [...facts.realized, ...facts.openLots, ...bare];
  if (!all.length) return undefined;
  let from = '9999-12-31';
  for (const r of facts.realized) for (const day of [r.closeDay, ...(r.lots ?? []).map((l) => l.openDay)]) if (day < from) from = day;
  for (const o of facts.openLots) if (o.openDay < from) from = o.openDay;
  for (const p of bare) if (p.day < from) from = p.day;
  return { instruments: [...new Set(all.map((r) => r.instrument))].sort(), from };
}

/**
 * 交易日曆：有日 K 的日子。行情開始以前、結束以後的，用帳務裡真的成交過、查過庫存的日子補（行情還沒到，那幾批寫沒有收盤價，不說成日子不對）；
 * 中間的不補：那天沒有任何日 K 的，多半是日子有錯。
 */
export function calendarOf(facts: TradingFacts, days: readonly string[]): string[] {
  const first = days[0] ?? '9999-12-31';
  const last = days.at(-1) ?? '';
  const out = new Set(days);
  const see = (day: string): void => { if (day < first || day > last) out.add(day); };
  for (const r of facts.realized) { see(r.closeDay); for (const l of r.lots ?? []) see(l.openDay); }
  for (const o of facts.openLots) see(o.openDay);
  for (const c of facts.covered) if (c.what === 'positions' && isChecked(c)) see(c.day);
  return [...out].sort();
}

/** sources：日 K、公司行動各更新到哪一天。回 undefined 是還沒有一天是帳務和行情都齊的。 */
export function buildInput(facts: TradingFacts, market: Omit<MarketFacts, 'bars'> & Pick<AnalysisInput, 'bars'>, sources: readonly string[]): AnalysisInput | undefined {
  const days = calendarOf(facts, market.days);
  const through = throughDay({ days, accounts: facts.accounts.map((a) => a.account), covered: facts.covered, sources });
  if (through === null) return undefined;
  // 預告的數字還會改：到了、官方結果還沒公布的當成不知道多少；更後面的只拿來寫「下次除息」。
  const events = market.events.map(({ forecast, ...e }): ShareEvent => (forecast && e.day <= through ? { ...e, cash: null, stock: null } : e));
  // 行情可能比庫存晚幾天：數字用算到的那天的；那天還沒有的是之後才買的。
  const holdings = withoutLots(facts).flatMap((b) => facts.positionDays.filter((p) => p.day === through && p.account === b.account && p.instrument === b.instrument && p.kind === b.kind && p.direction === b.direction));
  const taxClass = new Map<string, TaxClass>();
  for (const { instrument } of [...facts.realized, ...facts.openLots]) { const cls = taxClassOf(instrument.slice(instrument.indexOf(':') + 1)); if (cls) taxClass.set(instrument, cls); }
  return {
    days, through, realized: facts.realized, openLots: facts.openLots, positionDays: facts.positionDays, holdings, bars: market.bars, events, unknown: market.unknown, received: facts.received,
    index: market.index, marks: new Map(facts.marks.map((m) => [m.instrument, m.mark])), feePlans: facts.feePlans, taxClass,
  };
}
