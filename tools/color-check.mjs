// 寫死的顏色（docs/tasks/first-release-batch1.md 第 2 段 B1-2-1）：畫面的顏色只准定在樣式變數的檔，
// 外殼（apps/web）與模組（modules/*）的 CSS、Svelte、TypeScript 只讀變數。pnpm check 的 colors 那一項（tools/workspace-check.mjs）。
// 擋的寫法：
//   - CSS 的屬性值裡（CSS 檔、Svelte 的 <style>、style="…"、style:屬性="…"、fill、stroke 這類屬性）：# 加 3、4、6、8 位十六進位，
//     rgb( rgba( hsl( hsla( hwb( lab( lch( oklab( oklch( color(；吃顏色的屬性（color、background、border、fill⋯與自訂變數）的值裡的顏色名稱
//     （red、white 這類，含 Canvas、ButtonFace 這類系統顏色）。
//   - TypeScript（與 Svelte 的程式、{…} 裡的運算式）的字串：整個字串就是 # 加 3、4、6、8 位十六進位，或字串裡有 rgb( 這類寫法。
//     字串裡夾著 # 加數字的（例如「第 #12 筆」）不擋；註解與正規表示式不看。
//   - Svelte 標記裡其他屬性（value=、自訂元件的 upColor= 這類）整個值是色碼或有 rgb( 這類寫法；href、id 這類放錨點的屬性不算。
//     已知擋不到：程式裡組出來的 '1px solid ' + 色碼、el.style.color = 'red' 這種顏色名稱（規格只要求整個字串）。
// 不擋：選擇器（#add、:hover）、transparent、currentColor、inherit；變數定義檔（apps/web/src/styles/tokens.css 與 apps/web/src/styles/themes/）；
// 測試與量測的資料夾（e2e、tests：不是畫面，要寫顏色來比對）；node_modules、dist。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

const posixPath = (path) => path.split(sep).join('/');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'e2e', 'tests', 'test', '__tests__']);
const EXTENSIONS = new Set(['.css', '.svelte', '.ts']);
/** 變數定義檔：只有這裡准寫顏色。 */
export const DEFINITION_FILES = ['apps/web/src/styles/tokens.css'];
export const DEFINITION_DIRS = ['apps/web/src/styles/themes/'];

