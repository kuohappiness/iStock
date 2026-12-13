// 即時名額（docs/tasks/watchlist-editing.md 第 2 段）在自選股上看得到的部分：不是即時的列標「快照 10:30」，
// 群組設定寫這一組現在是不是都即時、一直即時的群組加起來超過名額幾檔。名額怎麼分在伺服器（core/watchlist.ts、subscriptions.ts），
// 這裡只看主程式給的 Quote.realtime、WatchlistAccess.quota() 與 notRealtime()。手機與電腦共用。
import { formatClock } from '@istock/sdk';
import type { GroupLive, InstrumentId, Quote, WatchlistGroupView } from '@istock/sdk';

/** 設定的三個選項（顯示的字）。 */
export const LIVE_LABELS: Readonly<Record<GroupLive, string>> = { auto: '自動', always: '一直即時', snapshot: '只要快照' };

/** 不是即時的那一列標的字：「快照 10:30」（快照的時間，沒有時間就只寫「快照」）；即時的、還不知道的、不在盤中的是空字串。 */
export function snapText(q: Quote | undefined): string {
  if (q?.realtime !== false) return '';
  return q.ts === undefined ? '快照' : `快照 ${formatClock(q.ts, q.instrument)}`;
}

/** 群組設定裡這一組的狀態：notRealtime 是伺服器算的「現在有幾檔不是即時」（不在盤中、不知道是 undefined）。 */
export function groupLiveStatus(group: WatchlistGroupView, notRealtime: number | undefined): string {
  if (group.live === 'snapshot') return '不佔即時名額';
  if (!group.items.length || notRealtime === undefined) return '';
  return notRealtime ? `${notRealtime} 檔不是即時` : '現在都即時';
}

/** 設成一直即時的群組加起來（同一檔只算一次）比名額多幾檔；沒超過或還不知道名額是 0。 */
export function alwaysOverflow(groups: readonly WatchlistGroupView[], quota: number | undefined): { count: number; over: number } {
  const ids = new Set<InstrumentId>();
  for (const g of groups) if (g.live === 'always') for (const id of g.items) ids.add(id);
  return { count: ids.size, over: quota === undefined ? 0 : Math.max(0, ids.size - quota) };
}
