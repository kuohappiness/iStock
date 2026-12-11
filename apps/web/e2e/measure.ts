// 第 5 段的量測（docs/tasks/skeleton.md 第 5 段〈量測〉；只是參考，不擋合併）。不是測試：印出數字，結果檔（docs/tasks/results/）照它寫。
// 用法：pnpm build:web && node apps/web/e2e/measure.ts [--server-minutes 10]
// 1. 網頁 App：Chromium 把 CPU 降速 4 倍、模擬行情的壓力情境，用自動切換量每種情況（記憶體、IndexedDB、網路、限速的網路）各至少 100 次；
//    60 秒的掉格；一台裝置每秒收到的訊息與 KB；同一檔在日與還原日之間切換的時間。
// 2. 還原權息的計算：一檔 2,500 根日 K、20 個事件（Node 直接算，不降速）。
// 3. 伺服器（只有 Node 與模擬行情，2,000 檔、壓力情境、一台裝置連著）：記憶體最大值與 CPU。
// 4. 外殼第一次載入的程式大小（壓縮後）。
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { Page } from 'playwright';
import { adjustDailyBars, localToMicros, mergeDailyBars, summarizePerf } from '@istock/sdk';
import type { Bar, CorporateAction, PerfReport } from '@istock/sdk';
import { addToWatchlist, chooseMode, DESKTOP, DIST, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';

const { values } = parseArgs({ options: { 'server-minutes': { type: 'string' } } });
const serverMinutes = Number(values['server-minutes'] ?? 10);
const IDS = symbols(20);
const out: Record<string, unknown> = {};
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);

const report = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('istock.perf') ?? 'null') as unknown) as Promise<PerfReport>;

async function auto(page: Page, times: number): Promise<void> {
  await page.goto('/#/perf');
  await page.getByTestId('auto-times').fill(String(times));
  const before = Number(await page.getByTestId('perf-total').textContent());
  await page.getByTestId('auto-run').click();
  await page.waitForFunction((n) => location.hash === '#/perf' && Number(document.querySelector('[data-testid=perf-total]')?.textContent) >= n, Math.min(before + times, 2000), { timeout: times * 10_000, polling: 1000 });
}

async function measureApp(): Promise<void> {
  log('伺服器與歷史 K 線（20 檔、2024-01-01 起）');
  const server = await startServer({ instruments: 100, startAt: '09:30', history: { ids: IDS.map((s) => `SIM:${s}`), from: '2024-01-01', to: '2026-11-30', minuteDays: 20 }, extraArgs: ['--scenario', 'stress'] });
  const browser = await launchBrowser();
  try {
    const { page, context } = await pairedPage(browser, server, DESKTOP);
    await addToWatchlist(page, IDS);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.goto('/#/perf');
    await page.click('button:has-text("清除")');
    await page.click('button:has-text("量正常畫面間隔")');
    await page.waitForTimeout(500);
    await page.waitForFunction(() => ![...document.querySelectorAll('.perf p[role=status]')].some((p) => p.textContent?.includes('…')), null, { timeout: 60_000 });
    out.frameMs = Number(await page.getByTestId('frame-ms').textContent());
    log('正常畫面間隔', out.frameMs);

    // 記憶體：第一圈 20 次是網路（或 IndexedDB），之後是記憶體
    log('記憶體 120 次');
    await auto(page, 120);
    // IndexedDB：重新載入（記憶體清空、IndexedDB 還在），每次 20 次
    for (let i = 0; i < 5; i++) {
      log(`IndexedDB 第 ${i + 1} 輪`);
      await page.reload();
      await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      await auto(page, 20);
    }
    log('網路（不用快取）100 次');
    await page.goto('/#/perf');
    await page.getByTestId('no-cache').check();
    await auto(page, 100);
    log('限速的網路 100 次');
    await cdp.send('Network.enable');
    // 💡 慢的行動網路：來回 150 毫秒、下載 1.6 Mbps、上傳 750 kbps
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1_600_000 / 8, uploadThroughput: 750_000 / 8 });
    await page.getByLabel('現在用行動網路').check();
    await auto(page, 100);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await page.getByLabel('現在用行動網路').uncheck();
    await page.getByTestId('no-cache').uncheck();
    const r = await report(page);
    out.switchGroups = summarizePerf(r).map((g) => ({ key: g.key, total: g.total, interrupted: g.interruptedRatio, nextFrame: g.nextFrameRatio, price: g.price, chart: g.chart, chartFirst: g.chartFirst }));

    // 日與還原日（同一檔、記憶體）：各 20 次
    log('日與還原日');
    await page.goto('/#/');
    await page.evaluate(() => localStorage.removeItem('istock.perf'));
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const kline = page.locator('[data-panel="kline"][data-link="A"]');
    for (let i = 0; i < 41; i++) {
      await chooseMode(kline, i % 2 ? '1d+adj' : '1d');
      await page.waitForTimeout(400);
    }
    const adj = await report(page);
    const chart = (adjusted: boolean) => adj.switches.slice(1).filter((s) => s.condition.adjusted === adjusted && !s.interrupted).map((s) => s.chart2Ms!).sort((a, b) => a - b);
    const median = (a: number[]) => a[Math.floor(a.length / 2)];
    out.adjustedSwitch = { bars: Number(await kline.locator('.kl-chart').getAttribute('data-bars')), rawMedian: median(chart(false)), adjustedMedian: median(chart(true)), n: chart(true).length };

    // 60 秒的掉格與每秒的訊息
    log('60 秒的掉格');
    let messages = 0;
    let bytes = 0;
    page.on('websocket', (ws) => ws.on('framereceived', (f) => { messages++; bytes += typeof f.payload === 'string' ? Buffer.byteLength(f.payload) : f.payload.length; }));
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.waitForTimeout(3000);
    const m0 = messages;
    const b0 = bytes;
    await page.goto('/#/perf');
    await page.click('button:has-text("量 60 秒的掉格")');
    await page.waitForTimeout(2000);
    await page.waitForFunction(() => location.hash === '#/perf' && ![...document.querySelectorAll('.perf p[role=status]')].some((p) => p.textContent?.includes('…')), null, { timeout: 120_000, polling: 1000 });
    out.messagesPerSecond = (messages - m0) / 60;
    out.kbPerSecond = (bytes - b0) / 1024 / 60;
    const frames = (await report(page)).frames;
    out.frames = frames && { ...frames, droppedRatio: frames.dropped / (frames.spanMs / (out.frameMs as number)) };
  } finally {
    await browser.close();
    await server.dispose();
  }
}

