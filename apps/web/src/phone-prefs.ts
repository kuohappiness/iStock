// 手機版面的設定（這台裝置自己的，存在 localStorage；和外觀一樣不跟著人走）：
// - 個股頁要不要顯示逐筆（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁）：預設關，只在設定頁開關；關著時個股頁完全不顯示。
// - 個股頁最下面的換檔列（草稿 P10，使用者 2026-12-15）：預設關（換檔改成在價格那一塊左右滑），設定頁打開才顯示。
const TRADES = 'istock.phone.trades';
const SWITCH_BAR = 'istock.phone.switchbar';
const listeners = new Set<() => void>();

const flag = (key: string): boolean => {
  try { return localStorage.getItem(key) === '1'; } catch { return false; }
};
const setFlag = (key: string, on: boolean): void => {
  try { if (on) localStorage.setItem(key, '1'); else localStorage.removeItem(key); } catch { /* 存不了也照常 */ }
  for (const fn of listeners) fn();
};

export function phoneTrades(): boolean { return flag(TRADES); }
export function setPhoneTrades(on: boolean): void { setFlag(TRADES, on); }

export function phoneSwitchBar(): boolean { return flag(SWITCH_BAR); }
export function setPhoneSwitchBar(on: boolean): void { setFlag(SWITCH_BAR, on); }

/** 設定變了（這個分頁改的）。 */
export function onPhonePrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
