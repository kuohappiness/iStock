// 裝置上「現在是哪一個交易日」（docs/tasks/taifex-futures.md 第 3 段），不碰 DOM、不碰網路，Node 的測試直接跑。
// 伺服器的協定只送主要市場的交易日（hello、tradingDay、商品清單）。有夜盤的市場前一晚就換日，不能跟著它：
// 那種市場自己記一個，從它的快照、K 棒與提醒的紀錄學；還沒學到之前照市場規則的行事曆算。
import { localToMicros, marketDays, marketOf, parseInstrumentId } from '@istock/sdk';
import type { InstrumentId, Micros, TradingDay } from '@istock/sdk';

/** 有夜盤的市場規則的 id；其他的跟著主要市場，是 undefined。 */
export function ownDayMarket(instrument: InstrumentId): string | undefined {
  const market = marketOf(parseInstrumentId(instrument).venue);
  return market.sessions.some((s) => s.previous) ? market.rules.id : undefined;
}

/** 這個交易日的分 K 從什麼時候開始拿：當天 00:00；有夜盤的市場從前一晚的第一段開盤。 */
export function minutesFrom(instrument: InstrumentId, day: TradingDay): Micros {
  const { venue } = parseInstrumentId(instrument);
  return Math.min(localToMicros(venue, day), marketDays(venue).startsAt(day));
}

export class TradingDays {
  #main: TradingDay | undefined;
  readonly #own = new Map<string, TradingDay>();

  /** 主要市場的交易日（協定送來的）。 */
  get main(): TradingDay | undefined { return this.#main; }

  /** 主要市場往前換；已經是這一天或更早的不換。回傳有沒有換。 */
  advanceMain(day: TradingDay): boolean {
    if (this.#main !== undefined && day <= this.#main) return false;
    this.#main = day;
    return true;
  }

  /** 主要市場照伺服器這一次說的（重拿整份時：手上從別處學到的不算）。 */
  resetMain(day: TradingDay): void { this.#main = day; }

  /** 這一檔的市場往前換；已經是這一天或更早的不換。回傳有沒有換。 */
  advance(instrument: InstrumentId, day: TradingDay): boolean {
    const market = ownDayMarket(instrument);
    if (market === undefined) return this.advanceMain(day);
    const before = this.#own.get(market);
    if (before !== undefined && day <= before) return false;
    this.#own.set(market, day);
    return true;
  }

  /** 收到過的這一檔的交易日；還沒收到過是 undefined。 */
  known(instrument: InstrumentId): TradingDay | undefined {
    const market = ownDayMarket(instrument);
    return market === undefined ? this.#main : this.#own.get(market);
  }

  /** 這一檔的交易日；有夜盤的市場還沒收到過時照行事曆算，主要市場不猜（undefined）。 */
  of(instrument: InstrumentId, now: Micros): TradingDay | undefined {
    const known = this.known(instrument);
    if (known !== undefined || ownDayMarket(instrument) === undefined) return known;
    return marketDays(parseInstrumentId(instrument).venue).current(now);
  }
}
