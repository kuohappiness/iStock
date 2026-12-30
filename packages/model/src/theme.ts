// 主題與外觀（docs/tasks/first-release-batch1.md 第 5 段，docs/plans/core-formats.md 第 4 節的 provides.themes）：
// 主題能設哪些樣式變數、每個變數是哪一種值、值的寫法檢查、文字對比。伺服器（說明書檢查）與裝置（設定頁、套用主題）共用，不碰 DOM。
// 💡 值的檢查只收少數幾種寫法（不是完整的 CSS 語法）：寧可擋掉少見的寫法，也不讓一個值帶出別的 CSS（;、{、url( 這類）。

export type TokenKind = 'color' | 'length' | 'font' | 'time' | 'weight';

/** 主題能設的樣式變數（apps/web/src/styles/tokens.css 裡的，衍生的 --backdrop 與觸控輸入框的 --fs-touch-input 除外）。 */
export const THEME_TOKENS = {
  '--bg': 'color', '--panel': 'color', '--line': 'color', '--line-soft': 'color', '--text': 'color', '--text-strong': 'color', '--muted': 'color',
  '--control-bg': 'color', '--selected-bg': 'color', '--accent': 'color', '--warn': 'color', '--ok': 'color', '--error': 'color',
  '--danger-bg': 'color', '--on-danger': 'color',
  '--up': 'color', '--down': 'color', '--flat': 'color', '--limit-up': 'color', '--limit-down': 'color', '--on-limit': 'color', '--stale': 'color',
  '--flash-up': 'color', '--flash-down': 'color', '--on-flash': 'color',
  '--chart-bg': 'color', '--chart-text': 'color', '--chart-grid': 'color', '--chart-border': 'color', '--chart-up': 'color', '--chart-down': 'color',
  '--chart-volume-up': 'color', '--chart-volume-down': 'color', '--chart-ma': 'color',
  // 均線第 2～8 條（第 1 條是 --chart-ma；docs/tasks/ma-lines.md 3.6）
  '--chart-ma-2': 'color', '--chart-ma-3': 'color', '--chart-ma-4': 'color', '--chart-ma-5': 'color', '--chart-ma-6': 'color', '--chart-ma-7': 'color', '--chart-ma-8': 'color',
  // 畫線的 8 個顏色（線存 c1～c8；和均線的 8 色同一組、順序不同）
  '--draw-1': 'color', '--draw-2': 'color', '--draw-3': 'color', '--draw-4': 'color', '--draw-5': 'color', '--draw-6': 'color', '--draw-7': 'color', '--draw-8': 'color',
  // 交易分析（D-023）：自己的線、大盤的線、除息的點。選填，主題沒給的用 TOKEN_DEFAULTS
  '--analysis-own': 'color', '--analysis-market': 'color', '--analysis-dividend': 'color',
  '--chart-font': 'font', '--chart-font-size': 'length', '--font-ui': 'font', '--font-num': 'font',
  '--weight-normal': 'weight', '--weight-strong': 'weight', '--weight-bold': 'weight',
  '--fs-base': 'length', '--fs-sm': 'length', '--fs-md': 'length', '--fs-lg': 'length', '--fs-price': 'length',
  '--space-hair': 'length', '--space-3xs': 'length', '--space-2xs': 'length', '--space-xs': 'length', '--space-sm': 'length', '--space-md': 'length',
  '--space-lg': 'length', '--space-xl': 'length', '--space-2xl': 'length', '--space-3xl': 'length',
  '--cell-pad-y': 'length', '--cell-pad-x': 'length', '--radius-sm': 'length', '--radius-md': 'length', '--radius-pill': 'length',
  '--flash-duration': 'time',
} as const satisfies Record<string, TokenKind>;

export type ThemeToken = keyof typeof THEME_TOKENS;
export const COLOR_TOKENS = (Object.keys(THEME_TOKENS) as ThemeToken[]).filter((t) => THEME_TOKENS[t] === 'color');

/**
 * 顏色以外的預設值（tokens.css 的 :root 就是這些，加上內建主題預設的「沉穩（深色）」的顏色；tests 比對兩邊一樣）。
 * 主題一定要給齊所有顏色（深色、淺色不會混在一起）；其他沒給的用這裡的值。這裡有的顏色是選填：只能指到必填的顏色，不寫實際的值。
 */
