// 量測用原型（不合併進 main）：自選股每列走勢簡圖的掉格與主執行緒忙碌時間。照 flash-measure.ts：壓力情境、CPU 降速 4 倍、60 秒。
// 用法：pnpm build:web && node apps/web/e2e/spark-measure.ts <off|svg-full|svg-tail|canvas> <檔數> <phone|desktop> [截圖檔]
import { devices } from 'playwright';
import type { PerfReport } from '@istock/sdk';
import { addToWatchlist, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';

const [mode = 'off', nArg = '100', view = 'phone', shot] = process.argv.slice(2);
const n = Number(nArg);
const server = await startServer({ instruments: 100, startAt: '12:40', extraArgs: ['--scenario', 'stress', '--subscription-limit', '120'] });
const browser = await launchBrowser();
try {
  const { page, context, errors } = await pairedPage(browser, server, view === 'phone' ? { ...devices['iPhone 13'], colorScheme: 'dark' } : { ...DESKTOP, colorScheme: 'dark' });
  await addToWatchlist(page, symbols(n));
  await page.evaluate((m) => localStorage.setItem('istock.sparkProto', m), mode);
  await page.reload();
  await page.waitForSelector(`[data-panel="watchlist"] tr[data-instrument="SIM:${symbols(n).at(-1)}"]`, { timeout: 30_000 });
  if (view === 'desktop') await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"]').click();
  await page.waitForTimeout(3000);
  if (shot) await page.screenshot({ path: shot });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const done = () => page.waitForFunction(() => location.hash === '#/perf' && ![...document.querySelectorAll('.perf p[role=status]')].some((p) => p.textContent?.includes('…')), null, { timeout: 120_000, polling: 1000 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto('/#/perf');
  await page.click('button:has-text("量正常畫面間隔")');
  await page.waitForTimeout(500);
  await done();
  const frameMs = Number(await page.getByTestId('frame-ms').textContent());
  await page.goto('/#/');
  await page.waitForTimeout(3000);
  await page.goto('/#/perf');
  const metric = async () => Object.fromEntries(((await cdp.send('Performance.getMetrics')) as { metrics: { name: string; value: number }[] }).metrics.map((m) => [m.name, m.value]));
  const before = await metric();
  await page.click('button:has-text("量 60 秒的掉格")');
  await page.waitForTimeout(2000);
  await done();
  const after = await metric();
  const d = (k: string) => (after[k]! - before[k]!);
  const wall = d('Timestamp');
  const frames = (await page.evaluate(() => JSON.parse(localStorage.getItem('istock.perf') ?? 'null') as unknown) as PerfReport).frames;
  const sparks = await page.evaluate(() => document.querySelectorAll('.wl-spark, .wl-spark-c').length);
  console.log(JSON.stringify({
    mode, n, view, sparks, frameMs,
    dropped: frames?.dropped, longestMs: frames?.longestMs, longTasks: frames?.longTasks,
    droppedRatio: frames && +(frames.dropped / (frames.spanMs / frameMs)).toFixed(4),
    // 主執行緒忙碌的比例（降速 4 倍後的時間）：全部、程式、算樣式、排版
    busy: +(d('TaskDuration') / wall).toFixed(3), script: +(d('ScriptDuration') / wall).toFixed(3),
    style: +(d('RecalcStyleDuration') / wall).toFixed(3), layout: +(d('LayoutDuration') / wall).toFixed(3),
    errors: errors.length,
  }));
} finally {
  await browser.close();
  await server.dispose();
}
