// DR-4-1 的量測（docs/tasks/drawing.md 第 4 段）：一檔 200 條線，滾輪縮放與左右拖圖各 30 秒，
// 畫線那一層每一格花多久（p95 ≤ 3 ms）、掉格率和沒有畫線那一層時比（差 ≤ 1 個百分點）。不是測試：印出數字，結果檔照它寫。
// 第 7 段在基準機用同一支：--browser msedge --headed（這台的 Edge、真的視窗與螢幕縮放，drawing/bench.ts）。
// 用法：node apps/web/e2e/drawing-perf.ts [--seconds 30] [--rounds 1] [--cpu 1] [--lines 200] [--width 1] [--colors 4] [--kinds all] [--browser msedge] [--headed]
// - 同一個測試頁（drawing/page.ts，假資料、虛構代號）、像素比 1.5（--force-device-scale-factor，〈平台事實〉；--headed 時用螢幕的縮放）、視窗 1100×760。
// - 「沒有線」是不登記畫線那一層（noLayer）；「200 條」是假伺服器一開始就有 200 條（趨勢線、射線、跟著 K 棒的水平線各約三分之一，散在 120 根裡）。
// - 每一格的間隔：requestAnimationFrame 之間；超過 20 ms 算掉一格（60 Hz）。畫線那一層每一格：drawPerf（layer.ts 量畫面變了重算、draw、drawTop、軸標籤）。
// - 畫布真的把線畫成點（光柵化）是瀏覽器在這一格的最後才做，不在 drawPerf 裡：另外量整頁主執行緒的工作（CDP Performance 的 TaskDuration）÷ 格數，
//   200 條減掉沒有線的就是畫線多花的（含光柵化）。
// - 縮放：每一格送一下滾輪（0.5 秒換方向）；拖圖：真的滑鼠按著左右來回（每秒換方向）。
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';
import { buildSurfacePage, openSurfacePage } from './surface/build.ts';
import type { DrawingPageConfig } from './drawing/page.ts';
import { ALL_KINDS, argOf, launchBench, makeLines, numArg, pixelRatio } from './drawing/bench.ts';

const SECONDS = numArg('seconds', 30);
const KINDS_ALL = argOf('kinds') === 'all';
const ROUNDS = numArg('rounds', 1);
const CPU = numArg('cpu', 1);
const LINES = numArg('lines', 200);
/** 線的粗細（CSS 像素：0.5、1、1.5、2、3、4）。 */
const WIDTH = numArg('width', 1);
/** 輪流用幾種顏色（1～8；沒給照線的種類：三種 4 色、八種 5 色）。 */
const COLORS = numArg('colors', KINDS_ALL ? 5 : 4);
/** 線的種類：三種（第 4 段：趨勢線、射線、水平線）或 all（第 5 段 DR-5-2：八種輪流，含通道、矩形、文字、量尺、買賣點）。 */
const KINDS = KINDS_ALL ? ALL_KINDS : undefined;
/** 只量一種動作（找原因用）：--only 縮放、--only 拖圖。 */
const ONLY = ((v) => (v ? { 縮放: '滾輪縮放', 拖圖: '左右拖圖' }[v] : undefined))(argOf('only'));
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]! : NaN; };
const r2 = (x: number) => Math.round(x * 100) / 100;

async function drag(page: Page, ms: number): Promise<number[]> {
  const box = await page.evaluate(() => window.D.paneBox('k1'));
  const y = box.y + box.height * 0.6;
  let x = box.x + box.width / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.evaluate(() => window.D.startFrames());
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const dir = Math.floor((Date.now() - t0) / 1000) % 2 === 0 ? 1 : -1;
    x += dir * 6;
    await page.mouse.move(x, y);
  }
  await page.mouse.up();
  return page.evaluate(() => window.D.stopFrames());
}

