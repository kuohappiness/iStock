// 產生 Windows 用的圖示（installer/istock-panel.ps1 的控制面板與桌面捷徑，安裝說明第 16 步）：放在 assets/icons/
// （偵測器只准二進位檔放那裡）。圖案和網頁 App 的圖示（tools/make-icons.mjs）同一個：深色底、三根 K 棒（紅漲綠跌），
// 這裡用向量畫、加漸層與反鋸齒，小尺寸也清楚。
// - istock.ico：程式本身（桌面捷徑、工作列）。16～256 像素。
// - istock-on.ico、istock-off.ico、istock-busy.ico：右下角通知區的狀態圖示，只有三根單色 K 棒、沒有底（使用者 2026-12-11 選的樣子）：
//   金色是伺服器開著、灰色是關著、淡金色是正在處理（面板會讓它和金色交替閃）。
// 用 repo 已經裝的 Playwright（Chromium）把 SVG 畫到 canvas 取像素，再自己寫成 ICO：256 像素那張存 PNG，
// 其餘存 32 位元的點陣（.NET 的 System.Drawing.Icon 讀小尺寸的 PNG 不可靠）。
// 用法：node tools/make-desktop-icons.mjs（改了圖案再跑一次，結果一起 commit）
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';

const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'assets/icons');

/** 通知區的圖案：三根單色 K 棒，透明底，裁到 K 棒的範圍讓 16 像素也看得清楚。color：K 棒的顏色；opacity：整體透明度。 */
export function traySvg(color, opacity = 1) {
  const candle = (x, wickTop, bodyTop, bodyBottom, wickBottom) =>
    `<rect x="${x + 6}" y="${wickTop}" width="4" height="${wickBottom - wickTop}" rx="2"/>` +
    `<rect x="${x}" y="${bodyTop}" width="16" height="${bodyBottom - bodyTop}" rx="2.5"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="14 11 72 72">
  <g fill="${color}" opacity="${opacity}">
    ${candle(19, 40, 50, 72, 80)}
    ${candle(42, 22, 32, 62, 70)}
    ${candle(65, 14, 20, 44, 56)}
  </g>
</svg>`;
}

/** 程式圖示（座標 0～100）：深色圓角底、紅漲綠跌的三根 K 棒。 */
export function svg() {
  const candle = (x, wickTop, bodyTop, bodyBottom, wickBottom, fill) =>
    `<rect x="${x + 5.2}" y="${wickTop}" width="3.6" height="${wickBottom - wickTop}" rx="1.8" fill="#c9cdd6"/>` +
    `<rect x="${x}" y="${bodyTop}" width="14" height="${bodyBottom - bodyTop}" rx="2.5" fill="url(#${fill})"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#262a33"/><stop offset="1" stop-color="#0b0c10"/></linearGradient>
    <linearGradient id="up" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff6b6b"/><stop offset="1" stop-color="#d93636"/></linearGradient>
    <linearGradient id="down" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#36dc92"/><stop offset="1" stop-color="#15975c"/></linearGradient>
    <linearGradient id="shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.16"/><stop offset="0.5" stop-color="#ffffff" stop-opacity="0"/></linearGradient>
  </defs>
  <rect x="3" y="3" width="94" height="94" rx="22" fill="url(#bg)"/>
  <rect x="3.75" y="3.75" width="92.5" height="92.5" rx="21.3" fill="none" stroke="url(#shine)" stroke-width="1.5"/>
  ${candle(20, 40, 50, 72, 80, 'down')}
  ${candle(43, 22, 32, 62, 70, 'up')}
  ${candle(66, 14, 20, 44, 56, 'up')}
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
  'istock.ico': { source: svg(), sizes: [16, 20, 24, 32, 40, 48, 64, 256] },
  'istock-on.ico': { source: traySvg('#f2b33d'), sizes: [16, 20, 24, 32, 40, 48] },
  'istock-off.ico': { source: traySvg('#8a8a8a'), sizes: [16, 20, 24, 32, 40, 48] },
  'istock-busy.ico': { source: traySvg('#f2b33d', 0.4), sizes: [16, 20, 24, 32, 40, 48] },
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
