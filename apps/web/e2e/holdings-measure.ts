// 庫存面板的量測（docs/tasks/accounting.md 第 3 段 AC-3-6 的掉格；只是參考，不擋合併）。不是測試：印出數字，結果檔（docs/tasks/results/）照它寫。
// 同一個畫面、同樣的 50 檔、壓力情境、CPU 降速 4 倍：左欄輪流放「自選股」與「庫存」，各量幾次比掉格的比例。輪流量，機器忙不忙兩邊一樣。
// 用法：pnpm build:web && node apps/web/e2e/holdings-measure.ts [每次幾秒，預設 20] [幾輪，預設 4] [降速幾倍，預設 4]
import { addToWatchlist, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import { holdings, HOLDINGS_SERVER, position } from './holdings-kit.ts';

const [seconds = 20, rounds = 4, rate = 4] = process.argv.slice(2).map(Number);
const FRAME = 1000 / 60;
const IDS = symbols(50);
const server = await startServer({ instruments: 100, startAt: '09:30', main: HOLDINGS_SERVER, extraArgs: ['--scenario', 'stress', '--subscription-limit', '120'] });
const browser = await launchBrowser();
try {
  const { page, context, errors } = await pairedPage(browser, server, { ...DESKTOP, colorScheme: 'dark' });
  await addToWatchlist(page, IDS);
  await server.admin('test.holdings', { state: holdings(IDS.map((id, i) => position(id, 1000 + i, 50 + i, 55 + i))) });
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').click();
  await page.locator('.privacy-eye').click();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const busy = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value])) as Record<string, number>;
  const measure = async (group: string) => {
    await page.locator('[data-panel="watchlist"] .wl-tabs').getByRole('tab', { name: group, exact: true }).click();
    await page.waitForTimeout(3000);
    const before = await busy();
    const r = await page.evaluate(({ ms, frame }) => new Promise<{ frames: number; lost: number; span: number; longest: number; changes: number }>((done) => {
      let last = 0, first = 0, frames = 0, lost = 0, longest = 0, changes = 0;
      const ob = new MutationObserver((list) => { changes += list.length; });
      ob.observe(document.querySelector('[data-panel="watchlist"]')!, { subtree: true, childList: true, characterData: true });
      const step = (t: number) => {
        if (last) { frames++; lost += Math.max(0, Math.round((t - last) / frame) - 1); longest = Math.max(longest, t - last); } else first = t;
        last = t;
        if (t - first < ms) requestAnimationFrame(step); else { ob.disconnect(); done({ frames, lost, span: t - first, longest, changes }); }
      };
      requestAnimationFrame(step);
    }), { ms: seconds * 1000, frame: FRAME });
    const after = await busy();
    const share = (k: string) => Number(((after[k]! - before[k]!) / (r.span / 1000) * 100).toFixed(1));
    return { 掉格百分比: Number((100 * r.lost / (r.lost + r.frames)).toFixed(1)), 最久一格毫秒: Math.round(r.longest), 忙碌百分比: share('TaskDuration'), 程式: share('ScriptDuration'), 排版與樣式: Number((share('LayoutDuration') + share('RecalcStyleDuration')).toFixed(1)), 每秒改幾處: Math.round(r.changes / (r.span / 1000)) };
  };
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
  const out: Record<string, Awaited<ReturnType<typeof measure>>[]> = { 自選股: [], 庫存: [] };
  // 先後對調，免得總是同一邊先量
  for (let i = 0; i < rounds; i++) for (const group of i % 2 ? ['庫存', '自選股'] : ['自選股', '庫存']) out[group]!.push(await measure(group));
  for (const [group, list] of Object.entries(out)) {
    console.log(group);
    console.table(list);
    console.log('平均掉格', (list.reduce((n, x) => n + x.掉格百分比, 0) / list.length).toFixed(1), '平均忙碌', (list.reduce((n, x) => n + x.忙碌百分比, 0) / list.length).toFixed(1));
  }
  if (errors.length) console.log('頁面錯誤', errors);
} finally {
  await browser.close();
  await server.dispose();
}