function measureAdjust(): void {
  // 一檔 2,500 根日 K、20 個事件（約 10 年）：還原與合成月 K 的時間（Node，不降速）
  const bars: Bar[] = [];
  const day0 = Date.UTC(2016, 0, 4);
  let price = 10000;
  for (let i = 0; bars.length < 2500; i++) {
    const d = new Date(day0 + i * 86_400_000);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const day = d.toISOString().slice(0, 10);
    price = Math.max(100, price + ((i * 7919) % 41) - 20);
    bars.push({ type: 'bar', v: 0, source: 'core', instrument: 'SIM:A001', interval: '1d', start: localToMicros('SIM', day), tradingDay: day, ts: localToMicros('SIM', day, 14), open: price, high: price + 10, low: price - 10, close: price, volume: 1000, final: true });
  }
  const actions: CorporateAction[] = [];
  for (let k = 1; k <= 20; k++) {
    const b = bars[k * 120]!;
    const prev = bars[k * 120 - 1]!;
    actions.push({ type: 'corporateAction', v: 0, source: 'core', ts: b.ts, instrument: 'SIM:A001', tradingDay: b.tradingDay, prevClose: prev.close, referencePrice: Math.round(prev.close * 0.96) });
  }
  const time = (fn: () => void) => { const t: number[] = []; for (let i = 0; i < 50; i++) { const s = performance.now(); fn(); t.push(performance.now() - s); } t.sort((a, b) => a - b); return t[25]!; };
  out.adjustNode = {
    adjustMs: time(() => adjustDailyBars(bars, actions)),
    adjustAndMonthMs: time(() => mergeDailyBars(adjustDailyBars(bars, actions), '1mo')),
    rawMonthMs: time(() => mergeDailyBars(bars, '1mo')),
  };
}

async function measureServer(): Promise<void> {
  log(`伺服器 ${serverMinutes} 分鐘（2,000 檔、壓力情境、一台裝置）`);
  const server = await startServer({ instruments: 2000, startAt: '09:05', extraArgs: ['--scenario', 'stress'] });
  const browser = await launchBrowser();
  try {
    const { page } = await pairedPage(browser, server, DESKTOP);
    await addToWatchlist(page, symbols(50));
    const pid = server.pid()!;
    const samples: { rssMb: number; cpuS: number }[] = [];
    const sample = () => {
      const [rss, time] = execFileSync('ps', ['-o', 'rss=', '-o', 'cputime=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/);
      const [h, m, s] = time!.split(':').map(Number) as [number, number, number];
      samples.push({ rssMb: Number(rss) / 1024, cpuS: h * 3600 + m * 60 + s });
    };
    sample();
    const end = Date.now() + serverMinutes * 60_000;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 10_000));
      sample();
    }
    const first = samples[0]!;
    const last = samples.at(-1)!;
    out.server = { minutes: serverMinutes, maxRssMb: Math.max(...samples.map((s) => s.rssMb)), startRssMb: first.rssMb, endRssMb: last.rssMb, cpuPercent: ((last.cpuS - first.cpuS) / (serverMinutes * 60)) * 100 };
  } finally {
    await browser.close();
    await server.dispose();
  }
}

function measureBundle(): void {
  // 外殼第一次載入：index.html 引用的 js 與 css 加上它們靜態引用的（sw.js 的預先快取清單就是這些，再加圖示與 manifest）
  const sw = readFileSync(join(DIST, 'sw.js'), 'utf8');
  const list = JSON.parse(/const PRECACHE = (\[[^\]]*\]);/.exec(sw)![1]!) as string[];
  const files = list.filter((p) => /\.(js|css)$/.test(p));
  const gz = files.reduce((sum, p) => sum + gzipSync(readFileSync(join(DIST, p))).length, 0);
  const modules = readdirSync(join(DIST, 'assets')).filter((f) => f.startsWith('mod-') || f.startsWith('desktop-')).map((f) => ({ file: f.replace(/-[\w-]{8}\.(js|css)$/, '.$1'), gzKb: Math.round(gzipSync(readFileSync(join(DIST, 'assets', f))).length / 102.4) / 10 }));
  out.bundle = { shellFiles: files.length, shellGzKb: Math.round(gz / 102.4) / 10, lazy: modules };
}

measureBundle();
measureAdjust();
await measureApp();
if (serverMinutes > 0) await measureServer();
console.log(JSON.stringify(out, null, 2));