export const TOKEN_DEFAULTS: Readonly<Partial<Record<ThemeToken, string>>> = {
  '--analysis-own': 'var(--accent)', '--analysis-market': 'var(--muted)', '--analysis-dividend': 'var(--chart-ma)',
  '--chart-font': 'var(--font-num)', '--chart-font-size': '12px',
  '--font-ui': 'system-ui, -apple-system, "Segoe UI", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif',
  '--font-num': 'ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "Roboto Mono", monospace',
  '--weight-normal': '400', '--weight-strong': '600', '--weight-bold': '700',
  '--fs-base': '13px', '--fs-sm': '12px', '--fs-md': '15px', '--fs-lg': '18px', '--fs-price': '26px',
  '--space-hair': '1px', '--space-3xs': '2px', '--space-2xs': '3px', '--space-xs': '4px', '--space-sm': '6px', '--space-md': '8px',
  '--space-lg': '10px', '--space-xl': '12px', '--space-2xl': '16px', '--space-3xl': '24px',
  '--cell-pad-y': '3px', '--cell-pad-x': '6px', '--radius-sm': '3px', '--radius-md': '4px', '--radius-pill': '999px',
  '--flash-duration': '0.4s',
};

/** 主題少一個就整套不收的顏色。之後要加顏色，放進 TOKEN_DEFAULTS 當選填，已有的主題才照收。 */
export const REQUIRED_COLORS = COLOR_TOKENS.filter((t) => TOKEN_DEFAULTS[t] === undefined);

/** 設定頁與對比提示用的名稱。 */
export const TOKEN_LABELS: Readonly<Partial<Record<ThemeToken, string>>> = {
  '--bg': '底色', '--panel': '面板底色', '--line': '框線', '--line-soft': '表格線', '--text': '文字', '--text-strong': '強調文字', '--muted': '次要文字',
  '--control-bg': '按鈕底色', '--selected-bg': '選取的列', '--accent': '重點色', '--warn': '提醒色', '--ok': '正常（連線）', '--error': '錯誤文字',
  '--danger-bg': '危險按鈕底色', '--on-danger': '危險按鈕的字',
  '--up': '漲', '--down': '跌', '--flat': '平盤', '--limit-up': '漲停', '--limit-down': '跌停', '--on-limit': '漲跌停的字', '--stale': '過時的報價',
  '--flash-up': '閃色（漲）', '--flash-down': '閃色（跌）', '--on-flash': '閃色上的字',
  '--chart-bg': 'K 線圖底色', '--chart-text': 'K 線圖刻度的字', '--chart-grid': 'K 線圖格線', '--chart-border': 'K 線圖框線',
  '--chart-up': 'K 線（漲）', '--chart-down': 'K 線（跌）', '--chart-volume-up': '成交量（漲）', '--chart-volume-down': '成交量（跌）', '--chart-ma': '均線（第 1 條）',
  '--chart-ma-2': '均線（第 2 條）', '--chart-ma-3': '均線（第 3 條）', '--chart-ma-4': '均線（第 4 條）', '--chart-ma-5': '均線（第 5 條）', '--chart-ma-6': '均線（第 6 條）', '--chart-ma-7': '均線（第 7 條）', '--chart-ma-8': '均線（第 8 條）',
  '--draw-1': '畫線（第 1 色）', '--draw-2': '畫線（第 2 色）', '--draw-3': '畫線（第 3 色）', '--draw-4': '畫線（第 4 色）', '--draw-5': '畫線（第 5 色）', '--draw-6': '畫線（第 6 色）', '--draw-7': '畫線（第 7 色）', '--draw-8': '畫線（第 8 色）',
  '--analysis-own': '自己的線', '--analysis-market': '大盤的線', '--analysis-dividend': '除息的點',
};

/** 設定頁〈顏色〉下面另外分組的：哪一頁用的。 */
export const COLOR_GROUPS: readonly { title: string; tokens: readonly ThemeToken[] }[] = [{ title: '交易分析', tokens: ['--analysis-own', '--analysis-market', '--analysis-dividend'] }];

/** 設定頁不列取色器的：還沒有畫面在用、改了看不到變化（審查的小 5）。交易分析的三個顏色：入口打開時拿掉。 */
export const UNUSED_TOKENS: readonly ThemeToken[] = ['--analysis-own', '--analysis-market', '--analysis-dividend'];

