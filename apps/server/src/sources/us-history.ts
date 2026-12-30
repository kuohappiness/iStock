// 美股的歷史 1 分 K 與日 K（docs/tasks/us-stocks.md 第 4 段）：有在看的那幾檔（自選股、設了提醒的、最近看過的），用永豐的歷史 1 分 K。
// 什麼時候查、進度、流量的上限和指數、台指期同一套（minute-history.ts）；這裡是美股不一樣的地方：
// - **排在台股當天的後面**：台股全市場、指數、台指期當天的都做完，才輪到美股最近收完的那天（只給一小份流量，超過的下一個晚上補）；
//   往前補舊的排在最後（history-jobs.ts）。都算在美股自己的帳上，只用到美股上限的一半，另一半留給晚上盤中斷線時補缺口（排程的 spareBytes）。
// - **最近收完的那天**照美股的行事曆：台北 14:30 時是美股的昨天，週末與美股休市時是再之前的那個交易日。
// - **1 分 K 四個時段都存**，伺服器自己合成的換成來源的（即時推播不含零股，夜盤的量會偏少，這裡補正）；**日 K 只合正規盤**。
// - 來源的歷史只有幾個月，更早的日 K 由 Tiingo 補；Tiingo 的日 K 不會被這裡蓋掉（storage 的 barRank）。
// 管理指令：us-history（進度，不印價格）、us-history-auto on|off、us-history-reset。
import { marketOf, parseInstrumentId } from '@istock/sdk';
import type { Bar, InstrumentId, MarketDays, Micros, TradingDay } from '@istock/sdk';
import { inSessions } from '../core/daily.ts';
import type { CommandHost } from '../server.ts';
import { dailyFromMinutes, minuteHistory, withStored } from './minute-history.ts';
import type { MinuteHistory, MinuteHistoryOptions } from './minute-history.ts';

/** 一次最多查幾天：永豐一次 30 天，轉接器會多查 end 的隔天，留一天才是一個請求。 */
export const US_CHUNK_DAYS = 29;
/** 💡 每晚往後的一檔最多查幾天；隔得更久的，中間的留給往前補。 */
export const US_RECENT_DAYS = 7;
/** 💡 每晚往後的全部加起來最多用每日預算的幾成（排在各市場補舊的前面，所以只給一小份）。 */
export const US_RECENT_SHARE = 0.05;
/** 一天四個時段最多 1,380 根，一根照全市場 1 分 K 的估計 250 位元組。 */
export const US_DAY_BYTES = 1380 * 250;

export interface UsHistoryOptions extends MinuteHistoryOptions {
  /** 美股的行事曆（含使用者標的臨時休市）。 */
  days: MarketDays;
}

/** 這個時刻最近一個四段都收完的交易日。 */
export function lastFinished(days: MarketDays, now: Micros): TradingDay {
  let day = days.current(now);
  while (days.sessions(day).at(-1)!.lateEnd > now) day = days.previous(day);
  return day;
}

/** 有在看的美股：查過商品資料的（每天換日時只留有人要的），自選股、提醒那些有人要的在前。 */
export function watchedUs(host: Pick<CommandHost, 'core'>): InstrumentId[] {
  const listed = new Set(host.core.instrumentList().map((i) => i.instrument).filter((id) => parseInstrumentId(id).venue === 'US'));
  return [...new Set([...host.core.subscriptions.demandedList().filter((id) => listed.has(id)), ...[...listed].sort()])];
}

/** 只留正規盤的 1 分 K。 */
export function regularOnly(days: MarketDays, bars: readonly Bar[]): Bar[] {
  const sessions = new Map([...new Set(bars.map((b) => b.tradingDay))].map((d) => [d, days.regular(d)]));
  return bars.filter((b) => inSessions(b.start, sessions.get(b.tradingDay)!));
}

export function usHistory(host: CommandHost, options: UsHistoryOptions): MinuteHistory {
  const { days } = options;
  const market = marketOf('US').rules.id;
  return minuteHistory(host, {
    name: 'us-history', stateMeta: 'us.history', autoSetting: 'us.history.auto', none: 'noUs', mayStayUnlisted: true, haltOnEmpty: false,
    chunkDays: US_CHUNK_DAYS, dayBytes: US_DAY_BYTES, extraDays: 1, market, stocks: { recentDays: US_RECENT_DAYS, recentShare: US_RECENT_SHARE },
    newest: (now) => lastFinished(days, now),
    instruments: () => watchedUs(host),
    async store(bars, { instrument, keepFrom }) {
      const recent = bars.filter((b) => b.tradingDay >= keepFrom);
      const minute = recent.length ? (await host.storage.importMinuteBars(recent, { replaceCore: true })).written : 0;
      const whole = [...bars.filter((b) => b.tradingDay < keepFrom), ...await withStored(host.storage, days, instrument, recent)];
      const daily = (await host.storage.importDailyBars(dailyFromMinutes(regularOnly(days, whole)))).written;
      return { days: [...new Set(bars.map((b) => b.tradingDay))].sort(), daily, minute };
    },
    // 開著的裝置重拿歷史 K
    finished({ daily, minute }) { if (daily || minute) host.core.historyChanged(market); },
  }, options);
}
