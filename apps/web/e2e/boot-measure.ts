// 冷開 App 的量測（只是參考，不擋合併）：iPhone 尺寸、整個市場 2,800 檔、自選股 30 檔，把網路調成手機經私人網路連回家的樣子
// （來回 💡 150 毫秒、下載 💡 8 Mbps），CPU 降速 4 倍；每一輪重新載入（像 iOS 把 App 清出記憶體之後再打開），量
// 「自選股的第一列有價格」「連上伺服器」「第一列變成即時」各花幾毫秒，與開 App 這段下載了幾個請求、多少位元組。
// 用法：pnpm build:web && node apps/web/e2e/boot-measure.ts [--rounds 8] [--rtt 150] [--mbps 8]
import { parseArgs } from 'node:util';
import { devices } from 'playwright';
import { addToWatchlist, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';

const { values } = parseArgs({ options: { rounds: { type: 'string' }, rtt: { type: 'string' }, mbps: { type: 'string' } } });
const rounds = Number(values.rounds ?? 8);
const rtt = Number(values.rtt ?? 150);
const mbps = Number(values.mbps ?? 8);

const server = await startServer({ instruments: 2800, startAt: '10:00' });
const browser = await launchBrowser();
try {
  const { page, context } = await pairedPage(browser, server, { ...devices['iPhone 13'], colorScheme: 'dark' });
  await addToWatchlist(page, symbols(30));
  await page.waitForSelector('[data-device="open"]', { timeout: 30_000, state: 'attached' });
  await page.evaluate(() => navigator.serviceWorker.ready);
  // 讓 App 有機會把這次的畫面存起來（切到背景時存）
  await page.waitForTimeout(1500);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const bytes = new Map<string, number>();
  const urls = new Map<string, string>();
  cdp.on('Network.requestWillBeSent', (e) => { urls.set(e.requestId, new URL(e.request.url).pathname); });
  cdp.on('Network.loadingFinished', (e) => {
    const path = urls.get(e.requestId);
    if (path?.startsWith('/api/')) bytes.set(path, (bytes.get(path) ?? 0) + e.encodedDataLength);
  });
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: rtt, downloadThroughput: (mbps * 1e6) / 8, uploadThroughput: (mbps * 1e6) / 8 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

  const rows: { row: number; open: number; live: number }[] = [];
  for (let r = 0; r < rounds; r++) {
    bytes.clear();
    // 切到背景再回來之前 iOS 會先送 visibilitychange（hidden）：重新載入前先讓頁面存一次
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(300);
    await page.reload({ waitUntil: 'commit' });
    const t = await page.evaluate(async () => {
      const since = () => Math.round(performance.now());
      const wait = (test: () => boolean) => new Promise<number>((resolve) => {
        const tick = () => (test() ? resolve(since()) : requestAnimationFrame(tick));
        tick();
      });
      const first = () => document.querySelector('.phone-list tbody tr');
      const [row, open, live] = await Promise.all([
        wait(() => Boolean(first()?.querySelector('.wl-price')?.getAttribute('data-value'))),
        wait(() => document.querySelector('[data-device="open"]') !== null),
        wait(() => { const tr = first(); return Boolean(tr?.querySelector('.wl-price')?.getAttribute('data-value')) && !tr!.classList.contains('stale'); }),
      ]);
      return { row, open, live };
    });
    await page.waitForTimeout(1500);
    rows.push(t);
    const total = [...bytes.values()].reduce((a, b) => a + b, 0);
    console.log(`第 ${r + 1} 輪：第一列有價格 ${t.row} ms、連上 ${t.open} ms、第一列即時 ${t.live} ms；開 App 的請求 ${[...bytes].map(([p, b]) => `${p} ${(b / 1024).toFixed(0)} KB`).join('、')}，共 ${(total / 1024).toFixed(0)} KB`);
  }
  const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };
  console.log(`中位數（${rounds} 輪，來回 ${rtt} ms、${mbps} Mbps、CPU 降速 4 倍）：第一列有價格 ${median(rows.map((x) => x.row))} ms、連上 ${median(rows.map((x) => x.open))} ms、第一列即時 ${median(rows.map((x) => x.live))} ms`);
} finally {
  await browser.close();
  await server.dispose();
}
