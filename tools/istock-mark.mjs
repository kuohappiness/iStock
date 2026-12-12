// iStock 的圖示圖案（使用者 2026-12-12 選的電腦版草稿 P05-C 左上角那個）：三條圓頭的斜線（冰藍、白、冰藍）＋右上一顆冰藍圓點。
// 只回傳 SVG 文字、不用任何套件：tools/make-icons.mjs 拿它畫成 PNG 與 ICO，專案總覽網頁的分頁圖示也用它（assets/icons/favicon.svg）。
// 改圖案改這裡，再跑 node tools/make-icons.mjs，產生的檔一起 commit。

export const BLUE = '#7AB8FF';
export const WHITE = '#F2F4F8';
/** 底色方塊的顏色：和 App 深色主題的底色同一系（modules/theme-pro）。 */
export const TILE = '#0F1115';
/** 右下角「關著」的灰色版本。 */
export const GREY = { side: '#6E747D', middle: '#A9AEB6' };

/** 原圖的座標（viewBox 0 0 30 30）。圖案的外框約 x 1～27.6、y 3～24.6。 */
const STROKES = [['M2.5 21.5L9.5 8.5', 'side'], ['M9 23L19 4.7', 'middle'], ['M17.1 22.5L22 13.5', 'side']];
const DOT = { cx: 25.7, cy: 6.65, r: 1.85 };
const BOX = { cx: 14.3, cy: 13.8, width: 26.6 };
const STROKE = 3.2;

/**
 * 一張正方形的圖示（viewBox 0 0 100 100）。
 * - tile：底色（false＝透明，只有圖案）。radius：底色的圓角，相對邊長（0～0.5）。
 * - inset：圖案的寬佔整張的比例（Android 會裁成圓形的那張要留安全範圍，用小一點的）。
 * - weight：線條粗細的倍數（小尺寸加粗一點比較清楚）。
 * - colors：{ side, middle }，預設冰藍＋白。opacity：圖案的透明度（正在處理時閃爍用）。
 */
export function markSvg({ tile = TILE, radius = 0.22, inset = 0.66, weight = 1, colors = { side: BLUE, middle: WHITE }, opacity = 1 } = {}) {
  const scale = (100 * inset) / BOX.width;
  const dx = 50 - BOX.cx * scale;
  const dy = 50 - BOX.cy * scale;
  const background = tile ? `<rect width="100" height="100" rx="${round(radius * 100)}" fill="${tile}"/>` : '';
  const lines = STROKES.map(([d, part]) => `<path d="${d}" stroke="${colors[part]}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${background}`
    + `<g transform="translate(${round(dx)} ${round(dy)}) scale(${round(scale)})" opacity="${opacity}">`
    + `<g fill="none" stroke-width="${round(STROKE * weight)}" stroke-linecap="round" stroke-linejoin="round">${lines}</g>`
    + `<circle cx="${DOT.cx}" cy="${DOT.cy}" r="${round(DOT.r * weight)}" fill="${colors.side}"/></g></svg>\n`;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}
