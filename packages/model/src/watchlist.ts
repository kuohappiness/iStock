// 自選股的即時名額（docs/tasks/watchlist-editing.md 第 2 段）：伺服器與網頁 App 共用的值。
import type { GroupLive } from './protocol.ts';

/** 群組的即時設定的三個值（設定畫面的順序）。 */
export const GROUP_LIVES: readonly GroupLive[] = ['auto', 'always', 'snapshot'];

export const isGroupLive = (value: unknown): value is GroupLive => typeof value === 'string' && (GROUP_LIVES as readonly string[]).includes(value);

/**
 * 💡 一條連線用 watchlist 的用途最多收幾檔的快照（正在看的群組加起來）：兩組滿的群組（每組 500 檔）。
 * 一則訊息最多 200 檔（SessionLimits.maxInstruments），裝置分批送；超過這個數的那幾檔只有開 App、快照刷新時重拿的整份。
 */
export const WATCHLIST_STREAM_LIMIT = 1000;

// ---- 備註（docs/tasks/watchlist-editing.md 第 4 段）----

/** 一檔的備註最多 100 個字（✅ 使用者 2026-12-12）；💡 有備註的股票最多 2,000 檔。 */
export const NOTE_LIMITS = { length: 100, notes: 2000 } as const;

const NOTE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** 備註的字數：照 Unicode 的字（code point）數，一個中文字、一個英文字母都是 1。 */
export const noteLength = (text: string): number => [...text].length;

/** 使用者打的字整理成要存的備註：換行與 tab 換成空白、頭尾的空白拿掉（裝置送出前用）。 */
export const normalizeNote = (text: string): string => text.replace(/[\r\n\t\u2028\u2029]+/g, ' ').trim();

/** 備註合不合規定（伺服器收到時看；空字串是刪掉，合規定）：合的回 undefined。 */
export function checkNote(note: unknown): 'badNote' | 'noteTooLong' | undefined {
  // 落單的代理字元（UTF-16 的半個字）進資料庫會變成 U+FFFD：在這裡就拒絕；頭尾的空白、控制字元也拒絕（裝置送前已經整理過）
  if (typeof note !== 'string' || !note.isWellFormed() || NOTE_CONTROL.test(note) || note.trim() !== note) return 'badNote';
  // 很長的字串不必一個字一個字數（一個字最多佔 2 個 UTF-16 單位）
  return note.length > NOTE_LIMITS.length * 2 || noteLength(note) > NOTE_LIMITS.length ? 'noteTooLong' : undefined;
}
