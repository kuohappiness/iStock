// 使用者畫的線（docs/tasks/drawing.md 第 2 段、docs/plans/drawing.md 第 7 節）：正本在 userdata.sqlite，讀寫都經過儲存的背景執行緒。
// - 裝置連上、重新連上時用 GET /api/drawings 拿全部的線（1,000 條約一兩百 KB），之後只收變動。
// - 改線用 WebSocket 的 drawing.command（帶 op_id，重送不做兩次）；改好推給所有連著的裝置（onChange，改的那一台也收到）。
// - 刪除保留 30 天：GET /api/drawings/deleted 是最近刪除的線；每日整理（purge：啟動、換日時）清掉超過的。
// - log 只記拒絕的原因代碼與清掉幾條：線的文字、在哪幾檔畫了線都不寫（docs/tasks/drawing.md 3.2）。
import type { DeletedDrawingsResponse, DrawingChange, DrawingResult, DrawingsResponse, Micros } from '@istock/model';
import type { Storage } from '../storage/storage.ts';
import type { DrawingEnvelope } from '../storage/drawings-db.ts';
import type { Logger } from './log.ts';

export interface DrawingService {
  get(): Promise<DrawingsResponse>;
  deleted(): Promise<DeletedDrawingsResponse>;
  apply(envelope: DrawingEnvelope): Promise<DrawingResult>;
  /** 每日整理：清掉刪除超過 30 天的線，回傳清了幾條。 */
  purge(): Promise<number>;
  onChange(listener: (change: DrawingChange) => void): () => void;
}

export interface DrawingServiceOptions {
  storage: Pick<Storage, 'drawings' | 'deletedDrawings' | 'applyDrawing' | 'purgeDrawings'>;
  /** 系統時鐘（epoch 微秒）：刪除的時間、保留 30 天都照這個算。 */
  systemNow: () => Micros;
  log?: Logger | undefined;
}

export function createDrawingService(options: DrawingServiceOptions): DrawingService {
  const { storage, log } = options;
  const listeners = new Set<(change: DrawingChange) => void>();
  return {
    get: () => storage.drawings(),
    deleted: () => storage.deletedDrawings(options.systemNow()),
    async apply(envelope) {
      // 送到背景執行緒之前不 await：同一條連線先後送來的指令照順序做（離線時排隊的，連上後一起送）
      const { result, repeated, change } = await storage.applyDrawing(envelope, options.systemNow());
      if (!result.ok) {
        log?.info('drawings.rejected', { code: result.code, check: result.check, repeated });
        return result;
      }
      if (change) {
        for (const listener of listeners) {
          try { listener(change); } catch (error) { log?.error('drawings.listener-failed', error); }
        }
      }
      return result;
    },
    async purge() {
      const purged = await storage.purgeDrawings(options.systemNow());
      if (purged) log?.info('drawings.purged', { count: purged });
      return purged;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
