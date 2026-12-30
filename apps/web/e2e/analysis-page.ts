// 交易分析的瀏覽器測試共用：開一個分頁、換分頁與圖、讀總損益。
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
