// DR-4-1 的量測（docs/tasks/drawing.md 第 4 段）：一檔 200 條線，滾輪縮放與左右拖圖各 30 秒，
// 畫線那一層每一格花多久（p95 ≤ 3 ms）、掉格率和沒有畫線那一層時比（差 ≤ 1 個百分點）。不是測試：印出數字，結果檔照它寫。
// 第 7 段在基準機用同一支（--cpu 不給，像素比照基準機的 150%）。
// 用法：node apps/web/e2e/drawing-perf.ts [--seconds 30] [--rounds 1] [--cpu 1] [--lines 200] [--kinds all]
// - 同一個測試頁（drawing/page.ts，假資料、虛構代號）、像素比 1.5（--force-device-scale-factor，〈平台事實〉）、視窗 1100×760。
// - 「沒有線」是不登記畫線那一層（noLayer）；「200 條」是假伺服器一開始就有 200 條（趨勢線、射線、跟著 K 棒的水平線各約三分之一，散在 120 根裡）。
// - 每一格的間隔：requestAnimationFrame 之間；超過 20 ms 算掉一格（60 Hz）。畫線那一層每一格：drawPerf（layer.ts 量畫面變了重算、draw、drawTop、軸標籤）。
// - 畫布真的把線畫成點（光柵化）是瀏覽器在這一格的最後才做，不在 drawPerf 裡：另外量整頁主執行緒的工作（CDP Performance 的 TaskDuration）÷ 格數，
//   200 條減掉沒有線的就是畫線多花的（含光柵化）。
// - 縮放：每一格送一下滾輪（0.5 秒換方向）；拖圖：真的滑鼠按著左右來回（每秒換方向）。
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import type { Drawing } from '@istock/sdk';
import { buildSurfacePage, openSurfacePage } from './surface/build.ts';
import type { DrawingPageConfig } from './drawing/page.ts';

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
};
const SECONDS = arg('seconds', 30);
const ROUNDS = arg('rounds', 1);
const CPU = arg('cpu', 1);
const LINES = arg('lines', 200);
/** 線的粗細（CSS 像素；第 5 段之後可以選 1～4）。 */
const WIDTH = arg('width', 1);
/** 線的種類：三種（第 4 段：趨勢線、射線、水平線）或 all（第 5 段 DR-5-2：八種輪流，含通道、矩形、文字、量尺、買賣點）。 */
const KINDS = ((i) => (i >= 0 ? process.argv[i + 1] : 'three'))(process.argv.indexOf('--kinds'));
/** 只量一種動作（找原因用）：--only 縮放、--only 拖圖。 */
const ONLY = ((i) => (i >= 0 ? { 縮放: '滾輪縮放', 拖圖: '左右拖圖' }[process.argv[i + 1]!] : undefined))(process.argv.indexOf('--only'));
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]! : NaN; };
const r2 = (x: number) => Math.round(x * 100) / 100;

/** 固定種子的亂數（每次量的線一樣）。 */
function random(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
function makeLines(bars: { start: number; high: number; low: number }[], n: number): Drawing[] {
  const rnd = random(42);
  const out: Drawing[] = [];
  const pick = () => Math.floor(rnd() * bars.length);
  for (let k = 0; k < n; k++) {
    const kinds = KINDS === 'all' ? (['trend', 'ray', 'hline', 'channel', 'rect', 'text', 'measure', 'mark'] as const) : (['trend', 'ray', 'hline'] as const);
    const kind = kinds[k % kinds.length]!;
    const i = pick();
    const j = Math.min(bars.length - 1, i + 3 + Math.floor(rnd() * 30));
    const price = (b: { high: number; low: number }) => Math.round(b.low + rnd() * (b.high - b.low));
    const one = { t: bars[i]!.start, p: price(bars[i]!) };
    const two = { t: bars[j]!.start, p: price(bars[j]!) };
    const points = kind === 'hline' || kind === 'text' || kind === 'mark' ? [one] : kind === 'channel' ? [one, two, { t: bars[j]!.start, p: two.p + 300 }] : [one, two];
    out.push({
      type: 'annotation', v: 0, id: k.toString(16).padStart(32, '0'), instrument: 'SIM:9101', kind, basis: 'raw', points,
      style: { color: `c${(k % (KINDS === 'all' ? 5 : 4)) + 1}`, width: WIDTH, dash: k % 5 === 0 ? 'dash' : 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 1, updatedAt: 1,
      ...(kind === 'text' ? { text: `測試文字 ${k}` } : {}), ...(kind === 'mark' ? { side: k % 2 ? 'sell' : 'buy' } : {}),
    } as unknown as Drawing);
  }
  return out;
}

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

const browser = await chromium.launch({ args: ['--force-device-scale-factor=1.5'] });
const built = await buildSurfacePage({ root: new URL('./drawing/', import.meta.url).pathname });
try {
  // 線擺在哪幾根：先開一頁讀 K 棒（還原日 K，日期與價格是原始的就好：線的基準寫 raw）
  const probe = await openSurfacePage(browser, built, { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], noLayer: true } as never);
  const bars = await probe.page.evaluate(() => window.D.surfaces.k1!.data()!.bars.map((b) => ({ start: b.start, high: b.high, low: b.low })));
  await probe.close();
  const lines = makeLines(bars, LINES);
  const cases: [string, DrawingPageConfig][] = [
    ['沒有畫線那一層', { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], noLayer: true }],
    [`${LINES} 條線`, { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], lines, perf: true }],
  ];
  const rows: { name: string; action: string; frames: number; slow: number; gapP95: number; layerP95: number; layerMax: number; drawn: number; task: number }[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    for (const [name, config] of cases) {
      for (const action of (['滾輪縮放', '左右拖圖'] as const).filter((x) => !ONLY || x === ONLY)) {
        log(round + 1, name, action);
        const { page, errors, close } = await openSurfacePage(browser, built, config as never);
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
          rows.push({ name, action, frames: gaps.length, slow: gaps.filter((g) => g > 20).length, gapP95: pct(gaps, 0.95), layerP95: pct(samples, 0.95), layerMax: Math.max(0, ...samples), drawn, task: task / gaps.length });
          if (errors.length) log('頁面錯誤', errors.length);
        } finally { await close(); }
      }
    }
  }
  console.log(`秒數 ${SECONDS}、CPU 降速 ${CPU} 倍、像素比 1.5、線寬 ${WIDTH}\n`);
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