const { browser, context, label } = await launchBench();
const built = await buildSurfacePage({ root: fileURLToPath(new URL('./drawing/', import.meta.url)) });
try {
  // 線擺在哪幾根：先開一頁讀 K 棒（還原日 K，日期與價格是原始的就好：線的基準寫 raw）
  const probe = await openSurfacePage(browser, built, { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], noLayer: true } as never, context);
  const bars = await probe.page.evaluate(() => window.D.surfaces.k1!.data()!.bars.map((b) => ({ start: b.start, high: b.high, low: b.low })));
  await probe.close();
  const lines = makeLines(bars, LINES, { stroke: WIDTH, colors: COLORS, ...(KINDS ? { kinds: KINDS } : {}) });
  const cases: [string, DrawingPageConfig][] = [
    ['沒有畫線那一層', { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], noLayer: true }],
    [`${LINES} 條線`, { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], lines, perf: true }],
  ];
  let dpr = 0;
  const rows: { name: string; action: string; frames: number; slow: number; gapP95: number; layerP95: number; layerMax: number; drawn: number; task: number }[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    for (const [name, config] of cases) {
      for (const action of (['滾輪縮放', '左右拖圖'] as const).filter((x) => !ONLY || x === ONLY)) {
        log(round + 1, name, action);
        const { page, errors, close } = await openSurfacePage(browser, built, config as never, context);
        try {
          const cdp = await page.context().newCDPSession(page);
          if (CPU > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
          await cdp.send('Performance.enable');
          const taskMs = async () => ((await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration')?.value ?? 0) * 1000;
          if (config.lines) await page.waitForFunction((n) => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.items.length >= n * 0.9; }, config.lines.length, { timeout: 15_000 });
          await page.evaluate(() => { window.D.perf.samples.length = 0; window.D.perf.frame = undefined; });
          const task0 = await taskMs();
          const gaps = action === '滾輪縮放' ? await page.evaluate((ms) => window.D.zoomFrames('k1', ms), SECONDS * 1000) : await drag(page, SECONDS * 1000);
          const task = (await taskMs()) - task0;
          const samples = await page.evaluate(() => window.D.perf.samples.map((s) => s.ms));
          const drawn = config.lines ? await page.evaluate(() => { const r = window.D.layers.k1!.inspect(); return r.loaded ? r.items.length : 0; }) : 0;
          dpr = await pixelRatio(page);
          rows.push({ name, action, frames: gaps.length, slow: gaps.filter((g) => g > 20).length, gapP95: pct(gaps, 0.95), layerP95: pct(samples, 0.95), layerMax: Math.max(0, ...samples), drawn, task: task / gaps.length });
          if (errors.length) log('頁面錯誤', errors.length);
        } finally { await close(); }
      }
    }
  }
  console.log(`秒數 ${SECONDS}、CPU 降速 ${CPU} 倍、${label}、像素比 ${dpr}、線寬 ${WIDTH}、${COLORS} 種顏色\n`);
  console.log('| 輪 | 情況 | 動作 | 格數 | 每格間隔 p95 | 掉格（>20 ms） | 畫線那一層每格 p95 | 最慢一格 | 擺好的線 | 主執行緒工作（每格平均） |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  rows.forEach((r, i) => console.log(`| ${Math.floor(i / 4) + 1} | ${r.name} | ${r.action} | ${r.frames} | ${r2(r.gapP95)} ms | ${r2((r.slow / r.frames) * 100)}% | ${r.name.startsWith('沒有') ? '—' : `${r2(r.layerP95)} ms`} | ${r.name.startsWith('沒有') ? '—' : `${r2(r.layerMax)} ms`} | ${r.name.startsWith('沒有') ? '—' : r.drawn} | ${r2(r.task)} ms |`));
  // 合計：掉格率的差（百分點）
  for (const action of ['滾輪縮放', '左右拖圖']) {
    const sum = (name: string) => rows.filter((r) => r.action === action && r.name === name).reduce((a, r) => ({ frames: a.frames + r.frames, slow: a.slow + r.slow, task: a.task + r.task * r.frames }), { frames: 0, slow: 0, task: 0 });
    const none = sum(cases[0]![0]);
    const many = sum(cases[1]![0]);
    if (!none.frames) continue;
    console.log(`\n${action}：掉格率 ${r2((none.slow / none.frames) * 100)}% → ${r2((many.slow / many.frames) * 100)}%，差 ${r2(((many.slow / many.frames) - (none.slow / none.frames)) * 100)} 個百分點；主執行緒工作每格多 ${r2(many.task / many.frames - none.task / none.frames)} ms（含光柵化）`);
  }
} finally {
  await browser.close();
  built.dispose();
}
