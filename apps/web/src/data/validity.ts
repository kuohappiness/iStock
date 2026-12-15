// 裝置上快取的有效期限（D-004 第 6 點）：💡 14 天沒有通過伺服器的驗證就不能再用。只放純函式，idb.ts 與 boot.ts 共用（boot.ts 也在 Node 的單元測試裡跑）。
export const VALIDATION_DAYS = 14;
const DAY_MS = 24 * 3600_000;

/** 14 天沒有通過伺服器的驗證：快取不能再用。 */
export const expired = (validatedAt: number | undefined, now: number): boolean => validatedAt !== undefined && now - validatedAt > VALIDATION_DAYS * DAY_MS;
