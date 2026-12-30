// 收盤後自己向來源查歷史 1 分 K 的那幾件（永豐）：誰先誰後。一次只有一件在跑（流量的量測與預算不互相干擾），也不和 K 棒資料模組的匯出同時跑。
// 1. 當天的：大盤指數（index-history.ts）、台指期（futures-history.ts）、台股全市場 1 分 K（minute.ts）。
// 2. 美股最近收完的那天（us-history.ts）：只給一小份流量，超過的下一個晚上補。
// 3. 往前補舊的：指數、台指期（一個晚上各有上限），再來是全市場、美股；全部停在預算的九成，剩下的留給斷線時補缺口。
// 每一件自己每 10 分鐘看一次；還沒輪到就等下一次。前面的試過一次失敗（來源斷線）就不再擋住後面的。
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
    holdOlder: () => usTurn() || indexes.olderTurn() || futures.olderTurn(),
  });
  /** 指數、台指期補舊的，等台股當天的與美股最近的一天。 */
  const holdOlder = () => minute.todayTurn() || usTurn();
  const indexes = indexHistory(host, { ...shared, holdOlder, otherBusy: () => exportBusy() || minute.busy() || futures.busy() || usBusy() });
  const futures = futuresHistory(host, { ...shared, holdOlder, otherBusy: () => exportBusy() || minute.busy() || indexes.busy() || usBusy(), calendar, continuous });
  const us = otherVenues.includes('US') ? usHistory(host, {
    ...shared, days: calendar.days('US'),
    otherBusy: () => exportBusy() || minute.busy() || indexes.busy() || futures.busy() || indexes.wantsTurn() || futures.wantsTurn() || minute.todayTurn(),
    holdOlder: () => indexes.olderTurn() || futures.olderTurn() || minute.waiting(),
  }) : undefined;
  const usBusy = () => us?.busy() ?? false;
  const usTurn = () => us?.wantsTurn() ?? false;
  return {
    busy: () => minute.busy() || indexes.busy() || futures.busy() || usBusy(),
    commands: { ...minute.commands, ...indexes.commands, ...futures.commands, ...us?.commands },
  };
}
