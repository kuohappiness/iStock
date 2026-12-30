// 收盤後自己向來源查歷史 1 分 K 的那幾件（永豐）：誰先誰後。一次只有一件在跑（流量的量測與預算不互相干擾），也不和 K 棒資料模組的匯出同時跑。
// 1. 大盤指數（index-history.ts）、台指期（futures-history.ts）：今晚還有事要做就先讓它們（一輪幾分鐘；不然全市場的那一輪用掉預算的
//    九成，它們只剩一點）。
// 2. 台股全市場 1 分 K（minute.ts）。
// 3. 美股（us-history.ts）：上面都做完了才輪到，流量用剩下的。
import type { AdapterResult, Bar, HistoryBarRequest, SourceUsage, Venue } from '@istock/sdk';
import type { AdminCommand } from '../admin/channel.ts';
import type { TradingCalendar } from '../core/calendar.ts';
import type { CommandHost } from '../server.ts';
import { futuresHistory } from './futures-history.ts';
import type { ContinuousPair } from './futures-history.ts';
import { indexHistory } from './index-history.ts';
import type { MinuteHistoryOptions } from './minute-history.ts';
import { minuteCollector } from './minute.ts';
import { usHistory } from './us-history.ts';

export interface HistoryJobsOptions extends Pick<MinuteHistoryOptions, 'systemNow' | 'setTimer' | 'clearTimer'> {
  /** 向來源查（不經過排程；排程由各自做）。 */
  historyBars(request: HistoryBarRequest): Promise<AdapterResult<Bar[]>>;
  usage(): Promise<AdapterResult<SourceUsage>>;
  /** K 棒資料模組正在匯出。 */
  exportBusy(): boolean;
  calendar: TradingCalendar;
  continuous: readonly ContinuousPair[];
  /** 台股以外一起跑的市場：沒有美股就不收美股的。 */
  otherVenues: readonly Venue[];
}

export function historyJobs(host: CommandHost, options: HistoryJobsOptions): { busy(): boolean; commands: Record<string, AdminCommand> } {
  const { exportBusy, calendar, continuous, otherVenues, usage, ...shared } = options;
  const minute = minuteCollector(host, {
    ...shared, usage, exportBusy,
    indexBusy: () => indexes.busy() || futures.busy() || usBusy(),
    indexFirst: () => indexes.wantsTurn() || futures.wantsTurn(),
  });
  const indexes = indexHistory(host, { ...shared, otherBusy: () => exportBusy() || minute.busy() || futures.busy() || usBusy() });
  const futures = futuresHistory(host, { ...shared, otherBusy: () => exportBusy() || minute.busy() || indexes.busy() || usBusy(), calendar, continuous });
  const us = otherVenues.includes('US') ? usHistory(host, {
    ...shared, days: calendar.days('US'),
    otherBusy: () => exportBusy() || minute.busy() || indexes.busy() || futures.busy() || indexes.wantsTurn() || futures.wantsTurn() || minute.waiting(),
  }) : undefined;
  const usBusy = () => us?.busy() ?? false;
  return {
    busy: () => minute.busy() || indexes.busy() || futures.busy() || usBusy(),
    commands: { ...minute.commands, ...indexes.commands, ...futures.commands, ...us?.commands },
  };
}
