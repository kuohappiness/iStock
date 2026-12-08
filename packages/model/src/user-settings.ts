// 跟著人走的設定（docs/tasks/ma-lines.md 3.3）：存在伺服器的 userdata，同一台伺服器配對的每台裝置都一樣，改了推給其他連著的裝置。
// 一筆是「模組 id/名稱 → JSON 值」；模組只拿得到自己的那一區（SDK 的 SettingsAccess 自己接上模組 id）。
// 同一個鍵兩台同時改，後到伺服器的算數（設定只有自己在改，不做版本比對；不同的鍵互不影響，所以一個週期一個鍵）。

/** 💡 上限：一個值（寫成 JSON）16 KB、全部 200 個鍵。 */
export const USER_SETTING_LIMITS = { valueBytes: 16384, keys: 200 } as const;

const KEY = /^[a-z0-9]+(?:[.-][a-z0-9]+)*\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type UserSettingRejectCode = 'badKey' | 'badValue' | 'tooLarge' | 'tooMany';

export interface UserSettingItem { key: string; value: unknown; revision: number }
/** GET /api/settings：全部的設定與整份的版本（每改一次加 1）。 */
export interface UserSettings { revision: number; items: UserSettingItem[] }
/** 改了一筆（value 是 null 時是刪掉）。 */
export interface UserSettingChange { key: string; value: unknown; revision: number }
export type UserSettingResult = { ok: true; revision: number } | { ok: false; code: UserSettingRejectCode };

/** 鍵與值合不合規定：合的回 undefined。value 是 null 時是刪掉。數量上限在寫入時另外看。 */
export function checkUserSetting(key: unknown, value: unknown): UserSettingRejectCode | undefined {
  if (typeof key !== 'string' || !KEY.test(key)) return 'badKey';
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { return 'badValue'; }
  if (json === undefined || (typeof value === 'number' && !Number.isFinite(value))) return 'badValue';
  if (new TextEncoder().encode(json).length > USER_SETTING_LIMITS.valueBytes) return 'tooLarge';
  return undefined;
}
