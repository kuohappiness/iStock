// 裝置上存線的地方（IndexedDB，docs/tasks/drawing.md 第 2 段第 6 點）：整份存成一筆（store.ts 的 SavedDrawings）。
// - 資料庫的名稱由主程式給（DrawingChannel.storageName，帶這台裝置配對的 id，開頭是 istock-cache-）：撤銷、過期（14 天沒通過伺服器的驗證）、
//   換配對時，主程式刪快取（apps/web/src/data/idb.ts 的 deleteAllCaches）明寫這個名稱刪掉，瀏覽器列不出資料庫也刪得到（畫線第 4 段）。
// - 別的分頁要刪這個資料庫時，這邊馬上關掉、不擋住它；之後這邊的讀寫都失敗（store 當成存不了，照常用伺服器的）。
import type { DrawingPersistence, SavedDrawings } from './store.ts';

const STORE = 'state';
const KEY = 'state';

const promised = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const done = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error);
});

export interface DrawingDatabase extends DrawingPersistence {
  close(): void;
}

/** 開存線的資料庫（name 是主程式給的 DrawingChannel.storageName）。 */
export async function openDrawingDatabase(name: string, idb: IDBFactory = indexedDB): Promise<DrawingDatabase> {
  const request = idb.open(name, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
  const db = await promised(request);
  db.onversionchange = () => db.close();
  return {
    async load() {
      const tx = db.transaction(STORE, 'readonly');
      return await promised(tx.objectStore(STORE).get(KEY));
    },
    async save(state: SavedDrawings) {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(state, KEY);
      await done(tx);
    },
    close: () => db.close(),
  };
}
