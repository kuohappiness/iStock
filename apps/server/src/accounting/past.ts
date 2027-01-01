// 已經下市、下櫃的代號以前在哪個市場（官方的清單，../sources/delisted.ts）換成帳務的 symbol_fact。
// 整份都給帳務的資料庫，由它自己挑找不到市場的那幾檔：買賣過什麼不離開它，也不會照著去問外面。
import type { SymbolFact } from '@istock/accounting';
import type { DelistedList } from '../sources/delisted.ts';
import { SOURCE } from './accounts.ts';
import { addDays, dayOf } from './schedule.ts';

/** listed：現在買賣得到的代號，照每日的商品清單認，不用補。 */
export function pastFacts(list: DelistedList, listed: ReadonlySet<string>, observedAt: number): SymbolFact[] {
  const today = dayOf(observedAt / 1000);
  const facts: SymbolFact[] = [];
  for (const [symbol, spans] of list) {
    if (listed.has(symbol)) continue;
    const common = { source: SOURCE, symbol, currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedAt };
    // 每一段從前一段結束那天起；第一段不知道從哪天起，寫結束的前一天，更早的會跟著它。
    spans.forEach(({ venue, name, until }, i) => {
      const observedDay = i ? spans[i - 1]!.until : addDays(until, -1);
      if (observedDay < today) facts.push({ ...common, venue, name, observedDay });
    });
    const last = spans.at(-1)!;
    // 下市那天起就不是它了：之後的買賣（興櫃、代號給了別家）不認。還沒到那天的（清單會先預告），寫今天還在，不寫以後的日子。
    if (last.until <= today) facts.push({ ...common, observedDay: last.until });
    else facts.push({ ...common, venue: last.venue, name: last.name, observedDay: today });
  }
  return facts;
}
