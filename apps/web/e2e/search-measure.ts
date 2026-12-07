// 第一批 B1-3-7 的量測（docs/tasks/first-release-batch1.md 3a；只是參考，不擋合併）：代號搜尋的反應時間。
// 3,000 檔的商品清單、Chromium 把 CPU 降速 4 倍，每打一個字（input 事件的時間）到結果畫上去（列表改了之後的下一個畫面）。
// 用法：pnpm build:web && node apps/web/e2e/search-measure.ts [--rounds 20]
import { parseArgs } from 'node:util';
import { DESKTOP, launchBrowser, pairedPage, startServer } from './harness.ts';

const { values } = parseArgs({ options: { rounds: { type: 'string' } } });
const rounds = Number(values.rounds ?? 20);
// 每一輪打的字：代號（A1、A12、A123）、名稱（中文一個字一個字）、找不到的
const QUERIES = ['A123', 'B456', 'C789', '一千', '模擬二百', 'ZZZ'];

const server = await startServer({ instruments: 3000, startAt: '10:00' });
const browser = await launchBrowser();
try {
  const { page, context } = await pairedPage(browser, server, DESKTOP);
  await page.waitForFunction(() => document.querySelector('.status[data-device="open"]') !== null, null, { timeout: 30_000 });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.keyboard.press('Control+k');
  await page.waitForSelector('dialog.palette[open]');
  // 商品清單到了才量（C789 是第 2,787 檔）
  await page.locator('dialog.palette .pl-input').fill('C789');
  await page.waitForSelector('dialog.palette [data-instrument="SIM:C789"]', { timeout: 30_000 });
  await page.evaluate(() => {
    const w = window as unknown as { searchTimes: number[]; measuring: boolean };
    w.searchTimes = [];
    w.measuring = false;
    const input = document.querySelector<HTMLInputElement>('dialog.palette .pl-input')!;
    const dialog = document.querySelector('dialog.palette')!;
    let typedAt: number | undefined;
    input.addEventListener('input', (e) => { typedAt = w.measuring ? e.timeStamp : undefined; }, true);
    new MutationObserver(() => {
      const t = typedAt;
      if (t === undefined) return;
      typedAt = undefined;
      requestAnimationFrame(() => setTimeout(() => w.searchTimes.push(performance.now() - t), 0));
    }).observe(dialog, { childList: true, subtree: true, characterData: true, attributes: true });
  });
  for (let r = 0; r < rounds; r++) {
    for (const q of QUERIES) {
      // 清掉字的那一次不算
      await page.evaluate(() => { (window as unknown as { measuring: boolean }).measuring = false; });
      await page.locator('dialog.palette .pl-input').fill('');
      await page.waitForTimeout(120);
      await page.evaluate(() => { (window as unknown as { measuring: boolean }).measuring = true; });
      for (const ch of q) {
        await page.keyboard.insertText(ch);
        await page.waitForTimeout(120);
      }
    }
  }
  const times = (await page.evaluate(() => (window as unknown as { searchTimes: number[] }).searchTimes)).sort((a, b) => a - b);
  const pct = (p: number) => times[Math.min(times.length - 1, Math.ceil((p / 100) * times.length) - 1)]!;
  console.log(JSON.stringify({ instruments: 3000, cpuThrottle: 4, samples: times.length, p50: Math.round(pct(50)), p95: Math.round(pct(95)), max: Math.round(times.at(-1)!) }));
} finally {
  await browser.close();
  await server.dispose();
}
