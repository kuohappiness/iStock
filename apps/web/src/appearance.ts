// 外觀的資料與計算（docs/tasks/first-release-batch1.md 第 5 段第 3～5 點）：模組提供的主題、使用者的自訂、兩者合起來每個樣式變數的值。
// 不碰 DOM（Node 的測試直接用）；讀存檔、套到畫面上在 theme.ts。
// 自訂存在每台裝置上（istock.appearance，撤銷配對時不清）：顏色照主題各存各的（深色、淺色各調各的），
// 漲跌對調、字級、疏密、圓角、閃色、字型是整台裝置一份（跟著系統切深淺色時不會一邊大一邊小）。
import { COLOR_TOKENS, FONT_SIZE_TOKENS, isThemeToken, parseColor, REQUIRED_COLORS, resolveVar, THEME_TOKENS, TOKEN_DEFAULTS, tokenValueOk, unresolvedVars, UP_DOWN_PAIRS } from '@istock/sdk';
import type { ThemeToken } from '@istock/sdk';

export interface ThemeDef {
  /** 「模組 id/主題 id」，例如 istock.theme-pro/dark。 */
  id: string;
  title: string;
  scheme: 'dark' | 'light';
  tokens: Readonly<Record<string, string>>;
}

export const DEFAULT_DARK = 'istock.theme-pro/calm-dark';
export const DEFAULT_LIGHT = 'istock.theme-pro/calm-light';

interface ThemeManifest { id: string; runsOn: readonly string[]; provides: { themes?: readonly { id: string; title: string; scheme: 'dark' | 'light'; tokens: Record<string, string> }[] } }

/**
 * 每個模組說明書的 provides.themes 收成一張清單。說明書在 pnpm check 已經檢查過；這裡照樣再擋一次
 * （不認得的變數、寫法不對的值丟掉，缺顏色、var() 繞圈的整個主題不收），一個壞的主題不會讓畫面白掉。
 * isColor 問瀏覽器這是不是顏色（裝置上用 CSS.supports）。
 */
export function collectThemes(manifests: Iterable<ThemeManifest>, isColor: (value: string) => boolean = () => true): ThemeDef[] {
  const out: ThemeDef[] = [];
  for (const m of manifests) {
    if (!m.runsOn.includes('device')) continue;
    for (const t of m.provides.themes ?? []) {
      const tokens: Record<string, string> = {};
      for (const [name, value] of Object.entries(t.tokens ?? {})) {
        if (isThemeToken(name) && tokenValueOk(THEME_TOKENS[name], value) && (THEME_TOKENS[name] !== 'color' || isColor(value))) tokens[name] = value;
      }
      if (REQUIRED_COLORS.some((c) => tokens[c] === undefined) || unresolvedVars(tokens).length || (t.scheme !== 'dark' && t.scheme !== 'light')) {
        // 設定頁不會列出它：留一行給寫主題的人查（只有模組與主題的 id）
        if (typeof console !== 'undefined') console.warn('主題不收（少顏色、值寫法不對或 var() 繞圈）', `${m.id}/${t.id}`);
        continue;
      }
      out.push({ id: `${m.id}/${t.id}`, title: t.title, scheme: t.scheme, tokens });
    }
  }
  // 內建的排前面，其他照名稱
  return out.sort((a, b) => Number(b.id.startsWith('istock.')) - Number(a.id.startsWith('istock.')) || a.title.localeCompare(b.title, 'zh-Hant'));
}

export type Mode = 'system' | 'dark' | 'light';
export type FontChoice = 'theme' | 'system' | 'mono';

export interface Appearance {
  mode: Mode;
  /** 深色、淺色各用哪個主題（ThemeDef.id）。 */
  dark: string;
  light: string;
  /** 漲綠跌紅（UP_DOWN_PAIRS 一起對調）。 */
  swap: boolean;
  /** 整體字級的倍數。 */
  scale: number;
  /** 價格的字級（px）；沒設的跟著主題與整體字級。 */
  price?: number;
  /** 表格疏密的倍數（一格的上下、左右留白）。 */
  density: number;
  /** 圓角（px）；沒設的用主題的。 */
  radius?: number;
  /** 閃色的長短（秒，0 是不閃）；沒設的用主題的。 */
  flash?: number;
  fontUi: FontChoice;
  fontNum: FontChoice;
  /** 每個主題自訂的顏色：主題 id → 變數 → 值。 */
  colors: Record<string, Record<string, string>>;
  /** 存檔的版本：2 起有「沉穩」可選（沒有這一項的是之前存的，見 parseAppearance）。 */
  ver: number;
}

/** 「沉穩」之前的預設主題（那時只有這一套，存在存檔裡不代表使用者選了它）。 */
const OLD_DEFAULTS: Readonly<Record<string, string>> = { 'istock.theme-pro/dark': DEFAULT_DARK, 'istock.theme-pro/light': DEFAULT_LIGHT };

