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
 * 標記與實收寫的時候是哪個市場都算；兩邊都標過的，照留下的那個。一個代號一個標記：分開的兩邊都算標過。latest 是 lastSeen 算的。
 * 下市以後才賣、或還抱著的寫 UNKNOWN：每一批都是還認得出市場的時候買的，就是同一檔；之後才買的可能是代號給了別家，分開。
 */
export function sameInstrument(facts: TradingFacts, latest: ReadonlyMap<string, string>): TradingFacts {
  /** 最晚買進的那一批；有一筆不知道哪天買的，就當成認不出來。 */
  const bought = new Map<string, string>();
  const see = (id: string, day: string): void => { if (day > (bought.get(id) ?? '')) bought.set(id, day); };
  for (const r of facts.realized) for (const day of r.lots?.map((l) => l.openDay) ?? ['9999-12-31']) see(r.instrument, day);
  for (const o of facts.openLots) see(o.instrument, o.openDay);
  for (const p of facts.positionDays) if (!p.lots) see(p.instrument, '9999-12-31');
  const pick = (id: string, others: readonly string[], from: string): string => others.map((v) => `${v}${id.slice(id.indexOf(':'))}`).reduce((best, other) => ((latest.get(other) ?? '') > (latest.get(best) ?? '') ? other : best), from);
  /** 同一個代號在帳務裡認得出市場的那一個，沒有是空字串。 */
  const knownOf = (id: string): string => pick(id, Object.keys(OTHER), '');
  const now = (id: string): string => {
    const venue = id.slice(0, id.indexOf(':'));
    if (venue !== 'UNKNOWN') return OTHER[venue] === undefined ? id : pick(id, [OTHER[venue]], id);
    const found = knownOf(id);
    return found && (bought.get(id) ?? '') <= latest.get(found)! ? found : id;
  };
  const moved = <T extends { instrument: string }>(rows: readonly T[]): T[] => rows.map((r) => { const instrument = now(r.instrument); return instrument === r.instrument ? r : { ...r, instrument }; });
  const marks = new Map(moved(facts.marks).map((m) => [m.instrument, m]));
  for (const m of facts.marks) if (now(m.instrument) === m.instrument) marks.set(m.instrument, m);
  for (const { instrument, mark } of [...marks.values()]) {
    const at = instrument.indexOf(':');
    const venue = instrument.slice(0, at);
    const other = venue === 'UNKNOWN' ? knownOf(instrument) : OTHER[venue] === undefined ? '' : `UNKNOWN${instrument.slice(at)}`;
    if (latest.has(other) && now(other) === other && !marks.has(other)) marks.set(other, { instrument: other, mark });
  }
  // 寫的時候還找不到市場的實收：那天還認得出市場的，是那一邊收的。
  const received = facts.received.map((r) => (r.instrument.startsWith('UNKNOWN:') && r.day <= (latest.get(knownOf(r.instrument)) ?? '') ? { ...r, instrument: knownOf(r.instrument) } : r));
  return { ...facts, realized: moved(facts.realized), openLots: moved(facts.openLots), positionDays: moved(facts.positionDays), received: moved(received), marks: [...marks.values()] };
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
