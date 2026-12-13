// 自選股（docs/tasks/skeleton.md 3b 第 3 點）：正本在伺服器的 userdata.sqlite，讀寫都經過儲存的背景執行緒。
// - 裝置用指令改（第 4 段經過 WebSocket）：每個指令帶 op_id，收過的照原本的結果回；改好之後推給所有連著的裝置（onChange）。
// - 整份清單用 get()（第 4 段的 GET /api/watchlist）；重連時裝置一律重新拿一份。
// - 即時名額（docs/tasks/watchlist-editing.md 3.3）：清單或「哪幾條連線正在看哪幾組」變了，就照順序排好告訴訂閱的那一邊：
//   第 0 層是任何一條連線正在看的群組，第 1 層是設成一直即時的，第 2 層是自動的（照群組的順序）；設成只要快照的群組不排
//   （有人在看也一樣）。同一檔在好幾組時算最前面的那一層。正在看的個股與到價提醒在訂閱那一邊排在自選股前面（不變）。
import type { InstrumentId, Micros } from '@istock/model';
import { WATCHLIST_STREAM_LIMIT } from '@istock/model';
import type { Storage } from '../storage/storage.ts';
import type { CommandEnvelope, CommandResult, Watchlist, WatchlistChange } from '../storage/userdata-db.ts';
import { isValidId, isValidInstrument, LIMITS } from '../storage/userdata-db.ts';
import type { Logger } from './log.ts';

export interface WatchlistService {
  /** 讀一次清單、告訴訂閱的那一邊（啟動時）。 */
  load(): Promise<Watchlist>;
  get(): Promise<Watchlist>;
  apply(envelope: CommandEnvelope): Promise<CommandResult>;
  /** 推給連著的裝置（第 4 段接上 WebSocket）。回傳取消的函式。 */
  onChange(listener: (change: WatchlistChange) => void): () => void;
  /** 要即時的那幾檔，照名額的優先順序（只要快照的群組不在裡面）。 */
  instruments(): InstrumentId[];
  /** 這條連線正在看的群組（整份換掉；空的就是沒在看）。不認得的 id 照記，清單裡有了才算。 */
  setViewing(viewer: string, groupIds: readonly string[], instruments?: readonly InstrumentId[]): void;
  /** 連線斷了：當成沒在看。 */
  removeViewer(viewer: string): void;
  /** 每一組有幾檔現在不是即時（mode 給每一檔向來源訂閱的狀態）；只要快照的組不列。 */
  notRealtime(mode: (id: InstrumentId) => 'realtime' | 'snapshot' | undefined): Record<string, number>;
  /**
   * 設成一直即時的群組加起來幾檔（同一檔算一次）、比名額多幾檔。room 是自選股分得到的名額；
   * covered 的那幾檔已經由比自選股優先的用途（正在看的個股、到價提醒）訂了成交，不再多佔名額。
   */
  alwaysOver(covered: (id: InstrumentId) => boolean, room: number): { count: number; over: number };
}

export interface WatchlistOptions {
  storage: Pick<Storage, 'getWatchlist' | 'applyWatchlist'>;
  systemNow: () => Micros;
  /** 要即時的那幾檔變了：照優先順序，tiers[i] 是 instruments[i] 的層（0 正在看、1 一直即時、2 自動）。 */
  onInstruments(instruments: InstrumentId[], tiers: number[]): void;
  /** 從儲存拿到新的清單了（群組的股票、即時設定可能變了）。 */
  onRefreshed?(): void;
  log?: Logger | undefined;
}

export const TIER = { viewing: 0, always: 1, auto: 2 } as const;

/**
 * 照 3.3 排：正在看的群組（照群組的順序）、一直即時的、自動的；只要快照的不排。同一檔只留最前面的那一次。
 * viewingItems：正在看的自動群組的股票（第 5 段，裝置給的），和正在看的群組同一層、排在它們後面。
 */
