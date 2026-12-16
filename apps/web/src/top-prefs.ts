// 電腦版頂端一行的設定（這台裝置自己的，存在 localStorage；和外觀一樣不跟著人走）：
// - 要不要顯示正中間的搜尋框（使用者 2026-12-14：設定裡可以隱藏，預設隱藏）。藏起來時 Ctrl+K、⌘K 照樣打開搜尋。
//   只有觸控、沒有滑鼠的裝置（iPad 沒接鍵盤時按不了 Ctrl+K）預設顯示，不然沒地方打開搜尋。
// - 要不要顯示加權指數（頂端指數模組，大盤指數第 2 段；使用者 2026-12-16：設定裡可以打開，預設關閉）。
const SEARCH = 'istock.desktop.search';
const INDEX = 'istock.desktop.index';
const listeners = new Set<() => void>();

/** 只有觸控（沒有滑鼠、觸控板）的裝置。 */
const touchOnly = (): boolean => {
  // 測試在 Node 裡讀這個檔（沒有 matchMedia）
  const media = (globalThis as { matchMedia?: (query: string) => { matches: boolean } }).matchMedia;
  try { return !!media && media('(pointer: coarse)').matches && !media('(any-pointer: fine)').matches; } catch { return false; }
};

/** 存的值（'1' 顯示、'0' 不顯示）；沒存過照裝置給預設。 */
export function searchShownFrom(stored: string | null, touch: boolean): boolean {
  return stored === '1' ? true : stored === '0' ? false : touch;
}

export function topSearch(): boolean {
  let stored: string | null = null;
  try { stored = localStorage.getItem(SEARCH); } catch { /* 讀不了用預設 */ }
  return searchShownFrom(stored, touchOnly());
}

export function setTopSearch(on: boolean): void {
  try { localStorage.setItem(SEARCH, on ? '1' : '0'); } catch { /* 存不了也照常 */ }
  for (const fn of listeners) fn();
}

/** 頂端的加權指數：存的是 '1' 才顯示，沒存過不顯示。 */
export function indexShownFrom(stored: string | null): boolean {
  return stored === '1';
}

export function topIndex(): boolean {
  let stored: string | null = null;
  try { stored = localStorage.getItem(INDEX); } catch { /* 讀不了用預設 */ }
  return indexShownFrom(stored);
}

export function setTopIndex(on: boolean): void {
  try { localStorage.setItem(INDEX, on ? '1' : '0'); } catch { /* 存不了也照常 */ }
  for (const fn of listeners) fn();
}

/** 設定變了（這個分頁改的）。 */
export function onTopPrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
