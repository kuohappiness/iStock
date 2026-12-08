// 第一批第 5 段的量測（docs/tasks/first-release-batch1.md 第 5 段〈量測〉；只是參考，不擋合併）。不是測試：印出數字，〈結果〉照它寫。
// 自選股 100 檔、壓力情境（每檔每分鐘 600 筆）、CPU 降速 4 倍，60 秒的掉格；設計改之前與之後各跑一次比。
// 用法：pnpm build:web && node apps/web/e2e/flash-measure.ts
import type { PerfReport } from '@istock/sdk';
import { addToWatchlist, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';

const server = await startServer({ instruments: 100, startAt: '09:30', extraArgs: ['--scenario', 'stress', '--subscription-limit', '120'] });
const browser = await launchBrowser();
try {
  const { page, context } = await pairedPage(browser, server, DESKTOP);
  await addToWatchlist(page, symbols(100));
  const cdp = await context.newCDPSession(page);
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
  await page.click('button:has-text("量 60 秒的掉格")');
  await page.waitForTimeout(2000);
  await done();
  const frames = (await page.evaluate(() => JSON.parse(localStorage.getItem('istock.perf') ?? 'null') as unknown) as PerfReport).frames;
  console.log(JSON.stringify({ frameMs, frames, droppedRatio: frames && frames.dropped / (frames.spanMs / frameMs) }));
} finally {
  await browser.close();
  await server.dispose();
}
