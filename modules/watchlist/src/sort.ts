// 手機自選股的排序（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁）：點欄位名稱，同一欄連點依序是
// 降冪 → 升冪 → 回到預設順序（群組裡排的順序）；點別的欄從降冪開始。只改畫面上的順序，不改群組存的順序。
// 沒有值的（還沒有成交、沒有參考價）不管升冪降冪都排在最後；值一樣的照預設順序。
import type { InstrumentId, Quote } from '@istock/sdk';

/** name 是電腦版的「股名」欄（電腦版不放代號，照股名排；第 3 段第 1 輪查核 S7）；沒有名稱的用代號。 */
export type SortKey = 'symbol' | 'name' | 'last' | 'pct' | 'diff' | 'volume';
export type SortState = { key: SortKey; dir: 'desc' | 'asc' } | undefined;

/** 點了一欄之後的排序。 */
export function nextSort(state: SortState, key: SortKey): SortState {
  if (!state || state.key !== key) return { key, dir: 'desc' };
  return state.dir === 'desc' ? { key, dir: 'asc' } : undefined;
}

/** 一檔在這一欄的值（排序用）；沒有值是 undefined。 */
export function sortValue(id: InstrumentId, q: Quote | undefined, key: SortKey, symbol: string = id.split(':')[1] ?? id): number | string | undefined {
  if (key === 'symbol') return symbol;
  if (key === 'name') return q?.name || symbol;
  if (!q) return undefined;
  // 今天還沒成交（格子裡寫的是參考價）算沒有值，排在最後（price-cell.ts）
  if (key === 'last') return q.last;
  // 指數的量那一格寫成交金額（億），和股票的張比不了：照量排時當成沒有值，排在最後（大盤指數第 3 段）
  // 期貨的量是口：照畫面上寫的數字和股票的張比
  if (key === 'volume') return q.index ? undefined : q.future && q.volume !== undefined ? q.volume * 1000 : q.volume;
  if (q.last === undefined || q.referencePrice === undefined || q.referencePrice === 0) return undefined;
  return key === 'diff' ? q.last - q.referencePrice : (q.last - q.referencePrice) / q.referencePrice;
}

/** 照排序排好的代碼（state 是 undefined 時照原本的順序）。 */
/** symbol：畫面上寫的代號（指數是 TAIEX、TPEX）；沒給照商品代碼。 */
export function sortIds(ids: readonly InstrumentId[], state: SortState, quote: (id: InstrumentId) => Quote | undefined, symbol?: (id: InstrumentId) => string): InstrumentId[] {
  if (!state) return [...ids];
  const sign = state.dir === 'desc' ? -1 : 1;
  const keyed = ids.map((id, index) => ({ id, index, value: sortValue(id, quote(id), state.key, symbol?.(id)) }));
  keyed.sort((a, b) => {
    if (a.value === undefined || b.value === undefined) return a.value === b.value ? a.index - b.index : a.value === undefined ? 1 : -1;
    const c = typeof a.value === 'string' || typeof b.value === 'string' ? String(a.value).localeCompare(String(b.value)) : a.value - b.value;
    return c === 0 ? a.index - b.index : sign * c;
  });
  return keyed.map((k) => k.id);
}
