// 指數的歷史 K（docs/tasks/market-index.md 第 3 段）：加權、櫃買沒有交易所的日 K，也不在全市場 1 分 K 的收集裡（那邊照交易所日 K 的量挑要補的天），
// 所以這裡另外向來源查指數的 1 分 K，合成每一天的日 K。什麼時候查、進度、流量的上限見 minute-history.ts。
// - 每一天的 1 分 K 合成那一天的日 K 寫進去：蓋掉核心收盤後寫的那一根（source core），不蓋交易所的（storage 的 barRank）。
//   1 分 K 只寫最近一年的，更早的只寫日 K；指數的 1 分 K 不進 K 棒資料模組的匯出（沒有官方日 K 可以對）。
// - 一檔一年約 1,700 萬位元組；兩檔七年約兩、三個晚上。
// 管理指令：index-history、index-history-auto on|off、index-history-reset（例如來源暫時回空讓最早的那天判斷錯了）。
import type { CommandHost } from '../server.ts';
import { DEFAULT_DAY_BYTES } from './minute.ts';
import { dailyFromMinutes, minuteHistory } from './minute-history.ts';
import type { MinuteHistory, MinuteHistoryOptions } from './minute-history.ts';

export { dailyFromMinutes, NIGHT_BYTES } from './minute-history.ts';

/** 一次最多查幾天（永豐的歷史 K 上限，adapters/sinopac 的 KBARS_MAX_DAYS）。 */
export const CHUNK_DAYS = 30;

export function indexHistory(host: CommandHost, options: MinuteHistoryOptions): MinuteHistory {
  return minuteHistory(host, {
    name: 'index-history', stateMeta: 'index.history', autoSetting: 'index.history.auto', none: 'noIndexes', haltOnEmpty: true, chunkDays: CHUNK_DAYS,
    // 一天照全市場 1 分 K 還沒量過時的估計
    dayBytes: DEFAULT_DAY_BYTES,
    instruments: () => host.core.instrumentList().filter((i) => i.kind === 'index').map((i) => i.instrument).sort(),
    async store(bars, { keepFrom }) {
      const recent = bars.filter((b) => b.tradingDay >= keepFrom);
      const minute = recent.length ? (await host.storage.importMinuteBars(recent, { replaceCore: true })).written : 0;
      const daily = (await host.storage.importDailyBars(dailyFromMinutes(bars))).written;
      return { days: [...new Set(bars.map((b) => b.tradingDay))].sort(), daily, minute };
    },
  }, options);
}
