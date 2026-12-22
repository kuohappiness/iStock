// 電腦版第 6 段 DL-6-3 的量測（docs/tasks/desktop-layout.md；只是參考，不擋合併）。不是測試：印出數字，結果檔照它寫。
// 用法：pnpm build:web && node apps/web/e2e/desktop-snap-measure.ts [分鐘，預設 10]
// 1536×864、模擬行情的壓力情境、CPU 降速 4 倍：兩個瀏覽器同時看同一檔、收同一份行情，一個把今日走勢接在 K 線上、一個照預設版面，
// 各跑同樣久，比掉格、長工作與主執行緒用掉的時間。同時跑是為了兩邊收到的行情與電腦的忙碌程度一樣。
import type { Page } from 'playwright';
import { addToWatchlist, afterLayout, launchBrowser, pairedPage, startServer, symbols, tabLocator } from './harness.ts';

const MINUTES = Number(process.argv[2] ?? 10);
const IDS = symbols(20);
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);

async function snap(page: Page): Promise<void> {
  await page.locator('.layout-lock').click();
  await afterLayout(page);
  const tab = (await tabLocator(page, '今日走勢').boundingBox())!;
  const kl = (await page.locator('[data-panel="kline"] .kl-chart').boundingBox())!;
  await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
  await page.mouse.down();
  await page.mouse.move(tab.x + 60, tab.y + 60, { steps: 5 });
  await page.mouse.move(kl.x + kl.width - 140, kl.y + kl.height / 2, { steps: 10 });
  await page.waitForTimeout(150);
  await page.mouse.up();
  await page.locator('.kl-docked').waitFor();
  await page.locator('.layout-lock').click();
}

const server = await startServer({ instruments: 100, startAt: '09:30', history: { ids: IDS.map((s) => `SIM:${s}`), from: '2016-01-01', to: '2026-11-30', minuteDays: 3 }, extraArgs: ['--scenario', 'stress'] });
const browsers = await Promise.all([launchBrowser(), launchBrowser()]);
try {
  const run = async (docked: boolean, i: number) => {
    const { page, context } = await pairedPage(browsers[i]!, server, { viewport: { width: 1536, height: 864 } });
    if (!docked) await addToWatchlist(page, IDS);
    return { page, context, docked };
  };
  // 自選股存在伺服器：第一台加好，第二台打開就有
  const pages = [await run(false, 0), await run(true, 1)];
  for (const { page, docked } of pages) {
    await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').click();
    if (docked) await snap(page);
    await page.waitForTimeout(3000);
  }
  const out = await Promise.all(pages.map(async ({ page, context, docked }) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const before = await metrics();
    const r = await page.evaluate((ms) => new Promise<{ gaps: number[]; long: number[] }>((done) => {
      const gaps: number[] = [], long: number[] = [];
      new PerformanceObserver((list) => { for (const e of list.getEntries()) long.push(e.duration); }).observe({ entryTypes: ['longtask'] });
      const t0 = performance.now();
      let prev = t0;
      const tick = (now: number) => { gaps.push(now - prev); prev = now; if (now - t0 < ms) requestAnimationFrame(tick); else done({ gaps: gaps.slice(1), long }); };
      requestAnimationFrame(tick);
    }), MINUTES * 60_000);
    const after = await metrics();
    const total = r.gaps.reduce((a, b) => a + b, 0);
    const share = (name: string) => Number(((((after[name]! - before[name]!) * 1000) / total) * 100).toFixed(1));
    const sorted = [...r.gaps].sort((a, b) => a - b);
    return {
      版面: docked ? '接在 K 線上' : '沒接（預設版面）', 分鐘: Number((total / 60_000).toFixed(1)), 格數: r.gaps.length, 每秒幾格: Number((r.gaps.length / (total / 1000)).toFixed(1)),
      掉格比例: `${((r.gaps.filter((g) => g > 25).length / r.gaps.length) * 100).toFixed(2)}%`, 超過50毫秒: r.gaps.filter((g) => g > 50).length,
      p95: Number(sorted[Math.floor(sorted.length * 0.95)]!.toFixed(1)), p99: Number(sorted[Math.floor(sorted.length * 0.99)]!.toFixed(1)), 最久一格: Math.round(sorted.at(-1)!),
      長工作: r.long.length, 最長的工作: Math.round(Math.max(0, ...r.long)),
      主執行緒忙碌: `${share('TaskDuration')}%`, 程式: `${share('ScriptDuration')}%`, 排版與樣式: `${(share('LayoutDuration') + share('RecalcStyleDuration')).toFixed(1)}%`,
    };
  }));
  for (const o of out) log(o);
  console.log(JSON.stringify(out, null, 2));
} finally {
  for (const b of browsers) await b.close();
  await server.dispose();
}
