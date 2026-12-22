// 量測（docs/tasks/skeleton.md 第 3 段〈量測〉）：每秒寫 1,000 根、同時有人讀 K 線歷史時，主執行緒的事件迴圈延遲（monitorEventLoopDelay，
// 解析度 1 毫秒）的 p99，和沒有讀寫時比；壓力情境（寫入的佇列一直滿）下的記憶體；全市場快照一次用多少流量、預算允許一天刷新幾次。
// 第 4 段：一次讀 50,000 列 K 線歷史時，主執行緒的最大延遲（一般的讀法、直接產生二進位的讀法；backlog 技術債，目標不超過 20 毫秒）。
// 結果只有數字，寫進規格的結果檔（docs/tasks/results/）；不擋 CI。資料寫在系統的暫存資料夾，跑完就刪。
// 用法：node apps/server/src/storage-probe.ts [--seconds 10]
import './markets.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { localTextToMicros } from '@istock/model';
import type { Bar } from '@istock/model';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock } from '@istock/adapter-sim';
import { openStorage } from './storage/storage.ts';
import type { BarRow } from './storage/market-db.ts';
import { SNAPSHOT_BATCH, refreshSlots } from './core/snapshots.ts';
import { DEFAULT_LIMITS } from './core/scheduler.ts';

const arg = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? Number(process.argv[at + 1]) : fallback;
};
const seconds = arg('--seconds', 10);
const day = '2026-12-01';
const open = localTextToMicros(`${day}T09:00:00`, 'SIM');
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const ms = (ns: number) => `${(ns / 1e6).toFixed(1)} 毫秒`;
const sleep = (t: number) => new Promise((resolve) => setTimeout(resolve, t));

const bar = (instrument: number, minute: number): Bar => ({
  type: 'bar', v: 0, instrument: `SIM:P${String(instrument).padStart(4, '0')}`, source: 'core', ts: open + minute * 60_000_000 + 59_000_000,
  interval: '1m', start: open + minute * 60_000_000, tradingDay: day, open: 10_000 + minute, high: 10_050 + minute, low: 9_950 + minute,
  close: 10_010 + minute, volume: 1_000 + minute, turnover: 10_000_000 + minute, final: true,
});

async function measure(label: string, work: (stop: () => boolean) => Promise<void>) {
  const delay = monitorEventLoopDelay({ resolution: 1 });
  let peak = process.memoryUsage().rss;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 100);
  delay.enable();
  const end = performance.now() + seconds * 1000;
  await work(() => performance.now() >= end);
  delay.disable();
  clearInterval(sampler);
  console.log(`${label}：事件迴圈延遲 p99 ${ms(delay.percentile(99))}、最大 ${ms(delay.max)}；最高 rss ${mb(peak)}`);
  return delay.percentile(99);
}

