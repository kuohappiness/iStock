// 台指期（近月連續合約）的歷史 K 與換月價差（docs/tasks/taifex-futures.md 第 5 段）。
// 什麼時候查、進度、流量的上限和指數同一套（minute-history.ts）；這裡是期貨不一樣的地方：
// - **交易日**：夜盤記在下一個交易日（轉接器照行事曆標）。休市日表沒有的年份，行事曆把國定假日當交易日，前一晚的夜盤會標到假日上：
//   那天沒有日盤的 K 棒就不是交易日，它的夜盤改記到下一個有日盤的交易日。手上最早的那一天，前面的夜盤要連著更早的幾天一起看
//   才知道，所以往前查時把它再查一次（overlap）。
// - **日 K** 由 1 分 K 合（日盤、夜盤兩段）：每一天都寫，核心自己合的（core）也蓋過去；事後才標臨時休市而少了夜盤的那一天一起補好。
//   最近一年從資料庫讀回來合：來源少了、核心有的那幾分鐘也算進去。
// - **換月價差**：每個月結算日，舊的月份（近月連續 TXFR1）與新的月份（那時候的次月連續 TXFR2）同一分鐘的收盤相減，取到期的月份收盤前
//   最後一個兩邊都有成交的分鐘（最後 💡 SAMPLES 分鐘裡；那幾分鐘還沒有就下一個晚上再查）。兩邊每一根都一模一樣的是同一個月份（來源已經換過去了），不算；差太多的不算。
//   比不出來的那一次不寫價差，圖上那次換月不調、標出來；最多試 💡 TRIES 個晚上。
// 管理指令：futures-history（進度與換月的核對，只有日期、個數與是不是，不印價格）、futures-history-auto on|off、futures-history-reset。
import { addDays, clockMinutes, kindRules, localToMicros, marketOf, MICROS_PER_MINUTE, parseInstrumentId, plannedSettlement, settlementDay } from '@istock/sdk';
import type { Bar, InstrumentId, MarketDays, Micros, SettlementRule, TradingDay } from '@istock/sdk';
import type { TradingCalendar } from '../core/calendar.ts';
import { continuousRolls, parseRolls, ROLLS_META } from '../core/rolls.ts';
import type { RollSample, StoredRoll, StoredRolls } from '../core/rolls.ts';
import type { CommandHost } from '../server.ts';
import { dailyFromMinutes, minuteHistory, nightOf } from './minute-history.ts';
import type { AskMinutes, MinuteHistory, MinuteHistoryOptions } from './minute-history.ts';

/** 一次最多查幾天：永豐一次 30 天，夜盤要從前一個交易日的晚上查起（週末三天），留一點。 */
export const FUTURES_CHUNK_DAYS = 27;
/** 一天約 1,140 根，一根照全市場 1 分 K 的估計 250 位元組。 */
const DAY_BYTES = 1140 * 250;
/** 換月時記舊的月份收盤前最後幾分鐘。 */
export const SAMPLES = 5;
/** 比不出價差的，最多試幾個晚上。 */
export const TRIES = 3;
/** 查次月失敗（斷線、來源回錯）的，一個晚上最多幾次。 */
export const FAILURES = 3;
/** 結算日拿核心收到的比來源是不是換過去了：看收盤前這麼多分鐘，至少要有幾分鐘比得到。 */
const CHECK_MINUTES = 30;
const MIN_CHECKED = 10;
/** 兩個月份差超過價格的這個比例就不可信（台指期相鄰兩個月差最多是除息旺季的百分之二、三）。 */
const MAX_SPREAD = 0.1;

/** 每個月換一次的連續合約：近月，與換月時拿來比的次月。 */
export interface ContinuousPair { instrument: InstrumentId; next: InstrumentId }

export interface FuturesHistoryOptions extends MinuteHistoryOptions {
  calendar: TradingCalendar;
  continuous: readonly ContinuousPair[];
}

