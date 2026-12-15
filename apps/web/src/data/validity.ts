// 裝置上快取的有效期限（D-004 第 6 點）：💡 14 天沒有通過伺服器的驗證就不能再用。只放純函式，idb.ts 與 boot.ts 共用（boot.ts 也在 Node 的單元測試裡跑）。
export const VALIDATION_DAYS = 14;
const DAY_MS = 24 * 3600_000;

/** 14 天沒有通過伺服器的驗證、或驗證時間在未來（時鐘被調回去，不知道過了多久；PR #234 第 3 輪）：快取不能再用。 */
export const expired = (validatedAt: number | undefined, now: number): boolean =>
  validatedAt !== undefined && (validatedAt > now || now - validatedAt > VALIDATION_DAYS * DAY_MS);

/** 存著的驗證時間能不能當比較的基準：是數字、不在未來（時鐘被調回去時，未來的那個不算）。 */
export const usableValidatedAt = (at: unknown, now: number): at is number => typeof at === 'number' && Number.isFinite(at) && at <= now;

/**
 * 要不要把驗證時間寫成 `at`：只往後移（另一個分頁拿著比較舊的時間寫時，不把別人剛確認過的時間蓋回去）；存著的不能用就換掉
 * （PR #234 第 2～4 輪）。要寫的 `at` 本身在未來（時鐘調回去之前記下的）就不寫。`orSame`：一樣新也寫（開 App 先畫的那一份，內容可能比較新）。
 */
export const laterValidatedAt = (stored: unknown, at: number, now: number, orSame = false): boolean =>
  usableValidatedAt(at, now) && (!usableValidatedAt(stored, now) || stored < at || (orSame && stored === at));
