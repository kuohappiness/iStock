// 最近看過的清單（docs/tasks/watchlist-editing.md 第 5 段第 3 點）：新的在前、同一檔只留一次、最多 RECENT_MAX 檔。
// 存在這個模組自己的跟著人走的設定（每台裝置都一樣）；讀回來的不信任，格式不對的略過。這個檔不碰 DOM。
import { parseInstrumentId } from '@istock/sdk';
import type { InstrumentId } from '@istock/sdk';

/** 💡 最近看過最多留幾檔。 */
export const RECENT_MAX = 20;
/** 存在設定裡的名稱。 */
export const RECENT_KEY = 'list';

const isInstrument = (value: unknown): value is InstrumentId => {
  if (typeof value !== 'string' || value.length > 32) return false;
  try { parseInstrumentId(value as InstrumentId); return true; } catch { return false; }
};

/** 設定裡存的值整理成清單：不是陣列的當成空的，格式不對、重複的略過，最多 RECENT_MAX 檔。 */
export function readRecent(value: unknown): InstrumentId[] {
  if (!Array.isArray(value)) return [];
  const out: InstrumentId[] = [];
  for (const item of value) {
    if (out.length >= RECENT_MAX) break;
    if (isInstrument(item) && !out.includes(item)) out.push(item);
  }
  return out;
}

/** 看過一檔：放到最前面（原本就在的移上來），多的從最舊的拿掉。 */
export function pushRecent(list: readonly InstrumentId[], id: InstrumentId): InstrumentId[] {
  return [id, ...list.filter((x) => x !== id)].slice(0, RECENT_MAX);
}
