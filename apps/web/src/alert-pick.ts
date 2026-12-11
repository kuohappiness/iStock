// 手機的到價提示要跳哪一則（alert-toast.ts 用）：純計算、不碰 DOM，Node 的測試載得了。
import type { AlertEvent } from '@istock/sdk';

/** 這次要不要跳提示：比上次看到的最大編號新的觸發裡最新的那一則（只算觸發，不算判斷不了、沒補查到）。 */
export function newTrigger(events: readonly AlertEvent[], after: number): AlertEvent | undefined {
  let best: AlertEvent | undefined;
  for (const e of events) if (e.kind === 'trigger' && e.id > after && e.instrument && (!best || e.id > best.id)) best = e;
  return best;
}