const HEX = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![0-9a-z_-])/i;
const WHOLE_HEX = /^#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})$/i;
const FUNCTION = /(?<![a-z0-9_-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
/** CSS 的顏色名稱（CSS Color 4 的 148 個，不含 transparent、currentColor）。 */
const NAMES = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue
chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki
darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise
darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod
gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral
lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey
lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen
mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive
olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple
rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey
snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen
canvas canvastext linktext visitedtext activetext buttonface buttontext buttonborder field fieldtext highlight highlighttext
selecteditem selecteditemtext mark marktext graytext accentcolor accentcolortext`.split(/\s+/));
/** 吃顏色的屬性：顏色名稱只在這些屬性的值裡算（font-family: Tan、grid-area: gold 這類不算）。自訂變數（--x）也算。 */
const COLOR_PROPERTY = /^(?:--|(?:-(?:webkit|moz|ms)-)?(?:color|background|border|outline|fill|stroke|stop-color|flood-color|lighting-color|caret-color|accent-color|column-rule|text-decoration|text-emphasis|text-fill-color|text-stroke|tap-highlight-color|box-shadow|text-shadow|scrollbar-color|filter|backdrop-filter|mask))/i;

/** CSS 的一個屬性值有沒有寫死的顏色；有的話回傳是哪一種。字串（字型名稱這類）先拿掉。 */
export function colorInCssValue(value, property = 'color') {
  const v = value.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""').replace(/url\([^)]*\)/gi, 'url()');
  const hex = HEX.exec(v);
  if (hex) return hex[0];
  const fn = FUNCTION.exec(v);
  if (fn) return fn[0];
  if (COLOR_PROPERTY.test(property)) for (const word of v.split(/[^a-zA-Z0-9_-]+/)) if (NAMES.has(word.toLowerCase())) return word;
  return undefined;
}

/** CSS 文字裡的宣告（屬性: 值）：以 ; 或 } 結尾的那一段才是宣告，以 { 結尾的是選擇器（#add、a:hover）。回傳 [行號, 屬性, 值]。 */
export function cssDeclarations(css, firstLine = 1) {
  // 註解換成同樣多的換行（行號才對得上）。
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const out = [];
  let start = 0;
  let depth = 0; // 括號裡的 ; 不算結尾（url(data:image/png;base64,…)）
  let quote = '';
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (ch !== undefined && (depth > 0 || (ch !== '{' && ch !== '}' && ch !== ';'))) continue;
    depth = 0;
    const segment = text.slice(start, i);
    if (ch !== '{') {
      const colon = segment.indexOf(':');
      if (colon > 0) {
        const property = segment.slice(0, colon).trim();
        const lead = segment.length - segment.trimStart().length;
        const line = firstLine + (text.slice(0, start + lead).match(/\n/g)?.length ?? 0);
        if (/^-?-?[a-zA-Z][a-zA-Z0-9-]*$/.test(property)) out.push([line, property, segment.slice(colon + 1)]);
      }
    }
    start = i + 1;
  }
  return out;
}

/** 後面接 / 時，那個 / 是正規表示式的開頭的字。 */
const REGEX_AFTER = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await']);

/** TypeScript 的字串：一個一個字讀，跳過註解；樣板字串的 ${…} 裡面照樣找字串。回傳 [起點, 字串（含引號）]。 */
export function stringLiterals(code) {
  const out = [];
  const braces = []; // 每一層 ${ 進去時，外面是樣板字串
  let i = 0;
  const readTemplate = () => { // i 在 ` 或 } 之後，讀到 ` 或 ${
    const start = i - 1;
    while (i < code.length) {
      const ch = code[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { i++; out.push([start, code.slice(start, i)]); return; }
      if (ch === '$' && code[i + 1] === '{') { out.push([start, code.slice(start, i) + '`']); i += 2; braces.push('template'); return; }
      i++;
    }
  };
  let prev = ''; // 上一個不是空白的字（字串與註解以外），用來分辨 / 是除號還是正規表示式的開頭
  let word = ''; // 上一個字是英文字時，那整個字（return /x/ 這類）
  while (i < code.length) {
    const ch = code[i];
    if (ch === '/' && code[i + 1] === '/') { while (i < code.length && code[i] !== '\n') i++; continue; }
    if (ch === '/' && code[i + 1] === '*') { const end = code.indexOf('*/', i + 2); i = end < 0 ? code.length : end + 2; continue; }
    if (ch === '/' && (prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || REGEX_AFTER.has(word))) {
      // 正規表示式：讀到沒跳脫、不在 […] 裡的 /，不看裡面（/\/*$/ 裡的 /* 不是註解）。
      let klass = false;
      for (i++; i < code.length && code[i] !== '\n'; i++) {
        if (code[i] === '\\') { i++; continue; }
        if (code[i] === '[') klass = true;
        else if (code[i] === ']') klass = false;
        else if (code[i] === '/' && !klass) break;
      }
      i++;
      prev = '/'; word = '';
      continue;
    }
    if (!/\s/.test(ch)) {
      if (/[\w$]/.test(ch)) word = /[\w$]/.test(prev) ? word + ch : ch;
      else word = '';
      prev = ch;
    }
    if (ch === "'" || ch === '"') {
      const start = i++;
      while (i < code.length && code[i] !== ch && code[i] !== '\n') i += code[i] === '\\' ? 2 : 1;
      i++;
      out.push([start, code.slice(start, i)]);
      continue;
    }
    if (ch === '`') { i++; readTemplate(); continue; }
    if (ch === '{') { braces.push('code'); i++; continue; }
    if (ch === '}') { i++; if (braces.pop() === 'template') readTemplate(); continue; }
    i++;
  }
  return out;
}

/** TypeScript 的字串（'…'、"…"、`…`）：整個就是色碼，或裡面有 rgb( 這類。回傳 [行號, 字串]。 */
export function colorStrings(code, firstLine = 1) {
  const out = [];
  for (const [index, literal] of stringLiterals(code)) {
    const inner = literal.slice(1, -1);
    if (WHOLE_HEX.test(inner.trim()) || FUNCTION.test(inner)) out.push([firstLine + lineOf(code, index) - 1, literal]);
  }
  return out;
}

/** Svelte 標記裡會被當成顏色的屬性（除了 style）。 */
const COLOR_ATTRIBUTE = /^(?:style:.+|fill|stroke|color|stop-color|flood-color|lighting-color)$/;

/** 值是錨點或元素名稱的屬性（href="#add" 不是顏色）。 */
const LINK_ATTRIBUTE = /^(?:href|xlink:href|id|for|name|aria-[\w-]+)$/;

/** text[from] 是 {：回傳對應的 } 之後的位置（中間的引號與巢狀的 {…} 照算）。 */
function expressionEnd(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
  }
  return text.length;
}