const dir = mkdtempSync(join(tmpdir(), 'istock-probe-'));
try {
  const idle = await measure('沒有讀寫', async (done) => { while (!done()) await sleep(50); });

  const storage = await openStorage({ dir });
  // 先放 50 檔 × 270 根，讀的時候有東西讀。
  const seed: BarRow[] = [];
  for (let i = 0; i < 50; i++) for (let m = 0; m < 270; m++) seed.push({ table: 'bar', bar: bar(i, m) });
  for (let k = 0; k < seed.length; k += 5_000) storage.enqueueBars(seed.slice(k, k + 5_000));
  await storage.flush();

  // 一次讀 50,000 列：一檔 50,000 根，讀的時候沒有別的事，看讀取本身讓主執行緒停多久。
  const big: BarRow[] = [];
  for (let m = 0; m < 50_000; m++) big.push({ table: 'bar', bar: { ...bar(0, m), instrument: 'SIM:BIG0' } });
  // 佇列最多 1 萬列：一段一段寫完再排下一段。
  for (let k = 0; k < big.length; k += 5_000) { storage.enqueueBars(big.slice(k, k + 5_000)); await storage.flush(); }
  const bigQuery = { instrument: 'SIM:BIG0', interval: '1m' as const, from: 0, to: Number.MAX_SAFE_INTEGER };
  for (const [label, read] of [
    ['一般的讀法（一段一段結構化複製）', async () => (await storage.readBars(bigQuery)).bars.length],
    ['直接產生二進位（可轉移的 ArrayBuffer）', async () => (await storage.readBarsEncoded(bigQuery)).rows],
  ] as const) {
    let worst = 0;
    let rows = 0;
    for (let round = 0; round < 5; round++) {
      const delay = monitorEventLoopDelay({ resolution: 1 });
      delay.enable();
      rows = await read();
      await sleep(5);
      delay.disable();
      worst = Math.max(worst, delay.max);
    }
    console.log(`一次讀 ${rows.toLocaleString('en-US')} 列，${label}：五次裡主執行緒的最大延遲 ${ms(worst)}（目標不超過 20 毫秒）`);
  }

  let written = 0;
  let reads = 0;
  let rowsRead = 0;
  const busy = await measure(`每秒寫 1,000 根、同時一直讀 K 線歷史（一次 ${270 * 1} 根）`, async (done) => {
    const writer = (async () => {
      let minute = 270;
      while (!done()) {
        // 每 100 毫秒 100 根：1,000 根／秒（正式的與即時合成的各一半）。
        const rows: BarRow[] = [];
        for (let i = 0; i < 50; i++) { rows.push({ table: 'bar', bar: bar(i, minute) }, { table: 'bar_live', bar: bar(i, minute) }); }
        storage.enqueueBars(rows);
        written += rows.length;
        minute++;
        await sleep(100);
      }
    })();
    const reader = (async () => {
      while (!done()) {
        const result = await storage.readBars({ instrument: `SIM:P${String(reads % 50).padStart(4, '0')}`, interval: '1m', from: 0, to: Number.MAX_SAFE_INTEGER });
        rowsRead += result.bars.length;
        reads++;
      }
    })();
    await Promise.all([writer, reader]);
    await storage.flush();
  });
  console.log(`  寫了 ${written.toLocaleString('en-US')} 列、讀了 ${reads} 次共 ${rowsRead.toLocaleString('en-US')} 列；多出來的 p99 ${ms(busy - idle)}（目標不超過 20 毫秒）`);

  // 壓力：寫入的佇列一直滿（每 10 毫秒丟 2,000 列，超過 1 萬列的丟掉、記成缺口）。
  await measure('壓力：每秒送 20 萬列、佇列一直滿', async (done) => {
    let minute = 10_000;
    while (!done()) {
      const rows: BarRow[] = [];
      for (let i = 0; i < 1_000; i++) rows.push({ table: 'bar', bar: bar(i, minute) }, { table: 'bar_live', bar: bar(i, minute) });
      storage.enqueueBars(rows);
      minute++;
      await sleep(10);
    }
  });
  const stats = storage.stats();
  console.log(`  寫進去 ${stats.written.toLocaleString('en-US')} 列、丟掉 ${stats.dropped.toLocaleString('en-US')} 列（記成缺口）`);
  await storage.close();

  // 全市場快照：一次全市場用多少流量，預算（每日上限的兩成）允許一天刷新幾次。
  const clock = createClock({ kind: 'manual', day }) as ManualClock;
  clock.set(localTextToMicros(`${day}T13:45:00`, 'SIM'));
  const sim = createSimAdapter({ config: DEFAULT_CONFIG, clock, emit() {} });
  const ids = sim.market.instruments.map((i) => i.id);
  for (let k = 0; k < ids.length; k += SNAPSHOT_BATCH) await sim.snapshots(ids.slice(k, k + SNAPSHOT_BATCH));
  const usage = await sim.usage();
  if (usage.ok) {
    const perRefresh = usage.value.bytes;
    const budget = usage.value.limitBytes * DEFAULT_LIMITS.dailyBytesFraction;
    const scheduled = refreshSlots('SIM', day).length;
    const byBudget = Math.floor(budget / perRefresh);
    console.log(`全市場快照（模擬行情 ${ids.length} 檔，${Math.ceil(ids.length / SNAPSHOT_BATCH)} 個請求）：一次 ${mb(perRefresh)}；預算 ${mb(budget)} 允許 ${byBudget} 次，排好的 ${scheduled} 個時段各最多一次，加上開盤前啟動時那一次，一天最多 ${Math.min(scheduled + 1, byBudget)} 次`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
