// DR-3-5 的量測（docs/tasks/drawing.md 第 3 段）：沒有圖層登記時，K 線圖每一格的時間和改之前一樣。不是測試：印出數字，結果檔照它寫。
// 用法：node apps/web/e2e/surface-measure.ts [--base <git 版本>] [改之前的 kline-chart 進入點]
// 沒給路徑時，用 git worktree 把 --base（預設 dafcdad：第 3 段之前的 main）拉到暫存資料夾，拿那一版的 modules/kline-chart/src/index.ts；
// 套件照 pnpm 放在各自的 node_modules，根目錄與每個工作區的 node_modules 都連過去。
// 同一個測試頁、同一份假資料（一張日 K、120 根），CPU 降速 4 倍，連續縮放、左右捲 6 秒：
// 每格的間隔（requestAnimationFrame 之間）與這段時間主執行緒的工作時間（CDP Performance 的 TaskDuration）÷ 格數。
// 改之前、改之後輪流量 ROUNDS 輪，每一輪各印一行（雲端機器的雜訊大，看每輪的差，不只看合計）；另外量一次「有一層測試圖層」當參考（不在 DR-3-5 裡）。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildSurfacePage, openSurfacePage, type SurfaceBuild } from './surface/build.ts';
import type { PageConfig } from './surface/page.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const ROUNDS = 5;
const MS = 6000;
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);

const args = process.argv.slice(2);
const baseAt = args.indexOf('--base');
const base = baseAt >= 0 ? args.splice(baseAt, 2)[1]! : 'dafcdad';
let worktree: string | undefined;
const links: string[] = [];
let before = args[0];
if (!before) {
  worktree = join(mkdtempSync(join(tmpdir(), 'istock-before-')), 'repo');
  execFileSync('git', ['-C', REPO, 'worktree', 'add', '--detach', worktree, base], { stdio: 'ignore' });
  const dirs = ['', ...['apps', 'modules', 'packages'].flatMap((top) => readdirSync(join(REPO, top)).map((name) => join(top, name)))];
  for (const dir of dirs) {
    const from = join(REPO, dir, 'node_modules');
    const to = join(worktree, dir, 'node_modules');
    if (existsSync(from) && existsSync(join(worktree, dir)) && !existsSync(to)) { symlinkSync(from, to); links.push(to); }
  }
  before = join(worktree, 'modules/kline-chart/src/index.ts');
}
if (!existsSync(before)) throw new Error('找不到改之前的進入點');

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]!; };
const r2 = (x: number) => Math.round(x * 100) / 100;

const browser = await chromium.launch();
const builds: Record<string, SurfaceBuild> = {};
try {
  builds['改之前'] = await buildSurfacePage({ kline: before });
  builds['改之後'] = await buildSurfacePage();
  const plain: PageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }] };
  const runs: [string, SurfaceBuild, PageConfig][] = [];
  for (let i = 0; i < ROUNDS; i++) runs.push(['改之前', builds['改之前'], plain], ['改之後', builds['改之後'], plain]);
  runs.push(['改之後＋一層', builds['改之後'], { ...plain, layers: [{ hline: 125, vline: 100, priceLabel: 100, timeLabel: 100 }] }]);
  const rows: Record<string, { gaps: number[]; task: number; frames: number }> = {};
  const perRound: string[] = [];
  for (const [name, built, config] of runs) {
    log(name);
    const { page, errors, close } = await openSurfacePage(browser, built, config);
    try {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      await cdp.send('Performance.enable');
      await page.evaluate(() => window.T.frameTimes('k1', 1000));
      const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
      const m0 = await metric();
      const gaps = await page.evaluate(([ms]) => window.T.frameTimes('k1', ms!), [MS]);
      const m1 = await metric();
      const row = rows[name] ??= { gaps: [], task: 0, frames: 0 };
      row.gaps.push(...gaps);
      row.task += (m1.TaskDuration! - m0.TaskDuration!) * 1000;
      row.frames += gaps.length;
      perRound.push(`| ${name} | ${gaps.length} | ${r2(pct(gaps, 0.95))} ms | ${r2((gaps.filter((g) => g > 20).length / gaps.length) * 100)}% | ${r2(((m1.TaskDuration! - m0.TaskDuration!) * 1000) / gaps.length)} ms |`);
      if (errors.length) log('頁面錯誤', errors.length);
    } finally { await close(); }
  }
  console.log(`改之前：${before === args[0] ? '指定的進入點' : base}\n`);
  console.log('每一輪：\n\n| 情況 | 格數 | 每格間隔 p95 | 超過 20 ms 的格 | 主執行緒工作（每格平均） |');
  console.log('|---|---|---|---|---|');
  for (const line of perRound) console.log(line);
  console.log('\n合計：\n');
  console.log('| 情況 | 格數 | 每格間隔 p50 | p95 | 超過 20 ms 的格 | 主執行緒工作（每格平均） |');
  console.log('|---|---|---|---|---|---|');
  for (const [name, row] of Object.entries(rows)) {
    const slow = row.gaps.filter((g) => g > 20).length;
    console.log(`| ${name} | ${row.frames} | ${r2(pct(row.gaps, 0.5))} ms | ${r2(pct(row.gaps, 0.95))} ms | ${r2((slow / row.gaps.length) * 100)}% | ${r2(row.task / row.frames)} ms |`);
  }
} finally {
  await browser.close();
  for (const b of Object.values(builds)) b.dispose();
  if (worktree) {
    for (const link of links) rmSync(link, { force: true });
    execFileSync('git', ['-C', REPO, 'worktree', 'remove', '--force', worktree], { stdio: 'ignore' });
  }
}
