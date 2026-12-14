// 外觀套到畫面上（docs/tasks/first-release-batch1.md 第 5 段）：模組提供的主題加上使用者的自訂（appearance.ts 算），
// 用 style.setProperty 把每個樣式變數設在 <html> 上（不組 CSS 文字），<html data-theme> 寫現在的主題 id。
// 不吃 CSS 變數的畫面（K 線圖、自選股的閃色長短）看 <html> 的 data-theme 與 style 變化自己重讀。
// 存在這台裝置上（istock.appearance）；撤銷配對時不清（只是外觀，app.ts 的 KEEP_ON_UNPAIR）。
import { THEME_TOKENS } from '@istock/sdk';
import { computeTokens, DEFAULT_APPEARANCE, parseAppearance, pickTheme } from './appearance.ts';
import type { Appearance, ThemeDef } from './appearance.ts';
import { themeList } from './modules.ts';

export const APPEARANCE_KEY = 'istock.appearance'; // leak-ok: localStorage 的鍵名，不是金鑰
/** 第 2 段試看提案時存的鍵：開機時換成新的寫法（選過 B 的淺色就固定淺色），然後刪掉。 */
const OLD_THEME_KEY = 'istock.theme';

let state: Appearance = { ...DEFAULT_APPEARANCE, colors: {} };
let droppedItems = 0;
let started = false;
/** 手機的版面（app.ts 開機時決定）：數字字型照主題時用介面的字型（appearance.ts 的 computeTokens）。 */
let phoneLayout = false;
const listeners = new Set<() => void>();
const dark = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
const isColor = (v: string) => typeof CSS !== 'undefined' && CSS.supports('color', v);

export const themes = (): readonly ThemeDef[] => themeList;
export const appearance = (): Readonly<Appearance> => state;
/** 讀存檔時丟掉幾項（設定頁寫出來）。 */
export const dropped = (): number => droppedItems;
export const activeTheme = (): ThemeDef => pickTheme(themeList, state, dark());

/** 設定頁訂閱：外觀變了（自己改的、系統切深淺色、另一個分頁改的）就通知。 */
export function onAppearance(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function apply(): void {
  const theme = activeTheme();
  const values = computeTokens(theme, state, { phone: phoneLayout });
  const root = document.documentElement;
  for (const name of Object.keys(THEME_TOKENS) as (keyof typeof THEME_TOKENS)[]) {
    const value = values[name];
    if (value === undefined) root.style.removeProperty(name);
    else if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
  }
  root.style.colorScheme = theme.scheme;
  if (root.dataset.theme !== theme.id) root.dataset.theme = theme.id;
  // 瀏覽器、iPhone 狀態列與工作切換畫面的顏色跟著底色（第 5 段第 2 點的技術債）
  // index.html 有深色、淺色兩個（照系統）：固定的深淺色和系統相反時，用得到的是另一個，兩個一起改
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) if (meta.content !== values['--bg']) meta.content = values['--bg'];
  for (const fn of listeners) fn();
}

function save(): void {
  try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(state)); } catch { /* 沒有 localStorage：只換這一次 */ }
}

function load(): void {
  let raw: string | null = null;
  let old: string | null = null;
  try { raw = localStorage.getItem(APPEARANCE_KEY); old = localStorage.getItem(OLD_THEME_KEY); } catch { /* 用預設 */ }
  const parsed = parseAppearance(raw, isColor);
  state = parsed.value;
  droppedItems = parsed.dropped;
  if (old !== null) {
    if (raw === null && (old === 'b-light' || old === 'b-dark')) { state.mode = old === 'b-light' ? 'light' : 'dark'; save(); }
    try { localStorage.removeItem(OLD_THEME_KEY); } catch { /* 下次再刪 */ }
  }
}

/** 開機時套上存著的外觀（畫面掛上去之前；系統深淺色的預設 tokens.css 已經照著畫），之後跟著系統的深淺色與別的分頁改的設定。 */
export function startAppearance(): void {
  load();
  apply();
  if (started) return;
  started = true;
  if (typeof matchMedia === 'function') matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (state.mode === 'system') apply(); });
  addEventListener('storage', (e) => { if (e.key === APPEARANCE_KEY) { load(); apply(); } });
}

/** 版面定了是手機（app.ts，畫面掛上去之前）：照手機的字型規則重新套一次。 */
export function setPhoneLayout(on: boolean): void {
  if (phoneLayout === on) return;
  phoneLayout = on;
  apply();
}
export const isPhoneLayout = (): boolean => phoneLayout;

/** 改外觀（設定頁）：馬上套用、存起來。 */
export function setAppearance(change: (a: Appearance) => void): void {
  const next: Appearance = { ...state, colors: Object.fromEntries(Object.entries(state.colors).map(([k, v]) => [k, { ...v }])) };
  change(next);
  for (const [k, v] of Object.entries(next.colors)) if (Object.keys(v).length === 0) delete next.colors[k];
  state = next;
  droppedItems = 0;
  save();
  apply();
}

/** 「回到這個主題的原樣」：這個主題的顏色、整台裝置的字級、疏密、圓角、閃色、字型與漲跌對調都清掉；深淺色與選的主題不動。 */
export function resetTheme(): void {
  const id = activeTheme().id;
  setAppearance((a) => {
    delete a.colors[id];
    a.swap = false;
    a.scale = 1;
    a.density = 1;
    a.fontUi = 'theme';
    a.fontNum = 'theme';
    delete a.price;
    delete a.radius;
    delete a.flash;
  });
}