export function liveOrder(watchlist: Watchlist, viewing: ReadonlySet<string>, viewingItems: readonly InstrumentId[] = []): { instruments: InstrumentId[]; tiers: number[] } {
  const instruments: InstrumentId[] = [];
  const tiers: number[] = [];
  const seen = new Set<InstrumentId>();
  const take = (tier: number, pick: (g: Watchlist['groups'][number]) => boolean) => {
    for (const group of watchlist.groups) {
      if (group.live === 'snapshot' || !pick(group)) continue;
      for (const id of group.items) {
        if (seen.has(id)) continue;
        seen.add(id);
        instruments.push(id);
        tiers.push(tier);
      }
    }
  };
  take(TIER.viewing, (g) => viewing.has(g.id));
  for (const id of viewingItems) {
    if (seen.has(id)) continue;
    seen.add(id);
    instruments.push(id);
    tiers.push(TIER.viewing);
  }
  take(TIER.always, (g) => g.live === 'always');
  take(TIER.auto, () => true);
  return { instruments, tiers };
}

export function createWatchlistService(options: WatchlistOptions): WatchlistService {
  const listeners = new Set<(change: WatchlistChange) => void>();
  let current: { instruments: InstrumentId[]; tiers: number[] } = { instruments: [], tiers: [] };
  /** 最近一次從儲存拿到的清單（正在看的群組變了時，不用再問儲存就能重排）。 */
  let latest: Watchlist | undefined;
  /** 連線 → 正在看的群組，與正在看的自動群組的股票（第 5 段）。 */
  const viewers = new Map<string, { groups: Set<string>; items: InstrumentId[] }>();

  const viewingGroups = () => {
    const out = new Set<string>();
    for (const v of viewers.values()) for (const id of v.groups) out.add(id);
    return out;
  };
  const viewingItems = () => {
    const out = new Set<InstrumentId>();
    for (const v of viewers.values()) for (const id of v.items) out.add(id);
    return [...out];
  };

  /** 照現在的清單與正在看的群組重排；和上一次不一樣才告訴訂閱的那一邊。 */
  const reorder = () => {
    if (!latest) return;
    const next = liveOrder(latest, viewingGroups(), viewingItems());
    const same = next.instruments.length === current.instruments.length
      && next.instruments.every((x, i) => x === current.instruments[i] && next.tiers[i] === current.tiers[i]);
    if (same) return;
    current = next;
    options.onInstruments([...next.instruments], [...next.tiers]);
  };

  const refresh = async () => {
    const watchlist = await options.storage.getWatchlist();
    latest = watchlist;
    reorder();
    options.onRefreshed?.();
    return watchlist;
  };

  return {
    load: refresh,
    get: () => options.storage.getWatchlist(),
    async apply(envelope) {
      const { applied, change } = await options.storage.applyWatchlist(envelope, options.systemNow());
      if (!applied.result.ok) {
        options.log?.info('watchlist.rejected', { code: applied.result.code, repeated: applied.repeated });
        return applied.result;
      }
      if (change) {
        for (const listener of listeners) {
          try { listener(change); } catch (error) { options.log?.error('watchlist.listener-failed', error); }
        }
        // 備註的指令（第 4 段）：群組與股票不會變，不用重拿清單、重排名額（備註一樣、什麼都沒改的也是；獨立查核第 1 輪 7）
        if (envelope.command?.op !== 'setNote') await refresh();
      }
      return applied.result;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    instruments: () => [...current.instruments],
    setViewing(viewer, groupIds, instruments = []) {
      // 群組 id、代碼的格式不對的略過；最多看清單的上限那麼多組、WATCHLIST_STREAM_LIMIT 檔（裝置送來的，不信任）
      const set = new Set(groupIds.filter((id) => isValidId(id)).slice(0, LIMITS.groups));
      const items = [...new Set(instruments.filter((id) => isValidInstrument(id)))].slice(0, WATCHLIST_STREAM_LIMIT);
      if (set.size || items.length) viewers.set(viewer, { groups: set, items }); else viewers.delete(viewer);
      reorder();
    },
    removeViewer(viewer) {
      if (viewers.delete(viewer)) reorder();
    },
    notRealtime(mode) {
      const out: Record<string, number> = {};
      for (const group of latest?.groups ?? []) {
        if (group.live === 'snapshot') continue;
        out[group.id] = group.items.reduce((n, id) => n + (mode(id) === 'realtime' ? 0 : 1), 0);
      }
      return out;
    },
    alwaysOver(covered, room) {
      const ids = new Set<InstrumentId>();
      for (const group of latest?.groups ?? []) if (group.live === 'always') for (const id of group.items) ids.add(id);
      let need = 0;
      for (const id of ids) if (!covered(id)) need++;
      return { count: ids.size, over: Math.max(0, need - room) };
    },
  };
}