/**
 * 休市日表沒有的年份，照「那天有沒有日盤的 K 棒」判斷是不是交易日（covers 說表有沒有那一年）：沒有日盤的那天，它的 K 棒（前一晚的夜盤）
 * 記到之後第一個有日盤的交易日；後面沒有了就先不要（下一段連著查時才知道是誰的）。輸入是一檔的 1 分 K，不用照時間排。
 */
export function placeNights(bars: readonly Bar[], market: MarketDays, covers: (year: number) => boolean): Bar[] {
  const labels = [...new Set(bars.map((b) => b.tradingDay))].sort();
  const real = new Set<TradingDay>(labels.filter((d) => covers(Number(d.slice(0, 4)))));
  const opens = new Map(labels.map((d) => [d, market.sessions(d).find((s) => s.opensOn === d)?.start]));
  for (const b of bars) if (b.start >= (opens.get(b.tradingDay) ?? Infinity)) real.add(b.tradingDay);
  const target = new Map<TradingDay, TradingDay | undefined>();
  let next: TradingDay | undefined;
  for (const d of labels.reverse()) {
    if (real.has(d)) next = d;
    target.set(d, next);
  }
  return bars.flatMap((b) => {
    const day = target.get(b.tradingDay);
    return day === undefined ? [] : day === b.tradingDay ? [b] : [{ ...b, tradingDay: day }];
  });
}

const sampleOf = (b: Bar): RollSample => ({ start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume });
const same = (a: RollSample, b: Bar) => a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume;

/** 換月當下的價差：舊的月份最後幾分鐘裡，最後一個新的月份也有成交的分鐘，新的收盤減舊的收盤；比不出來是 undefined。 */
export function spreadOf(old: readonly RollSample[], next: readonly Bar[]): number | undefined {
  const byStart = new Map(next.map((b) => [b.start, b]));
  const pairs = old.flatMap((a) => { const b = byStart.get(a.start); return b ? [{ a, b }] : []; }).sort((x, y) => x.a.start - y.a.start);
  const last = pairs.at(-1);
  // 每一根都一模一樣：來源那時候已經換過去了，兩邊是同一個月份
  if (!last || pairs.every(({ a, b }) => same(a, b))) return undefined;
  const spread = last.b.close - last.a.close;
  return Number.isSafeInteger(spread) && Math.abs(spread) <= last.a.close * MAX_SPREAD ? spread : undefined;
}

