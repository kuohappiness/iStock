// 手機個股頁最下面的換檔列要不要顯示（這台裝置自己的，存在 localStorage；和外觀一樣不跟著人走）：
// 草稿 P10（使用者 2026-12-15）起預設關，換檔改成在價格那一塊左右滑；設定頁打開才顯示。
const SWITCH_BAR = 'istock.phone.switchbar';
const listeners = new Set<() => void>();

export function phoneSwitchBar(): boolean {
  try { return localStorage.getItem(SWITCH_BAR) === '1'; } catch { return false; }
}

export function setPhoneSwitchBar(on: boolean): void {
  try { if (on) localStorage.setItem(SWITCH_BAR, '1'); else localStorage.removeItem(SWITCH_BAR); } catch { /* 存不了也照常 */ }
  for (const fn of listeners) fn();
}

/** 設定變了（這個分頁改的）。 */
export function onSwitchBarPref(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
