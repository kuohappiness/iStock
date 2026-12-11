// 產生 Windows 用的圖示（installer/istock-panel.ps1 的控制面板與桌面捷徑，安裝說明第 16 步）：放在 assets/icons/
// （偵測器只准二進位檔放那裡）。圖案是三根 K 棒、沒有底，金屬感的金色加淡淡的光暈（使用者 2026-12-12 選的樣子），
// 用向量畫、反鋸齒，小尺寸也清楚。
// - istock-logo.ico：程式本身（桌面捷徑、視窗、工作列）。16～256 像素。
//   Windows 會照路徑快取捷徑的圖示，換圖案時改檔名（istock.ico → istock-app.ico → istock-logo.ico），重建捷徑才一定看得到新的。
// - istock-on.ico、istock-off.ico、istock-busy.ico：右下角通知區的狀態圖示：
//   金色發光是伺服器開著、灰色不發光是關著、淡金色是正在處理（面板會讓它和金色交替閃）。
// 用 repo 已經裝的 Playwright（Chromium）把 SVG 畫到 canvas 取像素，再自己寫成 ICO：256 像素那張存 PNG，
// 其餘存 32 位元的點陣（.NET 的 System.Drawing.Icon 讀小尺寸的 PNG 不可靠）。
// 用法：node tools/make-desktop-icons.mjs（改了圖案再跑一次，結果一起 commit）
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';

const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'assets/icons');

const CANDLES = [[19, 40, 50, 72, 80], [42, 22, 32, 62, 70], [65, 14, 20, 44, 56]]; // x、影線頂、本體頂、本體底、影線底

export const GOLD = { light: '#ffdc80', mid: '#f8bb3a', dark: '#d98c10', edge: '#a65f00', glow: ['#ffb53a', '#ffa41f'] };
export const GREY = { light: '#e2e2e2', mid: '#b4b4b4', dark: '#858585', edge: '#4a4a4a', glow: null };

/**
 * 圖案（座標 0～100）：三根 K 棒，透明底。每根左亮右暗（像圓柱的金屬），本體上緣亮、下緣稍暗；
 * 深一階的細邊畫在本體底下只露出外緣，淺色背景也看得清楚；有 glow 時外面兩層光暈（貼身的暖光＋很淡的外暈）。
 * opacity：整體透明度（正在處理時閃爍用）。
 */
export function iconSvg(palette, opacity = 1) {
  const parts = ([x, wt, bt, bb, wb]) =>
    `<rect x="${x + 6}" y="${wt}" width="4" height="${bt - wt + 2}" rx="2"/><rect x="${x + 6}" y="${bb - 2}" width="4" height="${wb - bb + 2}" rx="2"/>` +
    `<rect x="${x}" y="${bt}" width="16" height="${bb - bt}" rx="3"/>`;
  const all = CANDLES.map(parts).join('');
  const metal = CANDLES.map(([x], i) => `<linearGradient id="m${i}" gradientUnits="userSpaceOnUse" x1="${x}" y1="0" x2="${x + 16}" y2="0">` +
    `<stop offset="0" stop-color="${palette.light}"/><stop offset="0.35" stop-color="${palette.mid}"/><stop offset="1" stop-color="${palette.dark}"/></linearGradient>`).join('');
  const glow = palette.glow
    ? `<g fill="${palette.glow[1]}" opacity="0.32" filter="url(#far)">${all}</g><g fill="${palette.glow[0]}" opacity="0.5" filter="url(#near)">${all}</g>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="8 5 84 84">
<defs>${metal}
<linearGradient id="v" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff8e0" stop-opacity="0.4"/><stop offset="0.22" stop-color="#fff8e0" stop-opacity="0"/><stop offset="0.7" stop-color="#3d2000" stop-opacity="0"/><stop offset="1" stop-color="#3d2000" stop-opacity="0.2"/></linearGradient>
<filter id="near" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="1.8"/></filter>
<filter id="far" x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="5.5"/></filter>
</defs>
<g opacity="${opacity}">${glow}
<g fill="${palette.edge}" fill-opacity="0.4" stroke="${palette.edge}" stroke-opacity="0.4" stroke-width="1.4">${all}</g>
${CANDLES.map((c, i) => `<g fill="url(#m${i})">${parts(c)}</g>`).join('')}
<g fill="url(#v)">${CANDLES.map(([x, , bt, bb]) => `<rect x="${x}" y="${bt}" width="16" height="${bb - bt}" rx="3"/>`).join('')}</g>
</g>
</svg>`;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 0);
  return Buffer.concat([head, data, crc]);
};

/** RGBA 像素（由上往下）寫成 PNG。 */
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** RGBA 像素寫成 ICO 裡的 32 位元點陣：BITMAPINFOHEADER（高度寫兩倍）、由下往上的 BGRA、全 0 的 AND 遮罩（透明度看 alpha）。 */
function dib(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4;
      const to = ((size - 1 - y) * size + x) * 4;
      pixels[to] = rgba[from + 2];
      pixels[to + 1] = rgba[from + 1];
      pixels[to + 2] = rgba[from];
      pixels[to + 3] = rgba[from + 3];
    }
  }
  const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
  header.writeUInt32LE(pixels.length + mask.length, 20);
  return Buffer.concat([header, pixels, mask]);
}

/** 多張圖（{ size, rgba }）包成一個 ICO。 */
export function ico(images) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  const bodies = images.map(({ size, rgba }) => (size >= 256 ? png(size, rgba) : dib(size, rgba)));
  const entries = [];
  let offset = 6 + 16 * images.length;
  images.forEach(({ size }, i) => {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(bodies[i].length, 8);
    e.writeUInt32LE(offset, 12);
    offset += bodies[i].length;
    entries.push(e);
  });
  return Buffer.concat([head, ...entries, ...bodies]);
}

/** 在瀏覽器把 SVG 畫成每個尺寸的 RGBA 像素。 */
async function rasterize(page, source, sizes) {
  const out = await page.evaluate(async ({ source, sizes }) => {
    const img = new Image();
    img.src = `data:image/svg+xml;base64,${btoa(source)}`;
    await img.decode();
    return sizes.map((size) => {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, size, size);
      return { size, data: Array.from(ctx.getImageData(0, 0, size, size).data) };
    });
  }, { source, sizes });
  return out.map(({ size, data }) => ({ size, rgba: Buffer.from(data) }));
}

const FILES = {
  'istock-logo.ico': { source: iconSvg(GOLD), sizes: [16, 20, 24, 32, 40, 48, 64, 256] },
  'istock-on.ico': { source: iconSvg(GOLD), sizes: [16, 20, 24, 32, 40, 48] },
  'istock-off.ico': { source: iconSvg(GREY), sizes: [16, 20, 24, 32, 40, 48] },
  'istock-busy.ico': { source: iconSvg(GOLD, 0.4), sizes: [16, 20, 24, 32, 40, 48] },
};

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const [name, { source, sizes }] of Object.entries(FILES)) {
      const bytes = ico(await rasterize(page, source, sizes));
      writeFileSync(join(OUT, name), bytes);
      console.log(`${name}：${bytes.length} 位元組`);
    }
  } finally {
    await browser.close();
  }
}
