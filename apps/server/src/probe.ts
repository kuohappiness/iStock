// 量測（docs/tasks/skeleton.md 第 1 段〈量測〉與第 6 點的探針）：模擬行情一般情境一整天的資料要產生多久、用多少記憶體。
// 結果只有數字，寫進規格的〈結果〉；不擋 CI。用法：node apps/server/src/probe.ts [--instruments 100] [--snapshot]
import { localTextToMicros } from '@istock/model';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock } from '@istock/adapter-sim';

const arg = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? Number(process.argv[at + 1]) : fallback;
};
const watched = arg('--instruments', 100);
const day = '2026-12-01';
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const before = process.memoryUsage();
let peakRss = before.rss;
let peakHeap = before.heapUsed;
const sample = () => {
  const m = process.memoryUsage();
  peakRss = Math.max(peakRss, m.rss);
  peakHeap = Math.max(peakHeap, m.heapUsed);
};

const clock = createClock({ kind: 'manual', day }) as ManualClock;
let events = 0;
const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, subscriptionLimit: watched * 2 }, clock, emit: () => { events++; } });
for (let i = 0; i < watched; i++) {
  const id = sim.market.instruments[i]!.id;
  sim.subscribe(id, 'trade');
  sim.subscribe(id, 'book');
}
const t0 = performance.now();
sim.pump();
// 一秒一秒走（和 fast 時鐘的伺服器一樣，每次只推那一秒的資料），走到 15:00。
const end = localTextToMicros(`${day}T15:00:00`);
for (let k = 0; clock.now() < end; k++) {
  clock.advance(1_000_000);
  sim.pump();
  if (k % 600 === 0) sample();
}
const seconds = (performance.now() - t0) / 1000;
sample();
console.log(`模擬行情一般情境一整天（${watched} 檔的成交與五檔，08:00～15:00 一秒一秒推）：${events.toLocaleString('en-US')} 筆，${seconds.toFixed(1)} 秒`);
console.log(`記憶體：開始 rss ${mb(before.rss)}、heap ${mb(before.heapUsed)}；最高 rss ${mb(peakRss)}、heap ${mb(peakHeap)}`);

if (process.argv.includes('--snapshot')) {
  const t1 = performance.now();
  const result = sim.snapshots();
  sample();
  console.log(`收盤後第一次全市場快照（${result.ok ? result.value.length : 0} 檔）：${((performance.now() - t1) / 1000).toFixed(1)} 秒；最高 rss ${mb(peakRss)}`);
}
