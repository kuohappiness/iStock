// 畫線第 7 段（docs/tasks/drawing.md）：設計 1.2 除了縮放拖動（drawing-perf.ts）以外，在這台電腦上量得到的幾項，一次印出來。不是測試：印數字與過沒過，結果檔照它寫。
// 用法：node apps/web/e2e/drawing-accept.ts [--browser msedge] [--headed] [--times 20]
// - 拖線的延遲：選取一條趨勢線、按著拖，滑鼠動之後的第一格，線就在最後的位置（和 drawing.e2e.ts 的 DR-4-2 同一個比法），做 --times 次。
// - 第一次點工具到能畫：這一檔沒有線（畫線的程式還沒載入），點趨勢線工具到工具亮起來（drawPerf.toolReady），每次開新的一頁，做 5 次。
//   測試頁的檔案從這台電腦的硬碟回（不經網路）：量的是載入、編譯畫線的程式；真的 App 從伺服器下載，另外加網路的時間（同一個私人網路約幾毫秒）。
// - 記憶體：全部股票合計 1,000 條線（50 檔各 20 條，這一檔的 20 條畫在圖上），和沒有畫線那一層比（假伺服器兩邊都拿著同樣的線），
//   整理過記憶體（GC）之後的 JS 用量差多少，含畫線的程式本身；另外印只算線的（減掉 1 條線時的）。做 3 次取中位數。
// - 程式大小：apps/web/dist 打包過（pnpm build:web 或一鍵更新）時，mod-drawing* 的 gzip 合計。
// 測試頁、虛構代號、假伺服器在頁面裡（drawing/page.ts），不連伺服器、不用配對。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { Page } from 'playwright';
import type { Drawing } from '@istock/sdk';
import { buildSurfacePage, openSurfacePage } from './surface/build.ts';
import type { DrawingPageConfig } from './drawing/page.ts';
import { launchBench, makeLines, numArg, pixelRatio } from './drawing/bench.ts';

const TIMES = numArg('times', 20);
const DIST = fileURLToPath(new URL('../dist/assets/', import.meta.url));
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)] ?? NaN; };
const r1 = (x: number) => Math.round(x * 10) / 10;
const ok = (pass: boolean) => (pass ? '過' : '沒過');

