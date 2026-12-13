// ☆ 加入自選股的規則（docs/tasks/watchlist-editing.md 第 3 段）：自選股模組交給個股頁、報價面板放的小元件（star.ts）只叫這裡，
// 放它的面板不認得這些規則（WL-3-3）。手機與電腦共用（3.1「一套核心、兩層操作」）。
// - 還沒在任何一組（☆ 空心）：點一下加進目前看的群組（沒有群組時主程式先建一個），跳出「已加入〈群組〉・改群組」。
// - 已經在某一組（☆ 實心）：點了打開群組清單，不改任何一組（不會手滑移除）。
// - 改群組：先加進新的那一組，成功了才從原本那一組拿掉（中途失敗時兩組都有，不會不見）。
// 自動群組（第 5 段）做好之後：目前看的是自動群組時直接打開清單，清單也不列自動群組。
// 這個檔在 Node 也要載得了：不碰 DOM。
import type { InstrumentId, WatchlistAccess, WatchlistResult } from '@istock/sdk';

/** 💡 「已加入〈群組〉・改群組」留多久（毫秒；✅ 使用者 2026-12-12 定 4 秒）。 */
export const ADDED_TOAST_MS = 4000;

/** 這一檔在哪幾組（畫面上看得到的：等著移除、還藏著的不算），照群組的順序。 */
export function groupsWith(access: WatchlistAccess, id: InstrumentId): string[] {
  return access.groups().filter((g) => g.items.includes(id)).map((g) => g.id);
}

export type StarClick =
  | { kind: 'added'; groupId: string; name: string }
  | { kind: 'open' }
  | { kind: 'failed'; reason: string | undefined };

/** 點 ☆：空心的加進目前的群組，實心的回 open（打開清單，什麼都不送）。 */
export async function clickStar(access: WatchlistAccess, id: InstrumentId): Promise<StarClick> {
  if (groupsWith(access, id).length) return { kind: 'open' };
  const current = access.current();
  const r = await access.add(current, id);
  // 另一台剛加進同一組、變動還沒推到這台：當成已經加過，打開清單
  if (!r.ok) return r.reason === 'duplicate' ? { kind: 'open' } : { kind: 'failed', reason: r.reason };
  // 沒有群組時主程式先建了一個：伺服器先推變動、再回結果，這時清單裡已經有了
  const groupId = current ?? groupsWith(access, id)[0];
  const group = access.groups().find((g) => g.id === groupId);
  return { kind: 'added', groupId: groupId ?? '', name: group?.name ?? '自選股' };
}

/** 提示上的「改群組」：放到 to 那一組、從 from 拿掉。先加、成功了才拿掉；已經在 to 的不算失敗。 */
export async function changeGroup(access: WatchlistAccess, id: InstrumentId, from: string, to: string): Promise<WatchlistResult> {
  if (from === to) return { ok: true };
  const added = await access.add(to, id);
  if (!added.ok && added.reason !== 'duplicate') return added;
  // 已經不在原本那一組（另一台拿掉了）：不用再拿
  if (!access.groups().find((g) => g.id === from)?.items.includes(id)) return { ok: true };
  return access.remove(from, id);
}

/** 清單上勾或取消一組。已經是那個狀態的當成做好了。 */
export async function setInGroup(access: WatchlistAccess, id: InstrumentId, groupId: string, on: boolean): Promise<WatchlistResult> {
  const now = access.groups().find((g) => g.id === groupId)?.items.includes(id) ?? false;
  if (now === on) return { ok: true };
  if (on) {
    const r = await access.add(groupId, id);
    return r.ok || r.reason === 'duplicate' ? { ok: true } : r;
  }
  return access.remove(groupId, id);
}

/** 新增一個群組並把這一檔放進去。 */
export async function addToNewGroup(access: WatchlistAccess, id: InstrumentId, name: string): Promise<WatchlistResult & { groupId?: string }> {
  const created = await access.createGroup(name);
  if (!created.ok || !created.groupId) return created;
  const r = await access.add(created.groupId, id);
  return r.ok || r.reason === 'duplicate' ? { ok: true, groupId: created.groupId } : r;
}