export const DEFAULT_APPEARANCE: Readonly<Appearance> = Object.freeze({
  mode: 'system', dark: DEFAULT_DARK, light: DEFAULT_LIGHT, swap: false, scale: 1, density: 1, fontUi: 'theme', fontNum: 'theme', colors: {}, ver: 2,
});

/** 拉桿的範圍（存的值超出範圍的當成壞的丟掉）。 */
export const LIMITS = {
  scale: { min: 0.85, max: 1.3, step: 0.05 },
  price: { min: 14, max: 48, step: 1 },
  density: { min: 0.5, max: 2, step: 0.25 },
  radius: { min: 0, max: 12, step: 1 },
  flash: { min: 0, max: 1.5, step: 0.1 },
} as const;

const SYSTEM_FONT = TOKEN_DEFAULTS['--font-ui']!;
const MONO_FONT = TOKEN_DEFAULTS['--font-num']!;
const FONT_CHOICES: readonly FontChoice[] = ['theme', 'system', 'mono'];
const MODES: readonly Mode[] = ['system', 'dark', 'light'];

const inRange = (v: unknown, r: { min: number; max: number }): v is number => typeof v === 'number' && Number.isFinite(v) && v >= r.min && v <= r.max;

/**
 * 讀存檔（localStorage 的字串）。每一項逐一檢查，壞的丟掉、其他照用（B1-5-2）；dropped 是丟掉幾項（整份讀不懂算 1 項）。
 * isColor 問瀏覽器這是不是顏色（裝置上用 CSS.supports）；寫法另外照 tokenValueOk 擋（帶 ;、{、url( 的一律不收）。
 */
export function parseAppearance(raw: string | null, isColor: (value: string) => boolean = () => true): { value: Appearance; dropped: number } {
  const value: Appearance = { ...DEFAULT_APPEARANCE, colors: {} };
  if (raw === null) return { value, dropped: 0 };
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return { value, dropped: 1 }; }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { value, dropped: 1 };
  let dropped = 0;
  const take = <K extends keyof Appearance>(key: K, ok: (v: unknown) => boolean) => {
    if (!Object.hasOwn(data, key)) return;
    const v = (data as Record<string, unknown>)[key];
    if (ok(v)) (value as unknown as Record<string, unknown>)[key] = v;
    else dropped++;
  };
  const id = (v: unknown) => typeof v === 'string' && /^[a-z0-9.-]+\/[a-zA-Z0-9-]+$/.test(v);
  take('mode', (v) => MODES.includes(v as Mode));
  take('dark', id);
  take('light', id);
  take('swap', (v) => typeof v === 'boolean');
  take('scale', (v) => inRange(v, LIMITS.scale));
  take('price', (v) => inRange(v, LIMITS.price));
  take('density', (v) => inRange(v, LIMITS.density));
  take('radius', (v) => inRange(v, LIMITS.radius));
  take('flash', (v) => inRange(v, LIMITS.flash));
  take('fontUi', (v) => FONT_CHOICES.includes(v as FontChoice));
  take('fontNum', (v) => FONT_CHOICES.includes(v as FontChoice));
  const known = new Set(['mode', 'dark', 'light', 'swap', 'scale', 'price', 'density', 'radius', 'flash', 'fontUi', 'fontNum', 'colors', 'ver']);
  dropped += Object.keys(data).filter((k) => !known.has(k)).length;
  const colors = (data as Record<string, unknown>).colors;
  if (colors !== undefined) {
    if (typeof colors !== 'object' || colors === null || Array.isArray(colors)) dropped++;
    else {
      for (const [theme, set] of Object.entries(colors)) {
        if (!id(theme) || typeof set !== 'object' || set === null || Array.isArray(set)) { dropped++; continue; }
        const keep: Record<string, string> = {};
        for (const [name, v] of Object.entries(set)) {
          // 自訂的顏色只收實際的值（取色器只寫 #rrggbb[aa]）：var() 會繞圈或互指，瀏覽器裡失效（第二輪審查的小 2）
          if (isThemeToken(name) && THEME_TOKENS[name] === 'color' && tokenValueOk('color', v) && parseColor(v as string) !== undefined && isColor(v as string)) keep[name] = v as string;
          else dropped++;
        }
        if (Object.keys(keep).length) value.colors[theme] = keep;
      }
    }
  }
  // 「沉穩」之前存的（沒有 ver）：那時只有一套主題，存著的「標準」不是使用者選的，換成現在的預設（沉穩），所有裝置一起換。
  // 在標準上自訂過顏色的留在標準（那是調過的）。之後在設定頁選標準的存成 ver 2，不會再被換掉。
  if (!Object.hasOwn(data, 'ver')) {
    for (const key of ['dark', 'light'] as const) {
      const next = OLD_DEFAULTS[value[key]];
      if (next && !value.colors[value[key]]) value[key] = next;
    }
  }
  value.ver = 2;
  return { value, dropped };
}

