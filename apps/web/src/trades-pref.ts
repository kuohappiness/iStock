// 要不要顯示逐筆（這台裝置自己的，存在 localStorage；和外觀一樣不跟著人走）：預設關，只在設定頁開關；關著時完全不顯示。
// - 手機：個股頁下層多一個「逐筆」分頁（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁）。
// - 電腦：左下那組分頁多一個「逐筆」（〈電腦版樣式修正〉，草稿 P10）；編輯版面的「＋ 面板」也只在開著時列出逐筆。
// 存檔的名字沿用手機先做的那一個（istock.phone.trades），手機上開過的不用再開一次。
const TRADES = 'istock.phone.trades';
const listeners = new Set<() => void>();

export function showTrades(): boolean {
  try { return localStorage.getItem(TRADES) === '1'; } catch { return false; }
}

export function setShowTrades(on: boolean): void {
  try { if (on) localStorage.setItem(TRADES, '1'); else localStorage.removeItem(TRADES); } catch { /* 存不了也照常 */ }
  for (const fn of listeners) fn();
}

/** 設定變了（這個分頁改的）。 */
export function onTradesPref(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
