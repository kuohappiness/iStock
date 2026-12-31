// 交易分析的瀏覽器測試共用：開一個分頁、換分頁與圖、讀總損益。
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import { FakeAnalysis } from './analysis-kit.ts';
import { pairedPage } from './harness.ts';
import type { E2EServer } from './harness.ts';
import { until } from './scan.ts';

export interface Tab { context: BrowserContext; page: Page; errors: string[]; fake: FakeAnalysis; printed: string[]; replies: string[] }
export const MASK = '••••';

/** 開一個分頁，交易分析由 fake 回答；printed 是主控台寫的，replies 是這一頁拿到的每一份。 */
export async function openTab(browser: Browser, server: E2EServer, fake = new FakeAnalysis(), screen: BrowserContextOptions = { viewport: { width: 1400, height: 850 } }): Promise<Tab> {
  const { context, page, errors } = await pairedPage(browser, server, { colorScheme: 'dark', serviceWorkers: 'block', ...screen });
  const [printed, replies]: [string[], string[]] = [[], []];
  page.on('console', (m) => { printed.push(m.text()); });
  const answer = fake.answer.bind(fake);
  fake.answer = (query) => { const reply = answer(query); replies.push(JSON.stringify(reply)); return reply; };
  await page.routeWebSocket('**/ws', (ws) => fake.route(ws));
  await page.reload();
  await page.waitForSelector('[data-panel="watchlist"]', { state: 'attached' });
  return { context, page, errors, fake, printed, replies };
}
export const enter = (page: Page) => page.evaluate(() => { location.hash = '#/page/trade-analysis'; });
export const leave = (page: Page) => page.evaluate(() => { location.hash = '#/'; });
export const button = (page: Page, name: string) => page.locator('.ta-body').getByRole('button', { name, exact: true }).first();
/** 現在的圖等到了（沒有「正在拿資料」）。 */
export const ready = (page: Page) => until(() => page.locator('.ta').innerText(), (t) => t.includes('總損益') && !t.includes('正在拿資料'), '畫好');
export async function go(page: Page, tab: string, view?: string): Promise<void> {
  if (await button(page, tab).count() === 0) await button(page, '全部').click();
  await button(page, tab).click();
  if (view) await button(page, view).click();
  await ready(page);
}
export const total = (page: Page) => page.locator('.ta-total strong').innerText();
export const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
export const eye = (page: Page) => page.locator('.privacy-eye').first();
/** 這一頁拿到的每一個大數字與每股的價格，寫在畫面上會是哪幾種字。 */
export function amountsIn(replies: readonly string[]): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, key = ''): void => {
    if (Array.isArray(v)) { for (const x of v) walk(x, key); return; }
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) walk(x, k); return; }
    if (typeof v !== 'number' || key === 'id') return;
    const n = Math.abs(Math.round(v));
    // 2,100 以下的不看：會和年份、圖的座標撞在一起
    if (n >= 2100) { out.add(String(n)); out.add(n.toLocaleString('en-US')); }
    if ((key === 'averageCost' || key === 'price') && v > 0) out.add(v.toFixed(2));
  };
  for (const r of replies) walk(JSON.parse(r));
  return [...out];
}

// ---- 手機與 iPad ----

export const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
export const IPAD = { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true };
export const SECTIONS = { 獲利: 4, 風險: 3, 勝率: 3, 習慣: 5, 成本: 3 } as const;
export const scroll = (page: Page, top: number) => page.locator('.ta').evaluate((e, y) => { e.scrollTop = y; }, top);
/** 捲到哪裡。 */
export const at = (page: Page) => page.locator('.ta').evaluate((e) => Math.round(e.scrollTop));
export const quiet = (page: Page) => until(() => page.locator('.ta').innerText(), (t) => !t.includes('正在拿資料'), '拿好資料');
export const tap = (page: Page, name: string) => button(page, name).tap();
/** 等畫面畫過幾次：捲動、換大小之後，瀏覽器要到下一次畫才通知頁面。 */
export const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => { let n = 4; const next = () => (n-- ? requestAnimationFrame(next) : done()); next(); }));
/** 從頭捲到底，每一張圖都畫出來。 */
export async function down(page: Page): Promise<void> {
  for (let y = 0; ; y += 600) {
    await scroll(page, y);
    await frames(page);
    await quiet(page);
    if (await page.locator('.ta').evaluate((e) => e.scrollTop + e.clientHeight >= e.scrollHeight - 1)) break;
  }
  await until(() => page.locator('.ta-section:not(:has(.ta-view))').count(), (n) => n === 0, '每一張都畫了');
}
/** 跑到畫面外、圖上的字跑到圖外面的：左右捲才看得到，或根本看不到。 */
export const outside = (page: Page): Promise<string[]> => page.locator('.ta').evaluate((root) => {
  const wide = root.getBoundingClientRect();
  const out = root.scrollWidth > root.clientWidth ? [`整頁 ${root.scrollWidth} > ${root.clientWidth}`] : [];
  for (const e of root.querySelectorAll('.ta-body *')) {
    const box = e.getBoundingClientRect();
    const frame = e.tagName === 'text' ? e.closest('svg')!.getBoundingClientRect() : wide;
    if (box.width > 0 && (box.left < frame.left - 1 || box.right > frame.right + 1)) out.push(`${e.tagName} ${e.getAttribute('class')} 「${(e.textContent ?? '').slice(0, 24)}」 ${Math.round(box.left)}～${Math.round(box.right)}`);
    // 自己裝不下、被切掉的
    if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === 'hidden') out.push(`切掉 ${e.getAttribute('class')} 「${(e.textContent ?? '').slice(0, 24)}」`);
  }
  return out;
});
/** 五頁與長期持有，每一頁都捲到底。 */
export async function walk(page: Page, each: (name: string) => Promise<void>): Promise<void> {
  for (const [tab, count] of Object.entries(SECTIONS)) {
    await tap(page, tab);
    await down(page);
    assert.equal(await page.locator('.ta-section').count(), count, tab);
    await each(tab);
  }
  // 換範圍的在最上面，捲下去之後那個位置寫總損益
  await scroll(page, 0);
  await tap(page, '長期持有');
  await down(page);
  await each('長期持有');
  await scroll(page, 0);
  await tap(page, '全部');
  await quiet(page);
}