/** 現在用哪個主題：跟著系統時看系統是不是深色；選的主題沒有了（模組拿掉）就用內建的。 */
export function pickTheme(themes: readonly ThemeDef[], a: Appearance, systemDark: boolean): ThemeDef {
  const scheme = a.mode === 'system' ? (systemDark ? 'dark' : 'light') : a.mode;
  const wanted = scheme === 'dark' ? a.dark : a.light;
  const fallback = scheme === 'dark' ? DEFAULT_DARK : DEFAULT_LIGHT;
  return themes.find((t) => t.id === wanted && t.scheme === scheme) ?? themes.find((t) => t.id === fallback) ?? themes.find((t) => t.scheme === scheme) ?? themes[0]!;
}

/** 漲跌對調時，畫面上的 token 其實存在對面那一個（設定頁改「漲」的顏色，存到的是原本的「跌」）。 */
export function storedToken(a: Pick<Appearance, 'swap'>, token: ThemeToken): ThemeToken {
  if (!a.swap) return token;
  for (const [x, y] of UP_DOWN_PAIRS) { if (token === x) return y; if (token === y) return x; }
  return token;
}

const px = (value: string | undefined) => Number.parseFloat(value ?? '');
const round = (n: number) => Math.round(n * 2) / 2;

/**
 * 主題加上自訂，每個樣式變數最後的值（套到畫面上的就是這一份）。
 * 整個 App 同一種字型（docs/plans/ui-design.md〈整體原則〉，手機與電腦一樣）：數字字型照主題時改用介面的字型
 * （等寬數字由各處的 font-variant-numeric 給），不用「0 中間有斜線」的等寬字型；設定頁自己選了等寬的照選的。
 */
export function computeTokens(theme: ThemeDef, a: Appearance): Record<ThemeToken, string> {
  const v = { ...TOKEN_DEFAULTS, ...theme.tokens } as Record<ThemeToken, string>;
  for (const [name, value] of Object.entries(a.colors[theme.id] ?? {})) if (isThemeToken(name) && THEME_TOKENS[name] === 'color') v[name] = value;
  // 顏色的 var() 先換成實際的值：主題寫 --chart-up: var(--up) 時，漲跌對調才不會換兩次等於沒換（審查 M2），對比與取色器也讀得懂
  const colors = Object.fromEntries(COLOR_TOKENS.map((c) => [c, resolveVar(v, c)]));
  for (const c of COLOR_TOKENS) if (colors[c] !== undefined) v[c] = colors[c]!;
  if (a.swap) for (const [x, y] of UP_DOWN_PAIRS) [v[x], v[y]] = [v[y], v[x]];
  // 字型換成實際的字型清單（不用 var()）：主題寫 --font-ui: var(--font-num) 時，數字選「和介面一樣」不會兩個互指（審查的小 1）
  const themeUi = resolveVar(v, '--font-ui') ?? SYSTEM_FONT;
  if (a.fontUi !== 'theme') v['--font-ui'] = a.fontUi === 'mono' ? MONO_FONT : SYSTEM_FONT;
  v['--font-num'] = a.fontNum === 'mono' ? MONO_FONT : a.fontUi === 'theme' ? themeUi : v['--font-ui'];
  if (a.scale !== 1) for (const t of FONT_SIZE_TOKENS) { const n = px(v[t]); if (Number.isFinite(n)) v[t] = `${round(n * a.scale)}px`; }
  if (a.price !== undefined) v['--fs-price'] = `${a.price}px`;
  if (a.density !== 1) for (const t of ['--cell-pad-y', '--cell-pad-x'] as const) { const n = px(v[t]); if (Number.isFinite(n)) v[t] = `${round(n * a.density)}px`; }
  if (a.radius !== undefined) { v['--radius-sm'] = `${a.radius}px`; v['--radius-md'] = `${Math.round((a.radius * 4) / 3)}px`; }
  if (a.flash !== undefined) v['--flash-duration'] = `${a.flash}s`;
  return v;
}

/** 取色器用的 #rrggbb 與透明度（0～1）；讀不懂的當黑色不透明。 */
export function splitColor(rgba: [number, number, number, number] = [0, 0, 0, 1]): { hex: string; alpha: number } {
  const h = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0');
  return { hex: `#${h(rgba[0])}${h(rgba[1])}${h(rgba[2])}`, alpha: Math.round(rgba[3] * 100) / 100 };
}

/** 取色器的 #rrggbb 加上透明度：不透明的照原樣，半透明的寫成 #rrggbbaa；不是 #rrggbb 的回 undefined。 */
export function joinColor(hex: string, alpha: number): string | undefined {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return undefined;
  const a = Math.min(1, Math.max(0, alpha));
  return a >= 1 ? hex.toLowerCase() : `${hex.toLowerCase()}${Math.round(a * 255).toString(16).padStart(2, '0')}`;
}
