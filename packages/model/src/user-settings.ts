// 跟著人走的設定（docs/tasks/ma-lines.md 3.8）：存在伺服器的 userdata，同一台伺服器配對的每台裝置都一樣，改了推給其他連著的裝置。
// 一筆是「模組 id/名稱 → JSON 值」；模組只拿得到自己的那一區（SDK 的 SettingsAccess 自己接上模組 id）。
// 同一個鍵兩台同時改，後到伺服器的算數（設定只有自己在改，不做版本比對；不同的鍵互不影響，所以一個週期一個鍵）。

/** 💡 上限：一個值（寫成 JSON）16 KB、巢狀最多 32 層、全部 200 個鍵；鍵最長 128 字。 */
export const USER_SETTING_LIMITS = { valueBytes: 16384, depth: 32, keys: 200, keyLength: 128 } as const;

const KEY = /^[a-z0-9]+(?:[.-][a-z0-9]+)*\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** internal：伺服器這邊出錯、沒存成（不是值的問題，可以再送）。 */
export type UserSettingRejectCode = 'badKey' | 'badValue' | 'tooLarge' | 'tooMany' | 'internal';

export interface UserSettingItem { key: string; value: unknown; revision: number }
/**
 * GET /api/settings：全部的設定與整份的版本（每改一次加 1）。
 * epoch 是這份設定的身分：建表時隨機產生，從備份還原、重新升級時會換；裝置看到不一樣的就丟掉自己存的那份（版本號重新從 0 數）。
 */
export interface UserSettings { epoch: string; revision: number; items: UserSettingItem[] }
/** 改了一筆（value 是 null 時是刪掉）。 */
export interface UserSettingChange { key: string; value: unknown; revision: number }
export type UserSettingResult = { ok: true; revision: number } | { ok: false; code: UserSettingRejectCode };

/** 鍵與值合不合規定：合的回 undefined。value 是 null 時是刪掉。數量上限在寫入時另外看。 */
export function checkUserSetting(key: unknown, value: unknown): UserSettingRejectCode | undefined {
  if (typeof key !== 'string' || key.length > USER_SETTING_LIMITS.keyLength || !KEY.test(key)) return 'badKey';
  if (tooDeep(value, USER_SETTING_LIMITS.depth)) return 'tooLarge';
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { return 'badValue'; }
  if (json === undefined || (typeof value === 'number' && !Number.isFinite(value))) return 'badValue';
  if (new TextEncoder().encode(json).length > USER_SETTING_LIMITS.valueBytes) return 'tooLarge';
  return undefined;
}

/** 巢狀超過 depth 層（太深的值傳不過執行緒之間、也不是設定該有的樣子）。 */
function tooDeep(value: unknown, depth: number): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (depth <= 0) return true;
  for (const x of Array.isArray(value) ? value : Object.values(value)) if (tooDeep(x, depth - 1)) return true;
  return false;
}
