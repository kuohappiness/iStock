// 一天有好幾段的市場，日 K 由當天的 1 分 K 合（docs/tasks/taifex-futures.md 第 2 段）：來源收盤後的快照可能只含日盤，不能當整天的。
// 1 分 K 從資料庫讀（重開之前收的也在），齊了才合：market-day.ts 收盤後等缺口補完、寫進去之後才叫這裡。
import { localToMicros, parseInstrumentId } from '@istock/model';
import type { Bar, Micros, TradingDay } from '@istock/model';

/** 這一根 1 分 K 在不在這幾段時段裡：收盤那一刻開始的不算。 */
export const inSessions = (start: Micros, sessions: readonly { start: Micros; end: Micros }[]): boolean => sessions.some((s) => start >= s.start && start < s.end);

/**
 * 這一天的 1 分 K（照時間排）合成一根日 K。只算落在 sessions（這一天算進日 K 的每一段；美股只有正規盤）裡的：取消臨時休市之後，那個交易日記著的可能還有不屬於它的。不用 @istock/model 的 mergeBars：它照市場規則的休市日分日子，不知道使用者標的臨時休市。
 * 別的交易日的不算；一根都沒有、或還有沒收完整的那幾分鐘，回 undefined。
 */
export function dailyFromMinutes(minutes: readonly Bar[], day: TradingDay, sessions: readonly { start: Micros; end: Micros }[]): Bar | undefined {
  const bars = minutes.filter((b) => b.interval === '1m' && b.tradingDay === day && inSessions(b.start, sessions));
  const first = bars[0];
  if (!first || bars.some((b) => b.incomplete)) return undefined;
  const out: Bar = {
    type: 'bar', v: 0, instrument: first.instrument, source: 'core', ts: Math.max(...bars.map((b) => b.ts)), interval: '1d',
    start: localToMicros(parseInstrumentId(first.instrument).venue, day), tradingDay: day,
    open: first.open, high: Math.max(...bars.map((b) => b.high)), low: Math.min(...bars.map((b) => b.low)), close: bars.at(-1)!.close,
    volume: bars.reduce((sum, b) => sum + b.volume, 0), final: true,
  };
  // 有一分鐘不知道成交金額，整天的就不知道。
  if (bars.every((b) => b.turnover !== undefined)) out.turnover = bars.reduce((sum, b) => sum + b.turnover!, 0);
  return out;
}