/** 標記裡最外層的 {…}：回傳 [裡面的起點, 裡面的程式]。 */
function expressions(text) {
  const out = [];
  for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i)) {
    const end = expressionEnd(text, i);
    out.push([i + 1, text.slice(i + 1, end - 1)]);
    i = end;
  }
  return out;
}

const lineOf = (text, index) => 1 + (text.slice(0, index).match(/\n/g)?.length ?? 0);

/** 一個檔的問題（path 是 repo 裡的相對路徑，只用來決定怎麼讀）。 */
export function checkColorText(path, text) {
  const problems = [];
  const css = (source, firstLine) => {
    for (const [line, property, value] of cssDeclarations(source, firstLine)) {
      const found = colorInCssValue(value, property);
      if (found) problems.push(`${path}:${line}: ${property} 寫死了顏色 ${found}，改用 tokens.css 的變數`);
    }
  };
  const value = (line, property, text) => {
    const found = colorInCssValue(text, property);
    if (found) problems.push(`${path}:${line}: ${property} 寫死了顏色 ${found}，改用 tokens.css 的變數`);
  };
  const ts = (source, firstLine) => {
    for (const [line, literal] of colorStrings(source, firstLine)) problems.push(`${path}:${line}: 字串 ${literal.slice(0, 40)} 是寫死的顏色，改從樣式變數讀`);
  };
  const ext = extname(path);
  if (ext === '.css') css(text, 1);
  else if (ext === '.ts') ts(text, 1);
  else if (ext === '.svelte') {
    // 塗白已經看過的段落（換成空白、留著換行，行號才對得上）。
    const blank = (t) => t.replace(/[^\n]/g, ' ');
    let rest = text;
    for (const m of text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
      css(m[1], lineOf(text, m.index + m[0].indexOf('>') + 1));
      rest = rest.slice(0, m.index) + blank(m[0]) + rest.slice(m.index + m[0].length);
    }
    for (const m of text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
      ts(m[1], lineOf(text, m.index + m[0].indexOf('>') + 1));
      rest = rest.slice(0, m.index) + blank(m[0]) + rest.slice(m.index + m[0].length);
    }
    // 標記：HTML 註解不看；屬性一個一個讀（值是 "…"、'…' 或 {…}），剩下的 {…} 是程式的運算式。
    rest = rest.replace(/<!--[\s\S]*?-->/g, blank);
    const ATTR = /\s([a-zA-Z_:][\w:.-]*)\s*=\s*(?=["'{])/g;
    let m;
    while ((m = ATTR.exec(rest))) {
      const name = m[1];
      const from = m.index + m[0].length;
      const close = rest[from] === '{' ? expressionEnd(rest, from) : rest.indexOf(rest[from], from + 1) + 1;
      const to = close > from ? close : rest.length;
      const raw = rest.slice(from, to);
      const line = lineOf(rest, m.index + 1);
      let plain = raw.slice(1, -1);
      for (const [at, code] of expressions(raw)) {
        ts(code, lineOf(rest, from + at));
        plain = plain.slice(0, at - 2) + ' '.repeat(code.length + 2) + plain.slice(at + code.length);
      }
      if (!raw.startsWith('{')) {
        if (name === 'style') css(`${plain};`, line);
        else if (COLOR_ATTRIBUTE.test(name)) value(line, name.startsWith('style:') ? name.slice(6) : name, plain);
        else if (!LINK_ATTRIBUTE.test(name) && (WHOLE_HEX.test(plain.trim()) || FUNCTION.test(plain))) problems.push(`${path}:${line}: 屬性 ${name} 寫死了顏色 ${plain.trim().slice(0, 40)}，改從樣式變數讀`);
      }
      rest = rest.slice(0, from) + blank(raw) + rest.slice(to);
      ATTR.lastIndex = to;
    }
    for (const [at, code] of expressions(rest)) ts(code, lineOf(rest, at));
  }
  return problems;
}

const isDefinition = (rel) => DEFINITION_FILES.includes(rel) || DEFINITION_DIRS.some((d) => rel.startsWith(d));

/** 外殼與模組的 CSS、Svelte、TypeScript 裡寫死的顏色。 */
export function checkColors(root) {
  const problems = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.isFile() || !EXTENSIONS.has(extname(entry.name))) continue;
      const rel = posixPath(relative(root, path));
      if (isDefinition(rel)) continue;
      problems.push(...checkColorText(rel, readFileSync(path, 'utf8')));
    }
  };
  for (const base of [join(root, 'apps/web'), join(root, 'modules')]) if (existsSync(base)) walk(base);
  return problems;
}
