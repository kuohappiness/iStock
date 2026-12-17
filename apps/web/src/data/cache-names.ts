// 裝置上快取資料庫的名稱（不碰瀏覽器的 API，Node 的測試也能用）：主程式的快取與畫線模組存線的資料庫。
const PREFIX = 'istock-cache-';

export const databaseName = (deviceId: string) => `${PREFIX}${deviceId}`;
/** 畫線模組存線的資料庫（畫線第 4 段）：名稱由主程式給（DrawingChannel.storageName），刪快取時明寫進去，不靠瀏覽器列得出來。 */
export const drawingDatabaseName = (deviceId: string) => `${PREFIX}drawings-${deviceId}`;
/** 刪快取時一定要刪的：每台裝置的主程式快取與畫線的資料庫。 */
export const cacheDatabaseNames = (deviceIds: readonly string[]): string[] => deviceIds.flatMap((id) => [databaseName(id), drawingDatabaseName(id)]);

/**
 * 撤銷、過期、換配對時要刪的資料庫：瀏覽器列得出來的（listed，沒有 indexedDB.databases() 時是 undefined）裡 iStock 的快取，
 * 加上這幾台裝置的主程式快取與畫線的（列不出來也刪得到；審查 R1-N1、畫線第 2 段 R1-9）。不重複。
 */
export function cacheNamesToDelete(listed: readonly (string | undefined)[] | undefined, deviceIds: readonly string[]): string[] {
  const names = new Set<string>();
  for (const name of listed ?? []) if (name?.startsWith(PREFIX)) names.add(name);
  for (const name of cacheDatabaseNames(deviceIds)) names.add(name);
  return [...names];
}
