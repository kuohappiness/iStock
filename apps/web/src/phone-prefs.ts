// 手機版面的設定（這台裝置自己的，存在 localStorage；和外觀一樣不跟著人走）：
// - 個股頁要不要顯示逐筆（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁）：預設關，只在設定頁開關；關著時個股頁完全不顯示。
const TRADES = 'istock.phone.trades';
const listeners = new Set<() => void>();

export function phoneTrades(): boolean {
  try { return localStorage.getItem(TRADES) === '1'; } catch { return false; }
}

export function setPhoneTrades(on: boolean): void {
  try { if (on) localStorage.setItem(TRADES, '1'); else localStorage.removeItem(TRADES); } catch { /* 存不了也照常 */ }
  for (const fn of listeners) fn();
}

/** 設定變了（這個分頁改的）。 */
export function onPhonePrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
