// 裝置上「現在是哪一個交易日」（docs/tasks/taifex-futures.md 第 3 段），不碰 DOM、不碰網路，Node 的測試直接跑。
// 主要市場的跟著 hello、tradingDay 與商品清單。有夜盤的市場前一晚就換日，不能跟著它：伺服器在 hello 與 tradingDay 的 others 裡另外說
// （臨時休市標在伺服器上，裝置自己算不準）。只有兩個地方不等伺服器說：連上之前照市場規則的行事曆算；換日途中新的一天的快照、
// K 棒先推來時往後換。
import { CLOSED, localToMicros, marketDays, marketOf, parseInstrumentId } from '@istock/sdk';
import type { InstrumentId, MarketDayInfo, Micros, SessionTimes, TradingDay } from '@istock/sdk';

/** 有夜盤的市場規則的 id；其他的跟著主要市場，是 undefined。 */
export function ownDayMarket(instrument: InstrumentId): string | undefined {
  const market = marketOf(parseInstrumentId(instrument).venue);
  return market.sessions.some((s) => s.previous) ? market.rules.id : undefined;
}

/** 一個有夜盤的市場。told：伺服器說過（或推來過）的，不是照行事曆算的；to、revision 與 history 只有伺服器說的才有。 */
interface OwnDay { day: TradingDay; told: boolean; from: Micros; to?: Micros; revision?: number; history?: number | undefined }

/** 照行事曆，這個交易日的分 K 從什麼時候開始：當天 00:00；有夜盤的市場從前一晚的第一段開盤。 */
function startOf(instrument: InstrumentId, day: TradingDay): Micros {
  const { venue } = parseInstrumentId(instrument);
  return Math.min(localToMicros(venue, day), marketDays(venue).startsAt(day));
}

export class TradingDays {
  #main: TradingDay | undefined;
  readonly #own = new Map<string, OwnDay>();

  /** 主要市場的交易日。 */
  get main(): TradingDay | undefined { return this.#main; }

  /** 主要市場往前換；已經是這一天或更早的不換。回傳有沒有換。 */
  advanceMain(day: TradingDay): boolean {
    if (this.#main !== undefined && day <= this.#main) return false;
    this.#main = day;
    return true;
  }

  /**
   * 伺服器說這個有夜盤的市場現在是哪一天：照它的，也可能往回換（取消臨時休市）。
   * 回傳手上的還能不能用：undefined 是能用；moved 是換了日；redo 是伺服器上的 K 棒改過歸屬（或往回換），手上的都不算；
   * history 是只有存著的歷史補過，日 K 與分 K 要重拿。
   */
  tell(info: MarketDayInfo): 'moved' | 'redo' | 'history' | undefined {
    const before = this.#own.get(info.market);
    this.#own.set(info.market, { day: info.tradingDay, told: true, from: info.from, to: info.to, revision: info.revision, history: info.history });
    if (!before) return undefined;
    if ((before.revision !== undefined && before.revision !== info.revision) || (before.told && info.tradingDay < before.day)) return 'redo';
    // 一樣的日子、開始得比裝置算的早：先拿的少了一段
    return before.day !== info.tradingDay || info.from < before.from ? 'moved'
      : before.revision !== undefined && before.history !== info.history ? 'history' : undefined;
  }

  /** 有夜盤的市場推來了這一天的資料：比現在晚的就往後換。回傳有沒有換了日。 */
  advance(instrument: InstrumentId, day: TradingDay): boolean {
    const market = ownDayMarket(instrument)!;
    const before = this.#own.get(market);
    if (before?.told && day <= before.day) return false;
    this.#own.set(market, { day, told: true, from: startOf(instrument, day), ...(before?.revision === undefined ? {} : { revision: before.revision, history: before.history }) });
    return before !== undefined && before.day !== day;
  }

  /** 伺服器說過（推來過）的這一檔的交易日；還沒有是 undefined。 */
  known(instrument: InstrumentId): TradingDay | undefined {
    const market = ownDayMarket(instrument);
    if (market === undefined) return this.#main;
    const own = this.#own.get(market);
    return own?.told ? own.day : undefined;
  }

  /** 這一檔現在的交易日；有夜盤的市場伺服器還沒說時照行事曆算（記著，之後才知道手上的能不能用）。主要市場不猜。 */
  today(instrument: InstrumentId, now: Micros): TradingDay | undefined {
    const market = ownDayMarket(instrument);
    if (market === undefined) return this.#main;
    const own = this.#own.get(market);
    if (own?.told) return own.day;
    const day = marketDays(parseInstrumentId(instrument).venue).current(now);
    if (own?.day !== day) this.#own.set(market, { day, told: false, from: startOf(instrument, day) });
    return day;
  }

  /** 這個交易日的分 K 從什麼時候開始拿；今天的照伺服器說的。 */
  minutesFrom(instrument: InstrumentId, day: TradingDay): Micros {
    const own = this.#own.get(ownDayMarket(instrument) ?? '');
    return own?.day === day ? own.from : startOf(instrument, day);
  }

  /**
   * 有夜盤的市場現在是不是在盤中，是的話回那一段（夜盤、日盤）。日曆上開著的，還要對得上伺服器說的交易日：
   * 第一段從伺服器說的那一刻開始、後面幾段的交易日就是那一天，不然是臨時休市。
   */
  #session(instrument: InstrumentId, now: Micros): SessionTimes | undefined {
    const own = this.#own.get(ownDayMarket(instrument) ?? '');
    if (!own?.told) return undefined;
    const { venue } = parseInstrumentId(instrument);
    const session = marketDays(venue).at(now);
    if (!session || now >= session.end) return undefined;
    const rules = marketOf(venue).sessions;
    if (session.id === rules[0]!.id ? session.start !== own.from : session.tradingDay !== own.day) return undefined;
    return rules.find((s) => s.id === session.id);
  }

  openSession(instrument: InstrumentId, now: Micros): string | undefined { return this.#session(instrument, now)?.title; }

  /** 有盤外時段的市場現在是哪一段盤外（OutsideHours.now）；伺服器還沒說今天是哪一天時不猜，是空字串。沒有盤外的市場是 undefined。 */
  outsideNow(instrument: InstrumentId, now: Micros): string | undefined {
    if (!marketDays(parseInstrumentId(instrument).venue).hasExtended) return undefined;
    if (this.known(instrument) === undefined) return '';
    const session = this.#session(instrument, now);
    return !session ? CLOSED : session.extended ? session.title ?? '' : '';
  }

  /** 一筆成交算哪一天的；有夜盤的市場在伺服器說的那幾段裡的照它的，不是照行事曆。 */
  dayOfTrade(instrument: InstrumentId, ts: Micros): TradingDay {
    const own = this.#own.get(ownDayMarket(instrument) ?? '');
    if (own?.to !== undefined && ts >= own.from && ts <= own.to) return own.day;
    return marketDays(parseInstrumentId(instrument).venue).tradingDayOf(ts);
  }
}
