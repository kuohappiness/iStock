// 正在看的那幾檔要怎麼訂（center.ts 的 setViewing、keepLive；大盤指數第 2 段）：viewing 是連動群組選的加上釘住的（頂端的加權），
// 選過又換走的移到 recent（最多 limit 檔，擠出去的退訂）；只是釘住、放掉的直接退，不進 recent。純計算，不碰連線。
import type { InstrumentId } from '@istock/sdk';

export interface ViewingPlan {
  viewing: InstrumentId[];
  recent: InstrumentId[];
  subscribeViewing: InstrumentId[];
  unsubscribeViewing: InstrumentId[];
  subscribeRecent: InstrumentId[];
  unsubscribeRecent: InstrumentId[];
}

/**
 * before：現在的 viewing 與 recent；selected：連動群組現在選的；selectedBefore：這次改之前選的；pinned：釘住的。
 * viewing 沒變時回 undefined（什麼都不送）。
 */
export function planViewing(before: { viewing: readonly InstrumentId[]; recent: readonly InstrumentId[] }, selected: readonly InstrumentId[], selectedBefore: readonly InstrumentId[], pinned: Iterable<InstrumentId>, limit: number): ViewingPlan | undefined {
  const viewing = [...new Set([...selected, ...pinned])];
  const removed = before.viewing.filter((id) => !viewing.includes(id));
  const added = viewing.filter((id) => !before.viewing.includes(id));
  if (!removed.length && !added.length) return undefined;
  const seen = removed.filter((id) => selectedBefore.includes(id));
  let recent = [...seen, ...before.recent.filter((id) => !seen.includes(id))].filter((id) => !viewing.includes(id));
  const dropped = recent.slice(limit);
  recent = recent.slice(0, limit);
  const unsubscribeRecent = [...new Set([...before.recent.filter((id) => !recent.includes(id)), ...dropped.filter((id) => before.recent.includes(id))])];
  return {
    viewing, recent,
    subscribeViewing: added, unsubscribeViewing: removed,
    subscribeRecent: recent.filter((id) => !before.recent.includes(id)), unsubscribeRecent,
  };
}
