// 產生網頁 App 的圖示（docs/tasks/skeleton.md 5a 第 1 點）：iOS 主畫面要 PNG，放在 repo 根目錄的 assets/icons/
// （偵測器只准二進位檔放那裡），打包時由 apps/web/vite.config.ts 複製過去。
// 圖案是自己畫的：深色底、三根 K 棒（台股的習慣：紅漲綠跌）。只用 Node 內建的 zlib 寫 PNG，不裝套件。
// 用法：node tools/make-icons.mjs（改了圖案再跑一次，結果一起 commit）
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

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

/** RGBA 的像素陣列寫成 PNG。 */
function png(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 位元深度
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const BG = [15, 17, 21];
const UP = [230, 72, 72];
const DOWN = [38, 166, 110];
const WICK = [200, 204, 212];

/**
 * 畫一個圖示。maskable：整塊都是底色，圖案縮在中間 80% 的安全範圍內（Android 會裁成圓形）；
 * 一般的：圓角方形，角外透明（iOS 自己會裁圓角，透明的角在 iOS 上是黑的，所以 apple-touch-icon 也用滿版的底）。
 */
function draw(size, { maskable, fullBleed }) {
  const px = Buffer.alloc(size * size * 4);
  const s = size / 100;
  const radius = fullBleed || maskable ? 0 : 18 * s;
  const scale = maskable ? 0.8 : 1;
  const offset = (1 - scale) * 50;
  const set = (x, y, [r, g, b], a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
  };
  // 底：圓角方形（四個角外面透明）。
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = Math.min(Math.max(x + 0.5, radius), size - radius);
      const cy = Math.min(Math.max(y + 0.5, radius), size - radius);
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (radius === 0 || d <= radius) set(x, y, BG);
      else if (d <= radius + 1) set(x, y, BG, Math.round(255 * (radius + 1 - d)));
    }
  }
  // 三根 K 棒（座標用 0～100，maskable 時縮進安全範圍）。
  const rect = (x0, y0, x1, y1, color) => {
    const map = (v) => (offset + v * scale) * s;
    for (let y = Math.round(map(y0)); y < Math.round(map(y1)); y++) for (let x = Math.round(map(x0)); x < Math.round(map(x1)); x++) set(x, y, color);
  };
  const candle = (x, wickTop, bodyTop, bodyBottom, wickBottom, color) => {
    rect(x + 5.5, wickTop, x + 8.5, wickBottom, WICK);
    rect(x, bodyTop, x + 14, bodyBottom, color);
  };
  candle(20, 40, 50, 72, 80, DOWN);
  candle(43, 22, 32, 62, 70, UP);
  candle(66, 14, 20, 44, 56, UP);
  return png(size, px);
}

mkdirSync(OUT, { recursive: true });
const files = {
  'icon-192.png': draw(192, { maskable: false, fullBleed: false }),
  'icon-512.png': draw(512, { maskable: false, fullBleed: false }),
  'icon-512-maskable.png': draw(512, { maskable: true, fullBleed: true }),
  'apple-touch-icon.png': draw(180, { maskable: false, fullBleed: true }),
};
for (const [name, bytes] of Object.entries(files)) {
  writeFileSync(join(OUT, name), bytes);
  console.log(`${name}：${bytes.length} 位元組`);
}