/** 「漲紅跌綠 ⇄ 漲綠跌紅」一起對調的變數（五檔的買價用 --up、賣價用 --down，跟著換）。 */
export const UP_DOWN_PAIRS: readonly (readonly [ThemeToken, ThemeToken])[] = [
  ['--up', '--down'], ['--limit-up', '--limit-down'], ['--flash-up', '--flash-down'], ['--chart-up', '--chart-down'], ['--chart-volume-up', '--chart-volume-down'],
];

/** 字級：整體縮放時一起變的。 */
export const FONT_SIZE_TOKENS: readonly ThemeToken[] = ['--fs-base', '--fs-sm', '--fs-md', '--fs-lg', '--fs-price', '--chart-font-size'];

export const isThemeToken = (name: string): name is ThemeToken => Object.hasOwn(THEME_TOKENS, name);

const FORBIDDEN = /[;{}<>\\@!]|\/\*|url\s*\(|expression\s*\(|image\s*\(|attr\s*\(/i;
const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const VAR = /^var\(\s*(--[a-z0-9-]+)\s*\)$/;
const PX = /^(\d{1,3}(?:\.\d{1,3})?)px$/;
const TIME = /^(\d{1,4}(?:\.\d{1,3})?)(s|ms)$/;
const FONT_ITEM = /^(?:"[\p{L}\p{N} ._-]{1,40}"|'[\p{L}\p{N} ._-]{1,40}'|-?[A-Za-z][A-Za-z0-9-]{0,40})$/u;

/**
 * 一個值的寫法對不對得上那一種（不碰 DOM；裝置上的顏色另外再用 CSS.supports 問瀏覽器）。
 * 顏色只收 parseColor 讀得懂的（#色碼、數字的 rgb()／rgba()、transparent）與指到別的顏色的 var()：
 * 對比提示與取色器都要讀得懂，讀不懂的等於沒檢查對比（審查 M3）。
 */
export function tokenValueOk(kind: TokenKind, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v || v.length > 200 || FORBIDDEN.test(v)) return false;
  const ref = VAR.exec(v)?.[1];
  if (ref) return isThemeToken(ref) && THEME_TOKENS[ref] === kind;
  switch (kind) {
    case 'color': return !/^color\(/i.test(v) && parseColor(v) !== undefined;
    case 'length': { const n = PX.exec(v)?.[1]; return n !== undefined && Number(n) <= 999; }
    case 'time': { const m = TIME.exec(v); return !!m && (m[2] === 's' ? Number(m[1]) : Number(m[1]) / 1000) <= 5; }
    case 'weight': return /^[1-9]00$/.test(v);
    case 'font': return v.split(',').every((item) => FONT_ITEM.test(item.trim()));
  }
}

// ---- 文字對比（WCAG 2：一般文字 4.5:1） ----

export type Rgba = [number, number, number, number];

const NUM = String.raw`(\d{1,3}(?:\.\d+)?)`;
const ALPHA = String.raw`(\d*\.?\d+)(%?)`;
// 逗號分開的透明度也用逗號、空白分開的透明度用 /（CSS 的兩種寫法不能混，第二輪審查的小 3）
const RGB_COMMA = new RegExp(String.raw`^rgba?\(\s*${NUM}\s*,\s*${NUM}\s*,\s*${NUM}\s*(?:,\s*${ALPHA}\s*)?\)$`);
const RGB_SPACE = new RegExp(String.raw`^rgba?\(\s*${NUM}\s+${NUM}\s+${NUM}\s*(?:/\s*${ALPHA}\s*)?\)$`);
const SRGB = /^color\(srgb\s+(\d*\.?\d+)\s+(\d*\.?\d+)\s+(\d*\.?\d+)(?:\s*\/\s*(\d*\.?\d+))?\s*\)$/;

/**
 * 讀得懂 #色碼、數字的 rgb()／rgba()（逗號或空白分開，透明度可以是 0～1 或百分比）、transparent；
 * 另外讀 color(srgb …)（瀏覽器算出來的樣式會用到，主題與自訂不收這種寫法）。讀不懂或超出範圍的回 undefined。
 */
export function parseColor(value: string): Rgba | undefined {
  const v = value.trim().toLowerCase();
  if (v === 'transparent') return [0, 0, 0, 0];
  if (HEX.test(v)) {
    let h = v.slice(1);
    if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    const n = (i: number) => Number.parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }
  const ok = (c: Rgba): Rgba | undefined => (c.every((x) => Number.isFinite(x)) && c.slice(0, 3).every((x) => x <= 255) && c[3] <= 1 ? c : undefined);
  const rgb = RGB_COMMA.exec(v) ?? RGB_SPACE.exec(v);
  if (rgb) return ok([Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4]) / (rgb[5] ? 100 : 1)]);
  const srgb = SRGB.exec(v);
  if (srgb) return ok([Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])]);
  return undefined;
}