const ONE = (extra: Partial<DrawingPageConfig> = {}): DrawingPageConfig => ({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], ...extra });
/** 畫線那一層的位置（畫線的程式一定已經載入）。 */
const inspect = async (page: Page) => {
  const r = await page.evaluate(() => window.D.layers.k1!.inspect());
  if (!r.loaded) throw new Error('畫線的程式還沒載入');
  return r;
};
const frames = (page: Page, n: number) => page.evaluate((k) => new Promise<void>((resolve) => {
  let left = k;
  const tick = () => { if (--left <= 0) resolve(); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}), n);

const { browser, context, label } = await launchBench();
const built = await buildSurfacePage({ root: fileURLToPath(new URL('./drawing/', import.meta.url)) });
const open = (config: DrawingPageConfig) => openSurfacePage(browser, built, config as never, context);
const rows: string[] = [];
try {
  const probe = await open(ONE({ noLayer: true }));
  const bars = await probe.page.evaluate(() => window.D.surfaces.k1!.data()!.bars.map((b) => ({ start: b.start, high: b.high, low: b.low })));
  const dpr = await pixelRatio(probe.page);
  await probe.close();

  // 1. 拖線的延遲
  log('拖線的延遲');
  {
    // 線畫在最新的那幾根（一定在畫面上；視窗小、螢幕縮放大時，散在 120 根裡的線可能在畫面外，基準機第一次跑就遇到），價格在 K 棒高低的中間
    const n = bars.length;
    const at = (i: number) => ({ t: bars[i]!.start, p: Math.round((bars[i]!.high + bars[i]!.low) / 2) });
    const visible = { ...makeLines(bars, 1, { kinds: ['trend'] })[0]!, points: [at(n - 14), at(n - 6)] } as Drawing;
    const { page, close } = await open(ONE({ lines: [visible] }));
    try {
      await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.items.length === 1; }, undefined, { timeout: 15_000 });
      const box = await page.evaluate(() => window.D.paneBox('k1'));
      log(`K 線那一格 ${Math.round(box.width)}×${Math.round(box.height)}`);
      let same = 0;
      let missed = 0;
      let revision = 1;
      for (let i = 0; i < TIMES; i++) {
        const r0 = await inspect(page);
        const [a, b] = r0.items[0]!.anchors as { x: number; y: number }[];
        const mid = { x: box.x + (a!.x + b!.x) / 2, y: box.y + (a!.y + b!.y) / 2 };
        // 往圖的中間拖（拖出 K 線那一格就不是拖線了）
        const dir = mid.y > box.y + box.height / 2 ? -1 : 1;
        await page.mouse.move(mid.x, mid.y);
        await page.mouse.down();
        await page.mouse.move(mid.x + 10 * dir, mid.y + 6 * dir, { steps: 3 });
        await page.evaluate(() => window.D.sampleAfterNextMove(['k1']));
        await page.mouse.move(mid.x + 25 * dir, mid.y + 15 * dir);
        const first = await page.evaluate(() => window.D.pending) as { anchors: unknown }[];
        await frames(page, 4);
        const settled = (await inspect(page)).items[0]!.anchors;
        if (JSON.stringify(first[0]!.anchors) === JSON.stringify(settled)) same++;
        await page.mouse.up();
        // 沒拖到線（按到別的東西）：這一次不算，記下來
        const moved = await page.waitForFunction((rev) => (window.D.server.lines()[0]?.revision ?? 0) > rev, revision, { timeout: 3_000 }).then(() => true, () => false);
        if (moved) revision = (await page.evaluate(() => window.D.server.lines()[0]!.revision));
        else { missed++; if (JSON.stringify(first[0]!.anchors) === JSON.stringify(settled)) same--; }
        await page.keyboard.press('Escape'); // 取消選取，選取的小工具列不擋下一次
        await frames(page, 2);
      }
      const tried = TIMES - missed;
      rows.push(`| 拖線的延遲 | 滑鼠動之後的第一格線就在新位置 | ${same} / ${tried} 次在新位置${missed ? `（另有 ${missed} 次沒拖到線，不算）` : ''} | ${ok(tried > 0 && same === tried)} |`);
    } finally { await close(); }
  }

  // 2. 第一次點工具到能畫
  log('第一次點工具');
  {
    const ms: number[] = [];
    for (let i = 0; i < 5; i++) {
      const { page, close } = await open(ONE({ perf: true }));
      try {
        await page.locator('.surface-panel[data-key="k1"] .dr-tools').waitFor({ state: 'visible', timeout: 10_000 });
        await page.waitForTimeout(300);
        if ((await page.evaluate(() => window.D.chunks())).some((u) => u.includes('core'))) throw new Error('沒有線時畫線的程式已經載入了');
        ms.push(await page.evaluate(() => new Promise<number>((resolve) => {
          const b = document.querySelector<HTMLButtonElement>('.surface-panel[data-key="k1"] .dr-tool[data-tool="trend"]')!;
          const t0 = performance.now();
          new MutationObserver((_, o) => { if (b.classList.contains('active')) { o.disconnect(); resolve(performance.now() - t0); } }).observe(b, { attributes: true });
          b.click();
        })));
      } finally { await close(); }
    }
    rows.push(`| 第一次點工具到能畫 | ≤ 100 毫秒 | ${ms.map(r1).join('、')} 毫秒（最慢 ${r1(Math.max(...ms))}） | ${ok(Math.max(...ms) <= 100)} |`);
  }

  // 3. 記憶體：1,000 條線
  log('記憶體');
  {
    const instruments = Array.from({ length: 50 }, (_, i) => `SIM:${9101 + i}`);
    const thousand = makeLines(bars, 1000, { instruments });
    const heap = async (config: DrawingPageConfig) => {
      const { page, close } = await open(config);
      try {
        if (!config.noLayer) await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.items.length >= 1; }, undefined, { timeout: 15_000 });
        await frames(page, 10);
        await page.waitForTimeout(500);
        const cdp = await page.context().newCDPSession(page);
        for (let i = 0; i < 3; i++) await cdp.send('HeapProfiler.collectGarbage');
        return (await cdp.send('Runtime.getHeapUsage')).usedSize / 1024 / 1024;
      } finally { await close(); }
    };
    // 假伺服器在同一頁裡，它手上那 1,000 條也算在這一頁的記憶體：比的兩邊假伺服器都有同樣的線，只差有沒有畫線那一層
    const total: number[] = [];
    const lines: number[] = [];
    for (let i = 0; i < 3; i++) {
      const none = await heap(ONE({ noLayer: true, lines: thousand }));
      const many = await heap(ONE({ lines: thousand }));
      const oneNone = await heap(ONE({ noLayer: true, lines: thousand.slice(0, 1) }));
      const one = await heap(ONE({ lines: thousand.slice(0, 1) }));
      total.push(many - none);
      lines.push((many - none) - (one - oneNone));
    }
    const mb = median(total);
    rows.push(`| 記憶體 | 1,000 條線多用 ≤ 1 MB | ${total.map((d) => d.toFixed(2)).join('、')} MB（中位數 ${mb.toFixed(2)}，含畫線的程式；只算線約 ${median(lines).toFixed(2)} MB） | ${ok(mb <= 1)} |`);
  }

  // 4. 程式大小
  if (existsSync(DIST)) {
    const files = readdirSync(DIST).filter((f) => f.startsWith('mod-drawing'));
    const total = files.reduce((a, f) => a + gzipSync(readFileSync(join(DIST, f))).length, 0) / 1024;
    rows.push(`| 程式大小 | 壓縮後 ≤ 33 KB | ${total.toFixed(1)} KB（${files.length} 個檔） | ${ok(total <= 33 && files.length > 0)} |`);
  } else {
    rows.push('| 程式大小 | 壓縮後 ≤ 33 KB | 沒有打包過的 apps/web/dist，沒量 | — |');
  }

  console.log(`${label}、像素比 ${dpr}\n`);
  console.log('| 項目 | 標準 | 量到 | 結果 |');
  console.log('|---|---|---|---|');
  for (const r of rows) console.log(r);
} finally {
  await browser.close();
  built.dispose();
}
