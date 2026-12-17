// 裝置上的 IndexedDB（docs/tasks/skeleton.md 5a 第 2 點）：存日 K 與那一檔的除權息事件。
// - 存哪幾檔：自選股與最近看過的 💡 50 檔；不在自選股裡的，💡 7 天沒用就刪。
// - 資料庫的名稱帶這台裝置配對的 id：換了配對就是另一份（舊的那份在配對時刪掉）。
// - 有效期限（D-004 第 6 點）：💡 14 天沒有通過伺服器的驗證，開 App 時清掉全部快取；收到 401 時馬上清掉。
// - 日 K 存成第 4 段的二進位（和 /api/bars 回的一樣），不存還原後的價格（畫的時候才算）。
// - 開 App 先畫的那一份（boot.ts）放在 meta 的 boot：上次的自選股、股名、最後報價；和日 K 一起過期、撤銷時一起刪。
import { decodeBars } from '@istock/sdk';
import type { Bar, CorporateAction, InstrumentId, TradingDay } from '@istock/sdk';
import type { BootState } from './boot.ts';
import { laterValidatedAt } from './validity.ts';

export const RECENT_LIMIT = 50;
export const UNUSED_DAYS = 7;
const DAY_MS = 24 * 3600_000;
const PREFIX = 'istock-cache-';

export interface DailyEntry {
  instrument: InstrumentId;
  bytes: Uint8Array;
  actions: CorporateAction[];
  /** 抓的時候伺服器的交易日：交易日換了就要補新的日 K。 */
  tradingDay: TradingDay;
  /** 最後一次用到（裝置的時鐘，毫秒）。 */
  lastUsed: number;
}

const promised = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const done = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error);
});

export const databaseName = (deviceId: string) => `${PREFIX}${deviceId}`;
/** 畫線模組存線的資料庫（畫線第 4 段）：名稱由主程式給（DrawingChannel.storageName），刪快取時明寫進去，不靠瀏覽器列得出來。 */
export const drawingDatabaseName = (deviceId: string) => `${PREFIX}drawings-${deviceId}`;
/** 刪快取時一定要刪的：每台裝置的主程式快取與畫線的資料庫。 */
export const cacheDatabaseNames = (deviceIds: readonly string[]): string[] => deviceIds.flatMap((id) => [databaseName(id), drawingDatabaseName(id)]);

/** 刪掉這台裝置上 iStock 的快取資料庫（撤銷、過期、換配對時）：列得出來的全部，加上這幾個裝置的主程式快取與畫線的（瀏覽器沒有 indexedDB.databases() 時也刪得到；審查 R1-N1、畫線第 2 段 R1-9）。 */
export async function deleteAllCaches(deviceIds: readonly string[] = []): Promise<void> {
  const list = typeof indexedDB.databases === 'function' ? await indexedDB.databases().catch(() => []) : [];
  const names = new Set([...list.flatMap((db) => (db.name?.startsWith(PREFIX) ? [db.name] : [])), ...cacheDatabaseNames(deviceIds)]);
  for (const name of names) await promised(indexedDB.deleteDatabase(name)).catch(() => undefined);
}

