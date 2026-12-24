// 畫線量測腳本共用（drawing-perf.ts、drawing-accept.ts）：產生假的線、開瀏覽器。只有虛構代號（SIM:9101 起）。
// 瀏覽器（畫線第 7 段，在基準機上量）：
// - 預設：Playwright 自己的 Chromium、無頭、像素比用 --force-device-scale-factor=1.5 裝成 150% 縮放（雲端量法，第 4 段）。
// - --browser msedge：用這台電腦裝好的 Edge（Windows 都有，不用另外下載瀏覽器）。
// - --headed：開真的視窗、不裝像素比，用這台電腦的螢幕縮放（基準機設 150%）與顯示卡；量的時候視窗不要被蓋住、不要縮小。
import { chromium } from 'playwright';
import type { Browser, BrowserContextOptions, Page } from 'playwright';
import { withStroke } from '@istock/sdk';
import type { Drawing } from '@istock/sdk';

export const argOf = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
export const numArg = (name: string, fallback: number) => { const v = argOf(name); return v === undefined ? fallback : Number(v); };
export const flag = (name: string) => process.argv.includes(`--${name}`);

export interface Bench {
  browser: Browser;
  /** 給 openSurfacePage 的第四個參數。 */
  context: BrowserContextOptions;
  /** 印在結果上面的一行。 */
  label: string;
}

export async function launchBench(): Promise<Bench> {
  const channel = argOf('browser');
  const headed = flag('headed');
  const browser = await chromium.launch({
    ...(channel ? { channel } : {}),
    headless: !headed,
    // 有視窗時用螢幕真的縮放、視窗放到最大（螢幕縮放 200% 時 1920×1080 只剩 960×540，固定的視窗大小放不下；基準機第一次跑遇到）
    args: headed ? ['--start-maximized'] : ['--force-device-scale-factor=1.5'],
  });
  const context: BrowserContextOptions = headed ? { viewport: null } : {};
  return { browser, context, label: `${channel ?? 'Playwright 的 Chromium'}、${headed ? '有視窗（螢幕的縮放）' : '無頭、裝成 150% 縮放'}` };
}

/** K 線畫布實際的點數 ÷ CSS 像素（--force-device-scale-factor 時 devicePixelRatio 讀起來還是 1，看畫布才準）。 */
export const pixelRatio = (page: Page): Promise<number> => page.evaluate(() => {
  const c = document.querySelector<HTMLCanvasElement>('.kl-chart canvas');
  return c && c.clientWidth ? Math.round((c.width / c.clientWidth) * 100) / 100 : devicePixelRatio;
});

/** 固定種子的亂數（每次量的線一樣）。 */
function random(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

export const THREE_KINDS = ['trend', 'ray', 'hline'] as const;
export const ALL_KINDS = ['trend', 'ray', 'hline', 'channel', 'rect', 'text', 'measure', 'mark'] as const;

/** n 條線，固定種子散在這些 K 棒裡；instruments 有好幾檔時輪流分給每一檔；colors 是輪流用幾種顏色、stroke 是粗細（0.5～4）。 */
export function makeLines(bars: { start: number; high: number; low: number }[], n: number, options: { kinds?: readonly string[]; stroke?: number; colors?: number; instruments?: readonly string[] } = {}): Drawing[] {
  const kinds = options.kinds ?? THREE_KINDS;
  const instruments = options.instruments ?? ['SIM:9101'];
  const colors = options.colors ?? (kinds.length > 3 ? 5 : 4);
  const rnd = random(42);
  const out: Drawing[] = [];
  const pick = () => Math.floor(rnd() * bars.length);
  for (let k = 0; k < n; k++) {
    const kind = kinds[k % kinds.length]!;
    const i = pick();
    const j = Math.min(bars.length - 1, i + 3 + Math.floor(rnd() * 30));
    const price = (b: { high: number; low: number }) => Math.round(b.low + rnd() * (b.high - b.low));
    const one = { t: bars[i]!.start, p: price(bars[i]!) };
    const two = { t: bars[j]!.start, p: price(bars[j]!) };
    const points = kind === 'hline' || kind === 'text' || kind === 'mark' ? [one] : kind === 'channel' ? [one, two, { t: bars[j]!.start, p: two.p + 300 }] : [one, two];
    out.push({
      type: 'annotation', v: 0, id: k.toString(16).padStart(32, '0'), instrument: instruments[k % instruments.length], kind, basis: 'raw', points,
      style: withStroke({ color: `c${(k % colors) + 1}`, width: 1, dash: k % 5 === 0 ? 'dash' : 'solid' }, options.stroke ?? 1), intervals: 'all', locked: false, hidden: false, revision: 1, updatedAt: 1,
      ...(kind === 'text' ? { text: `測試文字 ${k}` } : {}), ...(kind === 'mark' ? { side: k % 2 ? 'sell' : 'buy' } : {}),
    } as unknown as Drawing);
  }
  return out;
}
