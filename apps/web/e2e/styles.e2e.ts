// 網頁 App 的端對端測試：第一批第 2 段（docs/tasks/first-release-batch1.md，樣式變數、設計提案、白畫面保護）的 B1-2-3、B1-2-4。
// B1-2-2（換變數前後算出來的樣式都一樣）是一次性的比對，用 apps/web/e2e/style-snapshot.ts，結果寫在規格的〈結果〉。
// 跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, Page } from 'playwright';
import { addToWatchlist, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;

before(async () => {
  server = await startServer({ instruments: 20, startAt: '10:00', history: { ids: symbols(3).map((s) => `SIM:${s}`), from: '2026-10-01', to: '2026-11-30', minuteDays: 3 } });
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  await server?.dispose();
});

const KL = '[data-panel="kline"][data-link="A"] .kl-chart';
const colorsOf = async (page: Page) => JSON.parse(await page.locator(KL).getAttribute('data-colors') ?? 'null') as { background: string; candles: string[]; volume: string[]; ma: string; text: string };
/** 樣式變數算出來的值（給圖表的顏色要和它一樣）。 */
const token = (page: Page, name: string) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);

test('B1-2-3 換主題時 K 線圖的顏色跟著變，canvas 還是同一個畫面元素；換回來顏色也回來', async () => {
  const { context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block' });
  try {
    await addToWatchlist(page, symbols(3));
    await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"]').click();
    await page.waitForFunction((sel) => /SIM:A001 .*，\d+ 根$/.test(document.querySelector(sel)?.getAttribute('aria-label') ?? ''), KL, { timeout: 15_000 });
    const before = await colorsOf(page);
    assert.equal(before.background, await token(page, '--chart-bg'));
    assert.equal(before.candles[0], await token(page, '--chart-up'));
    assert.equal(before.volume.length, 2, '成交量有漲、跌兩種顏色');
    // 認得出原本的 canvas：在元素上做記號，換主題之後還找得到這個記號就是同一個元素。
    await page.evaluate((sel) => { document.querySelectorAll(`${sel} canvas`).forEach((c) => { (c as HTMLCanvasElement & { mark?: number }).mark = 1; }); }, KL);
    const canvases = await page.locator(`${KL} canvas`).count();

    for (const theme of ['b-light', 'c-dark']) {
      await page.goto('/#/settings');
      await page.locator('[data-testid="theme"]').selectOption(theme);
      await page.goto('/#/');
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
      const now = await colorsOf(page);
      assert.equal(now.background, await token(page, '--chart-bg'), theme);
      assert.equal(now.text, await token(page, '--chart-text'), theme);
      assert.equal(now.candles[0], await token(page, '--chart-up'), theme);
      assert.equal(now.candles[1], await token(page, '--chart-down'), theme);
      assert.equal(now.ma, await token(page, '--chart-ma'), theme);
      assert.notEqual(now.background, before.background, `${theme} 的底色和預設不同`);
      assert.notDeepEqual(now.volume, before.volume, `${theme} 的成交量顏色重設過`);
      const marked = await page.evaluate((sel) => [...document.querySelectorAll(`${sel} canvas`)].filter((c) => (c as HTMLCanvasElement & { mark?: number }).mark === 1).length, KL);
      assert.equal(marked, canvases, `${theme}：canvas 是同一批元素`);
      assert.equal(await page.locator(`${KL} canvas`).count(), canvases);
    }
    // 重新整理之後照樣是選的主題（存在裝置上）
    await page.reload();
    await page.waitForSelector(KL);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'c-dark');
    // 換回原本的樣子：顏色和一開始一樣
    await page.goto('/#/settings');
    await page.locator('[data-testid="theme"]').selectOption('');
    await page.goto('/#/');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), undefined);
    await page.waitForFunction((sel) => /，\d+ 根$/.test(document.querySelector(sel)?.getAttribute('aria-label') ?? ''), KL, { timeout: 15_000 });
    const back = await colorsOf(page);
    assert.deepEqual({ ...back, volume: undefined }, { ...before, volume: undefined });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

// 白畫面保護：用一個認得出來的主機名稱與鑰匙，畫面上的文字都不能有它們（瀏覽器的錯誤訊息本身就帶完整的網址）。
const SECRET_HOST = 'istock-e2e-secret-host.example';
const SECRET_KEY = 'E2E-SECRET-KEY-31337'; // leak-ok: 測試自編的假鑰匙，只用來確認錯誤畫面不會顯示它

async function visibleText(page: Page): Promise<string> {
  return page.evaluate(() => document.body.innerText);
}
function assertNoSecrets(text: string, extra: string[] = []): void {
  for (const secret of [SECRET_HOST, SECRET_KEY, '127.0.0.1', `:${server.port}`, '/assets/', ...extra]) {
    assert.ok(!text.includes(secret), `畫面上出現了 ${secret}：${text}`);
  }
}

test('B1-2-4 主程式的模組丟出錯誤：馬上看得到錯誤與重新載入，不是一片白，也不帶錯誤訊息裡的主機與鑰匙', async () => {
  const context = await browser.newContext({ ...DESKTOP, baseURL: server.origin, serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await page.route('**/assets/app-*.js', async (route) => {
      const response = await route.fetch();
      const body = `${await response.text()}\nthrow new Error('連不上 https://${SECRET_HOST}:8443/api/watchlist?key=${SECRET_KEY}');\n`;
      await route.fulfill({ response, body });
    });
    const started = Date.now();
    await page.goto('/');
    await page.locator('#boot-error').waitFor({ state: 'visible', timeout: 5000 });
    assert.ok(Date.now() - started < 5000, '主程式跑了就馬上出現，不用等 8 秒');
    assert.equal(await page.locator('#boot-error .boot-error-reload').getAttribute('href'), '/');
    assert.match(await page.locator('#boot-error').innerText(), /程式出了錯/);
    assertNoSecrets(await visibleText(page));
  } finally {
    await context.close();
  }
});

test('B1-2-4 主程式的檔下載失敗（或瀏覽器太舊、程式跑不起來）：等一下就出現錯誤與重新載入', async () => {
  const context = await browser.newContext({ ...DESKTOP, baseURL: server.origin, serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await page.route('**/assets/app-*.js', (route) => route.abort('connectionrefused'));
    await page.goto('/');
    assert.equal(await page.locator('#boot-error').isVisible(), false, '一開始先不出現（正常開機時主程式早就把它藏起來）');
    await page.locator('#boot-error').waitFor({ state: 'visible', timeout: 15_000 });
    assert.ok(await page.locator('#boot-error .boot-error-reload').isVisible());
    assertNoSecrets(await visibleText(page));
  } finally {
    await context.close();
  }
});

test('B1-2-4 一個模組的檔下載失敗：那個面板寫出錯誤與重新載入的按鈕，其他面板照常；按了重新載入就好了', async () => {
  const { context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block' });
  try {
    const cookies = (await context.cookies()).map((c) => c.value).filter((v) => v.length >= 8);
    let block = true;
    await page.route('**/assets/mod-quote-*.js', (route) => (block ? route.abort('connectionrefused') : route.continue()));
    await page.reload();
    const failed = page.locator('[data-panel="quote"] .panel-error');
    await failed.first().waitFor({ timeout: 15_000 });
    assert.equal(await failed.count(), await page.locator('[data-panel="quote"]').count(), '每個報價面板都寫出來');
    assert.match(await failed.first().innerText(), /這個面板的程式下載失敗/);
    assert.ok(await failed.first().getByRole('button', { name: '重新載入' }).isVisible());
    await page.locator('[data-panel="watchlist"] .wl-add input').first().waitFor();
    assert.equal(await page.locator('#boot-error').isVisible(), false, '畫面已經掛上去，不蓋掉整個畫面');
    assertNoSecrets(await visibleText(page), cookies);
    block = false;
    await Promise.all([page.waitForEvent('load'), failed.first().getByRole('button', { name: '重新載入' }).click()]);
    await page.locator('[data-panel="quote"].qt').first().waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('.panel-error').count(), 0);
    assert.deepEqual(errors.filter((e) => !/mod-quote|dynamically imported module|Failed to fetch/i.test(e)), []);
  } finally {
    await context.close();
  }
});
