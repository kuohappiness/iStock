// 自選股（docs/tasks/skeleton.md 3b 第 3 點）：正本在伺服器的 userdata.sqlite，讀寫都經過儲存的背景執行緒。
// - 裝置用指令改（第 4 段經過 WebSocket）：每個指令帶 op_id，收過的照原本的結果回；改好之後推給所有連著的裝置（onChange）。
// - 整份清單用 get()（第 4 段的 GET /api/watchlist）；重連時裝置一律重新拿一份。
// - 清單變了就告訴訂閱的那一邊：自選股的每一列都要訂成交（照所有群組接起來的順序，額度不夠時同樣久的照這個順序）。
import type { InstrumentId, Micros } from '@istock/model';
import type { Storage } from '../storage/storage.ts';
import type { CommandEnvelope, CommandResult, Watchlist, WatchlistChange } from '../storage/userdata-db.ts';
import type { Logger } from './log.ts';

export interface WatchlistService {
  /** 讀一次清單、告訴訂閱的那一邊（啟動時）。 */
  load(): Promise<Watchlist>;
  get(): Promise<Watchlist>;
  apply(envelope: CommandEnvelope): Promise<CommandResult>;
  /** 推給連著的裝置（第 4 段接上 WebSocket）。回傳取消的函式。 */
  onChange(listener: (change: WatchlistChange) => void): () => void;
  /** 所有群組接起來、不重複的商品（照順序）。 */
  instruments(): InstrumentId[];
}

export interface WatchlistOptions {
  storage: Pick<Storage, 'getWatchlist' | 'applyWatchlist'>;
  systemNow: () => Micros;
  /** 清單裡的商品變了。 */
  onInstruments(instruments: InstrumentId[]): void;
  log?: Logger | undefined;
}

const flatten = (watchlist: Watchlist): InstrumentId[] => [...new Set(watchlist.groups.flatMap((g) => g.items))];

export function createWatchlistService(options: WatchlistOptions): WatchlistService {
  const listeners = new Set<(change: WatchlistChange) => void>();
  let current: InstrumentId[] = [];

  const refresh = async () => {
    const watchlist = await options.storage.getWatchlist();
    const next = flatten(watchlist);
    if (next.length !== current.length || next.some((x, i) => x !== current[i])) {
      current = next;
      options.onInstruments(next);
    }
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
        await refresh();
      }
      return applied.result;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    instruments: () => [...current],
  };
}
