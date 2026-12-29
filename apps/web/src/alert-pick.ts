// 到價提示要跳哪幾則（手機 alert-toast.ts、電腦 alert-desk.ts 共用）：純計算、不碰 DOM，Node 的測試載得了。
import type { AlertAccess, AlertEvent } from '@istock/sdk';

/** 比上次看到的最大編號新的觸發，舊的在前（只算觸發，不算判斷不了、沒補查到）。 */
export function newTriggers(events: readonly AlertEvent[], after: number): AlertEvent[] {
  return events.filter((e) => e.kind === 'trigger' && e.id > after && e.instrument).sort((a, b) => a.id - b.id);
}

/** 盯著提醒的紀錄，有新的觸發就叫（舊的在前）。第一次拿到清單時就有的不算：開 App 之前觸發的不跳，看數字就好。 */
export function watchTriggers(alerts: Pick<AlertAccess, 'events' | 'state' | 'onChange'>, onNew: (events: AlertEvent[]) => void): () => void {
  let last: number | undefined;
  const check = () => {
    if (alerts.state() !== 'ready') return;
    const events = alerts.events();
    const after = last;
    last = events.reduce((m, e) => Math.max(m, e.id), after ?? 0);
    if (after === undefined) return;
    const fresh = newTriggers(events, after);
    if (fresh.length) onNew(fresh);
  };
  const off = alerts.onChange(check);
  check();
  return off;
}