export class Cache {
  readonly #db: IDBDatabase;
  private constructor(db: IDBDatabase) { this.#db = db; }

  static async open(deviceId: string): Promise<Cache> {
    const request = indexedDB.open(databaseName(deviceId), 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('daily', { keyPath: 'instrument' });
      db.createObjectStore('meta');
    };
    const db = await promised(request);
    // 別的分頁要刪掉這個資料庫（過期、撤銷、換配對）：這邊馬上關掉，不擋住它。之後這邊的讀寫都會失敗（呼叫的地方當成沒有快取）。
    db.onversionchange = () => db.close();
    return new Cache(db);
  }

  close(): void { this.#db.close(); }

  async validatedAt(): Promise<number | undefined> {
    const tx = this.#db.transaction('meta', 'readonly');
    return (await promised(tx.objectStore('meta').get('validatedAt'))) as number | undefined;
  }

  /** 通過伺服器的驗證（一個要鑰匙的請求成功了）。 */
  async validated(now: number): Promise<void> {
    const tx = this.#db.transaction('meta', 'readwrite');
    moveValidatedAt(tx.objectStore('meta'), now);
    await done(tx);
  }

  /** 開 App 先畫的那一份（沒有、或讀不懂時是 undefined）。 */
  async boot(): Promise<unknown> {
    const tx = this.#db.transaction('meta', 'readonly');
    return await promised(tx.objectStore('meta').get('boot'));
  }

  /** 存開 App 先畫的那一份，和它最後一次通過伺服器驗證的時間寫在同一筆交易裡（PR #234 獨立查核 2）。 */
  async putBoot(state: BootState): Promise<void> {
    const tx = this.#db.transaction('meta', 'readwrite');
    const meta = tx.objectStore('meta');
    // 舊的分頁（驗證時間比較早）不蓋掉別的分頁剛存的那一份，也不寫比資料庫的驗證時間舊的（第 3、4 輪）。同一筆交易裡先讀兩個再決定。
    const known = meta.get('validatedAt');
    const stored = meta.get('boot');
    stored.onsuccess = () => {
      const now = Date.now();
      const before = (stored.result as { validatedAt?: unknown } | undefined)?.validatedAt;
      if (laterValidatedAt(before, state.validatedAt, now, true) && laterValidatedAt(known.result, state.validatedAt, now, true)) meta.put(state, 'boot');
      if (laterValidatedAt(known.result, state.validatedAt, now)) meta.put(state.validatedAt, 'validatedAt');
    };
    await done(tx);
  }

  async get(instrument: InstrumentId): Promise<{ bars: Bar[]; actions: CorporateAction[]; tradingDay: TradingDay } | undefined> {
    const tx = this.#db.transaction('daily', 'readonly');
    const entry = (await promised(tx.objectStore('daily').get(instrument))) as DailyEntry | undefined;
    if (!entry) return undefined;
    return { bars: decodeBars(entry.bytes), actions: entry.actions, tradingDay: entry.tradingDay };
  }

  async put(entry: DailyEntry): Promise<void> {
    const tx = this.#db.transaction('daily', 'readwrite');
    tx.objectStore('daily').put(entry);
    await done(tx);
  }

  async touch(instrument: InstrumentId, now: number): Promise<void> {
    const tx = this.#db.transaction('daily', 'readwrite');
    const store = tx.objectStore('daily');
    const entry = (await promised(store.get(instrument))) as DailyEntry | undefined;
    if (entry) store.put({ ...entry, lastUsed: now });
    await done(tx);
  }

  async putActions(instrument: InstrumentId, actions: CorporateAction[]): Promise<void> {
    const tx = this.#db.transaction('daily', 'readwrite');
    const store = tx.objectStore('daily');
    const entry = (await promised(store.get(instrument))) as DailyEntry | undefined;
    if (entry) store.put({ ...entry, actions });
    await done(tx);
  }

  async instruments(): Promise<InstrumentId[]> {
    const tx = this.#db.transaction('daily', 'readonly');
    return (await promised(tx.objectStore('daily').getAllKeys())) as InstrumentId[];
  }

  /** 自選股以外的，只留最近用過的 50 檔，而且 7 天內用過。 */
  async evict(watchlist: ReadonlySet<InstrumentId>, now: number): Promise<number> {
    const tx = this.#db.transaction('daily', 'readwrite');
    const store = tx.objectStore('daily');
    const all = (await promised(store.getAll())) as DailyEntry[];
    const others = all.filter((e) => !watchlist.has(e.instrument)).sort((a, b) => b.lastUsed - a.lastUsed);
    let removed = 0;
    others.forEach((entry, i) => {
      if (i >= RECENT_LIMIT || now - entry.lastUsed > UNUSED_DAYS * DAY_MS) { store.delete(entry.instrument); removed++; }
    });
    await done(tx);
    return removed;
  }
}

export { expired, VALIDATION_DAYS } from './validity.ts';

function moveValidatedAt(meta: IDBObjectStore, at: number): void {
  const known = meta.get('validatedAt');
  known.onsuccess = () => {
    if (laterValidatedAt(known.result, at, Date.now())) meta.put(at, 'validatedAt');
  };
}