/**
 * 主題的 var() 能不能解開：每個變數順著 var() 走到一個實際的值，不繞回自己（審查的小 1）。
 * tokens 是主題給的值，沒給的用 TOKEN_DEFAULTS；回傳繞圈或指到沒有值的那些變數。
 */
export function unresolvedVars(tokens: Readonly<Record<string, string>>): string[] {
  const merged: Record<string, string | undefined> = { ...TOKEN_DEFAULTS, ...tokens };
  const out: string[] = [];
  for (const name of Object.keys(merged)) if (resolveVar(merged, name) === undefined) out.push(name);
  return out;
}

/** 順著 var() 找到實際的值；繞圈、指到沒有值的回 undefined。 */
export function resolveVar(values: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const seen = new Set<string>();
  let current = name;
  for (;;) {
    if (seen.has(current)) return undefined;
    seen.add(current);
    const v = values[current];
    if (v === undefined) return undefined;
    const ref = VAR.exec(v.trim())?.[1];
    if (!ref) return v;
    current = ref;
  }
}

/** 半透明的顏色疊在不透明的底上。 */
export function overlay(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [top[0] * a + bottom[0] * (1 - a), top[1] * a + bottom[1] * (1 - a), top[2] * a + bottom[2] * (1 - a), 1];
}

function luminance([r, g, b]: Rgba): number {
  const lin = (x: number) => { const c = x / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrast(a: Rgba, b: Rgba): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

/** 一組「字 × 底」；底是半透明的（閃色）時，先疊在 under 上。 */
export interface ContrastPair { text: ThemeToken; back: ThemeToken; under?: ThemeToken; /** 圖上的線與點，不是字：3:1 就夠（WCAG 1.4.11）。 */ line?: true }

const TEXTS: ThemeToken[] = ['--text', '--muted', '--up', '--down', '--flat', '--stale', '--accent', '--warn', '--ok', '--error'];
const BACKS: ThemeToken[] = ['--bg', '--panel', '--control-bg', '--selected-bg'];

/** 畫面上真的會出現的字與底（設定頁的對比提示、主題的測試都用這一份）。閃色那幾組量的是閃色最濃那一刻。 */
export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  ...TEXTS.flatMap((text) => BACKS.map((back) => ({ text, back }))),
  { text: '--text-strong', back: '--control-bg' }, { text: '--on-danger', back: '--danger-bg' },
  { text: '--chart-text', back: '--chart-bg' },
  // 自選股漲停、跌停時成交價那一格：底色整格填滿、字反白
  { text: '--on-limit', back: '--limit-up' }, { text: '--on-limit', back: '--limit-down' },
  // 交易分析的線與點畫在面板底色上
  ...(['--analysis-own', '--analysis-market', '--analysis-dividend'] as const).map((text) => ({ text, back: '--panel' as const, line: true as const })),
  ...(['--flash-up', '--flash-down'] as const).flatMap((back) => (['--panel', '--selected-bg'] as const).map((under) => ({ text: '--on-flash' as const, back, under }))),
];

export interface ContrastProblem { pair: ContrastPair; ratio: number }

/**
 * 每一組字與底的對比，低於 min 的列出來。values 是算好的顏色（var() 先換掉）；讀不懂的那一組跳過。
 * 字或底本身是半透明的，先疊在面板底色上（再不透明的底也一樣）。
 */
export function contrastProblems(values: Readonly<Record<string, string | undefined>>, min = 4.5): ContrastProblem[] {
  const color = (t: ThemeToken): Rgba | undefined => {
    const v = resolveVar(values, t);
    return v === undefined ? undefined : parseColor(v);
  };
  const panel = color('--panel');
  const solid = (c: Rgba | undefined, under?: Rgba) => (c && c[3] < 1 ? (under ? overlay(c, under) : undefined) : c);
  const out: ContrastProblem[] = [];
  for (const pair of CONTRAST_PAIRS) {
    const base = solid(pair.under ? color(pair.under) : panel, panel);
    const back = solid(color(pair.back), base);
    const text = solid(color(pair.text), back);
    if (!back || !text) continue;
    const ratio = contrast(text, back);
    if (ratio < (pair.line ? min * 2 / 3 : min)) out.push({ pair, ratio });
  }
  return out;
}
