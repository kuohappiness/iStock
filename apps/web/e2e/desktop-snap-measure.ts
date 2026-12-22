// 電腦版第 6 段 DL-6-3 的量測（docs/tasks/desktop-layout.md；只是參考，不擋合併）。不是測試：印出數字，結果檔照它寫。
// 用法：pnpm build:web && node apps/web/e2e/desktop-snap-measure.ts [分鐘，預設 10]
// 1536×864、模擬行情的壓力情境、CPU 降速 4 倍：三個瀏覽器同時看同一檔、收同一份行情（電腦的忙碌程度也一樣）：
// 今日走勢照預設版面、和五檔上下並排、接在 K 線上，各跑同樣久，比掉格、長工作與主執行緒用掉的時間。
// 接上去之後左下換成五檔露出來，多一塊每筆都更新的面板；要知道是不是「接上」本身比較重，看和五檔並排的那一組。
import type { BrowserContext, Page } from 'playwright';
import { addToWatchlist, afterLayout, launchBrowser, pairedPage, showTab, startServer, symbols, tabLocator } from './harness.ts';

const MINUTES = Number(process.argv[2] ?? 10);
const IDS = symbols(20);
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);

type Layout = 'default' | 'beside' | 'docked';
const TITLE: Record<Layout, string> = { default: '沒接（預設版面，左下只看得到今日走勢）', beside: '沒接，和五檔上下並排（看得到的面板和接上時一樣多）', docked: '接在 K 線上（左下看得到五檔）' };

/** 把今日走勢的標籤拖到一個地方。 */
async function drag(page: Page, layout: Layout): Promise<void> {
  if (layout === 'default') return;
  await page.locator('.layout-lock').click();
  await afterLayout(page);
  const tab = (await tabLocator(page, '今日走勢').boundingBox())!;
  const chart = (await page.locator('[data-panel="kline"] .kl-chart').boundingBox())!;
  const own = (await page.locator('[data-panel="intraday"]').boundingBox())!;
  const to = layout === 'docked' ? { x: chart.x + chart.width - 140, y: chart.y + chart.height / 2 } : { x: own.x + own.width / 2, y: own.y + own.height - 12 };
  await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
  await page.mouse.down();
  await page.mouse.move(tab.x + 60, tab.y + 60, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.waitForTimeout(150);
  await page.mouse.up();
  await showTab(page, '五檔');
  if (await page.locator('.kl-docked').count() !== (layout === 'docked' ? 1 : 0)) throw new Error(`沒有排成要量的版面：${TITLE[layout]}`);
  await page.locator('.layout-lock').click();
}

const server = await startServer({ instruments: 100, startAt: '09:30', history: { ids: ['SIM:A001'], from: '2016-01-01', to: '2026-11-30', minuteDays: 3 }, extraArgs: ['--scenario', 'stress'] });
log('伺服器好了');
const LAYOUTS: Layout[] = ['default', 'beside', 'docked'];
const browsers = await Promise.all(LAYOUTS.map(() => launchBrowser()));
try {
  const pages: { page: Page; context: BrowserContext; layout: Layout }[] = [];
  for (const [i, layout] of LAYOUTS.entries()) {
    const { page, context } = await pairedPage(browsers[i]!, server, { viewport: { width: 1536, height: 864 } });
    if (i === 0) await addToWatchlist(page, IDS); // 自選股存在伺服器：後面兩台打開就有
    await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').click();
    await drag(page, layout);
    pages.push({ page, context, layout });
  }
  await pages[0]!.page.waitForTimeout(3000);
  log('開始量', MINUTES, '分鐘');
  const out = await Promise.all(pages.map(async ({ page, context, layout }) => {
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
      版面: TITLE[layout], 分鐘: Number((total / 60_000).toFixed(1)), 格數: r.gaps.length, 每秒幾格: Number((r.gaps.length / (total / 1000)).toFixed(1)),
      掉格比例: `${((r.gaps.filter((g) => g > 25).length / r.gaps.length) * 100).toFixed(2)}%`, 超過50毫秒: r.gaps.filter((g) => g > 50).length,
      p95: Number(sorted[Math.floor(sorted.length * 0.95)]!.toFixed(1)), p99: Number(sorted[Math.floor(sorted.length * 0.99)]!.toFixed(1)), 最久一格: Math.round(sorted.at(-1)!),
      長工作: r.long.length, 最長的工作: Math.round(Math.max(0, ...r.long)),
      主執行緒忙碌: `${share('TaskDuration')}%`, 程式: `${share('ScriptDuration')}%`, 排版與樣式: `${(share('LayoutDuration') + share('RecalcStyleDuration')).toFixed(1)}%`,
    };
  }));
  for (const o of out) console.log(JSON.stringify(o));
} finally {
  for (const b of browsers) await b.close();
  await server.dispose();
}
