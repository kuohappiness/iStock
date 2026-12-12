// 產生 iStock 的所有圖示，放在 repo 根目錄的 assets/icons/（偵測器只准二進位檔放那裡）。
// 圖案在 tools/istock-mark.mjs（使用者 2026-12-12 選的 P05-C 三條斜線），這裡只決定每個檔的底色、大小與顏色：
// - 網頁 App：icon-192.png、icon-512.png（圓角深色底、角外透明；瀏覽器分頁、安裝成 App），
//   icon-512-maskable.png（滿版底色、圖案縮在中間的安全範圍，Android 會裁成圓形），
//   apple-touch-icon.png（滿版底色，iOS 自己裁圓角；透明的角在 iOS 上是黑的）。打包時由 apps/web/vite.config.ts 複製過去。
// - favicon.svg：專案總覽網頁的分頁圖示（.github/workflows/pages.yml 用 --icon 帶進去）。
// - Windows（installer/istock-panel.ps1 的控制面板、桌面捷徑，安裝說明第 16 步）：
//   istock-mark.ico 是程式本身（桌面捷徑、視窗、工作列），16～256 像素。Windows 會照路徑快取捷徑的圖示，
//   換圖案時改檔名（istock.ico → istock-app.ico → istock-logo.ico → istock-mark.ico），重建捷徑才一定看得到新的。
//   istock-on.ico、istock-off.ico、istock-busy.ico 是右下角通知區的狀態：原色是開著、灰色是關著、淡色是正在處理（面板讓它和原色交替閃）。
//   都放在深色圓角底上：中間那條是白的，淺色的工作列或桌布上沒有底會看不到。右下角的圖案放大一點、線條加粗一點，16 像素也清楚。
// 用 repo 已經裝的 Playwright（Chromium）把 SVG 畫到 canvas 取像素，再自己寫成 PNG 與 ICO：ICO 裡 256 像素那張存 PNG，
// 其餘存 32 位元的點陣（.NET 的 System.Drawing.Icon 讀小尺寸的 PNG 不可靠）。
// 用法：node tools/make-icons.mjs（改了圖案再跑一次，結果一起 commit）
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';
import { GREY, markSvg } from './istock-mark.mjs';

const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'assets/icons');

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

const APP = markSvg();
const TRAY = { radius: 0.2, inset: 0.8, weight: 1.15 };
const ICONS = {
  'icon-192.png': { source: APP, size: 192 },
  'icon-512.png': { source: APP, size: 512 },
  'icon-512-maskable.png': { source: markSvg({ radius: 0, inset: 0.52 }), size: 512 },
  'apple-touch-icon.png': { source: markSvg({ radius: 0 }), size: 180 },
  'istock-mark.ico': { source: APP, sizes: [16, 20, 24, 32, 40, 48, 64, 256] },
  'istock-on.ico': { source: markSvg(TRAY), sizes: [16, 20, 24, 32, 40, 48] },
  'istock-off.ico': { source: markSvg({ ...TRAY, colors: GREY }), sizes: [16, 20, 24, 32, 40, 48] },
  'istock-busy.ico': { source: markSvg({ ...TRAY, opacity: 0.4 }), sizes: [16, 20, 24, 32, 40, 48] },
};

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  mkdirSync(OUT, { recursive: true });
  const write = (name, bytes) => {
    writeFileSync(join(OUT, name), bytes);
    console.log(`${name}：${bytes.length} 位元組`);
  };
  write('favicon.svg', Buffer.from(APP, 'utf8'));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const [name, { source, size, sizes }] of Object.entries(ICONS)) {
      if (size) {
        const [{ rgba }] = await rasterize(page, source, [size]);
        write(name, png(size, rgba));
      } else {
        write(name, ico(await rasterize(page, source, sizes)));
      }
    }
  } finally {
    await browser.close();
  }
}
