// 電腦版畫面的量測（docs/tasks/desktop-layout.md〈3.4 每段的共同關卡〉；只是參考，不擋合併）。不是測試：印出數字，結果檔照它寫。
// 用法：pnpm build:web && node apps/web/e2e/desktop-measure.ts
// 1536×864、模擬行情的壓力情境、CPU 降速 4 倍：在自選股點下一檔 41 次，量「切換股票到 K 線畫完（第二個畫面）」的中位數與 p95。
// 改之前、改之後用同一支量，比較兩次的數字。
import type { Page } from 'playwright';
import type { PerfReport } from '@istock/sdk';
import { addToWatchlist, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';

const IDS = symbols(20);
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);
const report = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('istock.perf') ?? 'null') as unknown) as Promise<PerfReport>;

const server = await startServer({ instruments: 100, startAt: '09:30', history: { ids: IDS.map((s) => `SIM:${s}`), from: '2016-01-01', to: '2026-11-30', minuteDays: 3 }, extraArgs: ['--scenario', 'stress'] });
const browser = await launchBrowser();
const out: Record<string, unknown> = {};
try {
  const { page, context } = await pairedPage(browser, server, { viewport: { width: 1536, height: 864 } });
  await addToWatchlist(page, IDS);
  const row = (id: string) => page.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${id}"]`).first();
  await row(IDS[0]!).click();
  await page.waitForTimeout(3000);
  const cdp = await context.newCDPSession(page);
  for (const round of ['第一次', '第二次']) {
    await page.evaluate(() => localStorage.removeItem('istock.perf'));
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await page.waitForTimeout(2000);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    for (let i = 1; i <= 41; i++) {
      await row(IDS[i % IDS.length]!).click();
      await page.waitForTimeout(600);
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    const r = await report(page);
    const ms = r.switches.slice(1).filter((s) => !s.interrupted && s.chart2Ms !== undefined).map((s) => s.chart2Ms!).sort((a, b) => a - b);
    const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))];
    out[round] = { n: ms.length, median: q(0.5), p95: q(0.95) };
    log(round, out[round]);
  }
} finally {
  await browser.close();
  await server.dispose();
}
console.log(JSON.stringify(out, null, 2));
