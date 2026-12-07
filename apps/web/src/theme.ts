// 主題（docs/tasks/first-release-batch1.md 第 2 段）：<html data-theme="…"> 換一組樣式變數（styles/themes/）。
// 沒選的是預設的樣子（styles/tokens.css）。存在這台裝置上；撤銷配對時不清（只是外觀，app.ts 的 KEEP_ON_UNPAIR）。
// 不吃 CSS 變數的畫面（K 線圖）看 data-theme 的變化自己重讀顏色（modules/kline-chart）。
export const THEME_KEY = 'istock.theme';

export interface ThemeChoice { id: string; label: string }

/** 第 2 段的三套提案，每套深色、淺色各一（第 5 段使用者挑好之後只留挑的那套）。 */
export const THEMES: readonly ThemeChoice[] = [
  { id: '', label: '原本的樣子' },
  { id: 'a-dark', label: '提案 A「沉穩」深色' },
  { id: 'a-light', label: '提案 A「沉穩」淺色' },
  { id: 'b-dark', label: '提案 B「專業高密度」深色' },
  { id: 'b-light', label: '提案 B「專業高密度」淺色' },
  { id: 'c-dark', label: '提案 C「清晰大字」深色' },
  { id: 'c-light', label: '提案 C「清晰大字」淺色' },
];

const known = (id: string | null | undefined): id is string => typeof id === 'string' && THEMES.some((t) => t.id === id);

export function currentTheme(): string {
  return document.documentElement.dataset.theme ?? '';
}

/** 換主題（存在裝置上）；不認得的當成預設。 */
export function setTheme(id: string): void {
  const theme = known(id) ? id : '';
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  try {
    if (theme) localStorage.setItem(THEME_KEY, theme);
    else localStorage.removeItem(THEME_KEY);
  } catch { /* 沒有 localStorage：只換這一次 */ }
}

/** 開機時套上存著的主題（畫面掛上去之前，才不會先閃一下預設的顏色）。 */
export function applySavedTheme(): void {
  let saved: string | null = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* 用預設 */ }
  if (known(saved) && saved) document.documentElement.dataset.theme = saved;
}