export function futuresHistory(host: CommandHost, options: FuturesHistoryOptions): MinuteHistory {
  const now = options.systemNow ?? (() => Date.now() * 1000);
  const venueOf = (id: InstrumentId) => parseInstrumentId(id).venue;
  const ruleOf = (id: InstrumentId): SettlementRule | undefined => kindRules(venueOf(id), 'future')?.settlement;
  const coversOf = (id: InstrumentId) => (year: number) => options.calendar.coversYear(venueOf(id), year);
  const daysOf = (id: InstrumentId) => options.calendar.days(venueOf(id));
  const dayListOf = (bars: readonly Bar[]): TradingDay[] => [...new Set(bars.map((b) => b.tradingDay))].sort();

  const loadRolls = async (): Promise<StoredRolls> => parseRolls(await host.storage.getMarketMeta(ROLLS_META));
  const saveRolls = (rolls: StoredRolls) => host.storage.setMarketMeta(ROLLS_META, JSON.stringify(rolls));
  /** 這一輪有新的價差。 */
  let rolled = false;

  /** 這一段裡的結算日（days 是有資料的交易日）：表有的年份照行事曆，沒有的照有沒有日盤。 */
  const settlementsIn = (instrument: InstrumentId, start: TradingDay, days: readonly TradingDay[]): { settled: TradingDay; known: boolean; open: Micros; close: Micros }[] => {
    const rule = ruleOf(instrument);
    if (!rule || !days.length) return [];
    const market = daysOf(instrument);
    const covers = coversOf(instrument);
    const real = new Set(days);
    const out = [];
    for (let month = days[0]!.slice(0, 7); month <= days.at(-1)!.slice(0, 7); month = addDays(`${month}-28`, 4).slice(0, 7)) {
      const known = covers(Number(month.slice(0, 4)));
      // 表沒有的年份：原定的那天在這一段之前的，不知道中間休了幾天，往前的那一段（連著再查一次）會看到。
      if (!known && plannedSettlement(rule, month) < start) continue;
      const settled = settlementDay(rule, month, known ? market.isOpen : (d) => real.has(d));
      if (settled === undefined || !real.has(settled)) continue;
      out.push({ settled, known, open: market.sessions(settled).find((s) => s.opensOn === settled)!.start, close: localToMicros(venueOf(instrument), settled, 0, clockMinutes(rule.close)) });
    }
    return out;
  };

  /** 結算日到期的月份收盤（rule.close）之後的不要：是接著給的新的月份。 */
  const untilClose = (instrument: InstrumentId, start: TradingDay, bars: readonly Bar[]): Bar[] => {
    const closes = new Map(settlementsIn(instrument, start, dayListOf(bars)).map(({ settled, close }) => [settled, close]));
    return bars.filter((b) => b.start < (closes.get(b.tradingDay) ?? Infinity));
  };

  /**
   * 結算日來源可能整天都換成新的月份了：拿核心收到的比，收盤前 💡 CHECK_MINUTES 分鐘裡同一分鐘的收盤大多不一樣、而且都差在同一邊，
   * 就是換過去了，那一天用核心的，不蓋掉（核心只收到一段的話，那天的日 K 也只有那一段）。
   */
  const trustSettlements = async (instrument: InstrumentId, start: TradingDay, bars: readonly Bar[], keepFrom: TradingDay): Promise<Bar[]> => {
    let out = untilClose(instrument, start, bars);
    for (const { settled, open, close } of settlementsIn(instrument, start, dayListOf(bars))) {
      if (settled < keepFrom) continue;
      const mine = (await host.storage.readBars({ instrument, interval: '1m', from: daysOf(instrument).startsAt(settled), to: close })).bars.filter((b) => b.source === 'core' && b.tradingDay === settled);
      const closeAt = new Map(mine.filter((b) => b.start >= Math.max(open, close - CHECK_MINUTES * MICROS_PER_MINUTE)).map((b) => [b.start, b.close]));
      const both = out.filter((b) => b.tradingDay === settled && closeAt.has(b.start));
      const higher = both.filter((b) => b.close > closeAt.get(b.start)!).length;
      const lower = both.filter((b) => b.close < closeAt.get(b.start)!).length;
      if (both.length < MIN_CHECKED || (higher && lower) || (higher + lower) * 2 <= both.length) continue;
      host.log.warn('futures-history.already-rolled', { settled, checked: both.length, moved: higher + lower, bars: mine.length });
      out = [...out.filter((b) => b.tradingDay !== settled), ...mine];
    }
    return out;
  };

  /** 記下這一段的結算日舊的月份收盤前最後幾分鐘，與（表沒有的年份）下一個交易日。 */
  const noteSettlements = async (instrument: InstrumentId, start: TradingDay, bars: readonly Bar[], days: readonly TradingDay[]): Promise<void> => {
    const rolls = await loadRolls();
    const mine = (rolls[instrument] ??= {});
    let changed = false;
    for (const { settled, known, open, close } of settlementsIn(instrument, start, days)) {
      if (mine[settled]?.spread !== undefined) continue;
      const from = Math.max(open, close - SAMPLES * MICROS_PER_MINUTE);
      const old = bars.filter((b) => b.tradingDay === settled && b.start >= from && b.start < close).sort((a, b) => a.start - b.start).map(sampleOf);
      if (!old.length) continue;
      const next = known ? undefined : days.find((d) => d > settled) ?? mine[settled]?.day;
      mine[settled] = { ...mine[settled], old, ...(next === undefined ? {} : { day: next }) };
      changed = true;
    }
    if (changed) await saveRolls(rolls);
  };

  /** 這個晚上查次月失敗的是哪幾次換月，照順序。 */
  let failures: { night: string; list: string[] } = { night: '', list: [] };
  /** 還沒有價差的換月：查次月連續那一天的 1 分 K 來比，由新到舊；這個晚上失敗過的排最後，不擋住其他的。 */
  const fillSpreads = async (ask: AskMinutes): Promise<string | undefined> => {
    const night = nightOf(now());
    if (failures.night !== night) failures = { night, list: [] };
    const rolls = await loadRolls();
    let failed: string | undefined;
    for (const { instrument, next } of options.continuous) {
      const mine: Record<TradingDay, StoredRoll> = rolls[instrument] ?? {};
      const hasFailed = (settled: TradingDay) => failures.list.includes(`${instrument}|${settled}`);
      for (const settled of Object.keys(mine).sort((a, b) => Number(hasFailed(a)) - Number(hasFailed(b)) || (a < b ? 1 : -1))) {
        const roll = mine[settled]!;
        if (roll.spread !== undefined || !roll.old?.length || (roll.tries ?? 0) >= TRIES || roll.night === night) continue;
        if (failures.list.length >= FAILURES) return failed;
        const got = await ask(next, settled, settled, false);
        if ('stop' in got) {
          if (got.stop !== 'sourceFailed') return got.stop;
          // 斷線或只有這一天查不到：不算試過，10 分鐘後的下一輪再做
          failures.list.push(`${instrument}|${settled}`);
          failed = got.stop;
          break;
        }
        const spread = spreadOf(roll.old, got.bars);
        if (spread === undefined) {
          mine[settled] = { ...roll, tries: (roll.tries ?? 0) + 1, night };
          host.log.warn('futures-history.no-spread', { settled, tries: mine[settled]!.tries, bars: got.bars.length });
        } else {
          mine[settled] = { ...(roll.day === undefined ? {} : { day: roll.day }), spread };
          rolled = true;
        }
        await saveRolls(rolls);
      }
    }
    return failed;
  };

  /**
   * 最近一年：整個交易日從資料庫讀回來（來源的加核心自己合成、來源沒有的那幾分鐘）合日 K，來源少了頭尾也補得到；讀不完整就用來源給的。
   */
  const withStored = async (instrument: InstrumentId, recent: readonly Bar[]): Promise<readonly Bar[]> => {
    if (!recent.length) return recent;
    const days = new Set(recent.map((b) => b.tradingDay));
    const market = daysOf(instrument);
    // 表沒有的年份，那天的夜盤可能在假日前一晚：從手上最早的那一根與那天的第一段開盤，取早的
    const from = Math.min(...recent.map((b) => b.start), ...[...days].map((d) => market.startsAt(d)));
    const to = Math.max(...recent.map((b) => b.start + 1), ...[...days].map((d) => market.sessions(d).at(-1)!.lateEnd));
    const read = await host.storage.readBars({ instrument, interval: '1m', from, to });
    if (read.truncated || read.cancelled) return recent;
    const source = recent[0]!.source;
    return read.bars.filter((b) => days.has(b.tradingDay)).map((b) => ({ ...b, source }));
  };

  /** 有日盤 K 棒的那幾天的：只有夜盤的還沒收完、或來源當天少了日盤，日 K 先不寫、下一次再查。 */
  const wholeDays = (instrument: InstrumentId, bars: readonly Bar[]): Bar[] => {
    const market = daysOf(instrument);
    const opens = new Map(dayListOf(bars).map((d) => [d, market.sessions(d).find((s) => s.opensOn === d)?.start ?? Infinity]));
    const whole = new Set(bars.filter((b) => b.start >= opens.get(b.tradingDay)!).map((b) => b.tradingDay));
    return bars.filter((b) => whole.has(b.tradingDay));
  };

  /** 這一天收盤前最後幾分鐘有 K 棒：沒有的話來源還沒更新完。 */
  const hasClose = (instrument: InstrumentId, start: TradingDay, bars: readonly Bar[], day: TradingDay): boolean => {
    const close = settlementsIn(instrument, start, [day]).find((s) => s.settled === day)?.close ?? daysOf(instrument).sessions(day).at(-1)!.end;
    return bars.some((b) => b.tradingDay === day && b.start >= close - SAMPLES * MICROS_PER_MINUTE);
  };

  /** 換月的核對：每一次換月前後兩根日 K 的跳空，調平之後有沒有變小（只回個數與日期）。 */
  const checkRolls = async (instrument: InstrumentId) => {
    const rule = ruleOf(instrument);
    if (!rule) return undefined;
    const market = daysOf(instrument);
    const list = continuousRolls((await loadRolls())[instrument] ?? {}, rule, market, coversOf(instrument), now());
    const daily = (await host.storage.readBars({ instrument, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER })).bars;
    const at = new Map(daily.map((b, i) => [b.tradingDay, i]));
    const checked = list.flatMap(({ tradingDay, spread }) => {
      const i = at.get(tradingDay);
      if (!i) return [];
      const gap = daily[i]!.open - daily[i - 1]!.close;
      return [{ tradingDay, known: spread !== null, smaller: spread === null ? undefined : Math.abs(gap - spread) <= Math.abs(gap) }];
    });
    const known = checked.filter((r) => r.known);
    return {
      bars: daily.length, rolls: checked.length, missing: checked.filter((r) => !r.known).map((r) => r.tradingDay),
      smaller: known.filter((r) => r.smaller).length, larger: known.filter((r) => !r.smaller).length, latest: checked.at(-1) ?? null,
    };
  };

  return minuteHistory(host, {
    name: 'futures-history', stateMeta: 'futures.history', autoSetting: 'futures.history.auto', none: 'noFutures', mayStayUnlisted: true, haltOnEmpty: false,
    chunkDays: FUTURES_CHUNK_DAYS, dayBytes: DAY_BYTES, overlap: true,
    instruments: () => {
      const listed = new Set(host.core.instrumentList().map((i) => i.instrument));
      return options.continuous.map((p) => p.instrument).filter((id) => listed.has(id));
    },
    async store(source, { instrument, start, keepFrom }) {
      const bars = await trustSettlements(instrument, start, placeNights(source, daysOf(instrument), coversOf(instrument)), keepFrom);
      const recent = bars.filter((b) => b.tradingDay >= keepFrom);
      // 換過去的那一天用核心的：已經在資料庫裡，不用再寫
      const fresh = recent.filter((b) => b.source !== 'core');
      const minute = fresh.length ? (await host.storage.importMinuteBars(fresh, { replaceCore: true })).written : 0;
      const older = bars.filter((b) => b.tradingDay < keepFrom);
      const whole = wholeDays(instrument, untilClose(instrument, start, [...older, ...await withStored(instrument, recent)]));
      const daily = (await host.storage.importDailyBars(dailyFromMinutes(whole))).written;
      const days = dayListOf(whole);
      await noteSettlements(instrument, start, whole, days);
      // 最後一天還沒有收盤前那幾分鐘：下一個晚上再查一次
      const last = days.at(-1);
      return { days: last !== undefined && !hasClose(instrument, start, whole, last) ? days.slice(0, -1) : days, daily, minute };
    },
    extra: fillSpreads,
    finished({ daily, minute }) {
      if (!daily && !minute && !rolled) return;
      rolled = false;
      // 開著的裝置重拿歷史 K 與換月的價差
      const markets = new Set(options.continuous.map((p) => marketOf(venueOf(p.instrument)).rules.id));
      for (const market of markets) host.core.historyChanged(market);
    },
    async status() {
      const out: Record<string, unknown> = {};
      for (const { instrument } of options.continuous) out[instrument] = await checkRolls(instrument);
      return { rolls: out };
    },
    reset: () => host.storage.setMarketMeta(ROLLS_META, undefined),
  }, options);
}
