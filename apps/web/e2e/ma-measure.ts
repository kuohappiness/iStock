// 每個週期自訂多條均線的量測（docs/tasks/ma-lines.md 第 6 節；只是參考，不擋合併）。不是測試：印出數字，結果檔（docs/tasks/results/）照它寫。
// 用法：pnpm build:web && node apps/web/e2e/ma-measure.ts
// 同一份打包、同一個壓力情境（CPU 降速 4 倍），日 K 只疊一條 MA20（和改之前一樣）與疊六條（MA5、20、60、89、240、EMA169）各量一次：
// 1. 日與還原日來回切 41 次，K 線畫完（第二個畫面）的中位數與 p95；
// 2. 日 K 開著跑 60 秒的掉格。
import type { Page } from 'playwright';
import type { PerfReport } from '@istock/sdk';
import { addToWatchlist, chooseMode, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';

const IDS = symbols(20);
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);
const report = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('istock.perf') ?? 'null') as unknown) as Promise<PerfReport>;
const ONE = [{ indicator: 'ma', params: { period: 20 } }];
const SIX = [5, 20, 60, 89, 240].map((period) => ({ indicator: 'ma', params: { period } })).concat([{ indicator: 'ema', params: { period: 169 } }]);
/** 日 K 的線存在這一筆（模組 id/名稱）。 */
const daily = 'istock.kline-chart/lines.1d';
const CHEAP = [2, 3, 4, 5, 6, 7].map((period) => ({ indicator: 'ma', params: { period } }));

const server = await startServer({ instruments: 100, startAt: '09:30', history: { ids: IDS.map((s) => `SIM:${s}`), from: '2016-01-01', to: '2026-11-30', minuteDays: 3 }, extraArgs: ['--scenario', 'stress'] });
const browser = await launchBrowser();
const out: Record<string, unknown> = {};
try {
  const { page, context } = await pairedPage(browser, server, DESKTOP);
  await addToWatchlist(page, IDS);
  await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"]').click();
  const cdp = await context.newCDPSession(page);
  const kline = page.locator('[data-panel="kline"][data-link="A"]');
  await chooseMode(kline, '1d');
  await page.goto('/#/perf');
  await page.click('button:has-text("量正常畫面間隔")');
  await page.waitForTimeout(500);
  await page.waitForFunction(() => ![...document.querySelectorAll('.perf p[role=status]')].some((p) => p.textContent?.includes('…')), null, { timeout: 60_000 });
  const frameMs = Number(await page.getByTestId('frame-ms').textContent());
  for (const [name, lines] of (process.argv.includes('--cheap') ? [['一條', ONE], ['六條短的', CHEAP], ['六條', SIX]] : [['一條', ONE], ['六條', SIX], ['一條（再一次）', ONE], ['六條（再一次）', SIX]]) as [string, typeof ONE][]) {
    log(name);
    await page.goto('/#/');
    // 日 K 的線存在跟著人走的設定（docs/tasks/ma-lines.md 3.8）：開一條自己的 WebSocket 送 setting.put，等伺服器回結果
    await page.evaluate(({ v, name }) => new Promise<void>((resolve, reject) => {
      localStorage.removeItem('istock.perf');
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'setting.put', opId: 'measure', key: name, value: v }));
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data)) as { type: string; opId?: string; result?: { ok: boolean } };
        if (m.type !== 'setting.result' || m.opId !== 'measure') return;
        ws.close();
        if (m.result?.ok) resolve(); else reject(new Error(JSON.stringify(m.result)));
      };
      ws.onerror = () => reject(new Error('連不上 WebSocket'));
    }), { v: lines, name: daily });
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.waitForFunction((n) => JSON.parse(document.querySelector('[data-panel="kline"] .kl-chart')?.getAttribute('data-lines') ?? '[]').length === n, lines.length, { timeout: 30_000 });
    for (let i = 0; i < 41; i++) {
      await chooseMode(kline, i % 2 ? '1d+adj' : '1d');
      await page.waitForTimeout(400);
    }
    const r = await report(page);
    const ms = r.switches.slice(1).filter((s) => !s.interrupted && s.chart2Ms !== undefined).map((s) => s.chart2Ms!).sort((a, b) => a - b);
    const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))];
    await page.goto('/#/');
    await chooseMode(kline, '1d');
    await page.waitForTimeout(2000);
    await page.goto('/#/perf');
    await page.click('button:has-text("量 60 秒的掉格")');
    await page.waitForTimeout(2000);
    await page.waitForFunction(() => location.hash === '#/perf' && ![...document.querySelectorAll('.perf p[role=status]')].some((p) => p.textContent?.includes('…')), null, { timeout: 120_000, polling: 1000 });
    const frames = (await report(page)).frames;
    out[name] = { n: ms.length, median: q(0.5), p95: q(0.95), dropped: frames && frames.dropped / (frames.spanMs / frameMs), longest: frames?.longestMs, longTasks: frames?.longTasks };
    log(name, out[name]);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  }
} finally {
  await browser.close();
  await server.dispose();
}
console.log(JSON.stringify(out, null, 2));
