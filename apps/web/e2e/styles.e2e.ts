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
interface ChartLook { background: string; text: string; grid: string[]; border: string[]; candles: string[]; volume: string[]; ma: string; font: string; fontSize: number }
const lookOf = async (page: Page) => JSON.parse(await page.locator(KL).getAttribute('data-colors') ?? 'null') as ChartLook;
/** 樣式變數算出來的值（給圖表的要和它一樣）。 */
const token = (page: Page, name: string) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
/** 照現在的主題的變數，圖表應該拿到的顏色與字。 */
async function expected(page: Page): Promise<ChartLook> {
  const t = (name: string) => token(page, name);
  const [bg, text, grid, border, up, down, vup, vdown, ma, font, size] = await Promise.all(
    ['--chart-bg', '--chart-text', '--chart-grid', '--chart-border', '--chart-up', '--chart-down', '--chart-volume-up', '--chart-volume-down', '--chart-ma', '--chart-font', '--chart-font-size'].map(t));
  return {
    background: bg!, text: text!, grid: [grid!, grid!], border: [border!, border!], candles: [up!, down!, up!, down!, up!, down!],
    volume: [vup!, vdown!].sort(), ma: ma!, font: font!, fontSize: Number.parseFloat(size!),
  };
}
const waitBars = (page: Page) => page.waitForFunction((sel) => /，\d+ 根$/.test(document.querySelector(sel)?.getAttribute('aria-label') ?? ''), KL, { timeout: 15_000 });

test('B1-2-3 換主題時 K 線圖的顏色跟著變，canvas 還是同一個畫面元素；重新整理、換回來都對', async () => {
  const { context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block' });
  try {
    await addToWatchlist(page, symbols(3));
    await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"]').click();
    await page.waitForFunction((sel) => /SIM:A001 .*，\d+ 根$/.test(document.querySelector(sel)?.getAttribute('aria-label') ?? ''), KL, { timeout: 15_000 });
    const before = await lookOf(page);
    assert.deepEqual(before, await expected(page), '預設的樣子：圖表拿到的就是變數的值（成交量漲、跌兩種）');
    // 認得出原本的 canvas：在元素上做記號，換主題之後還找得到這個記號就是同一個元素。
    await page.evaluate((sel) => { document.querySelectorAll(`${sel} canvas`).forEach((c) => { (c as HTMLCanvasElement & { mark?: number }).mark = 1; }); }, KL);
    const canvases = await page.locator(`${KL} canvas`).count();

    for (const theme of ['b-light', 'c-dark']) {
      await page.goto('/#/settings');
      await page.locator('[data-testid="theme"]').selectOption(theme);
      await page.goto('/#/');
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
      const now = await lookOf(page);
      assert.deepEqual(now, await expected(page), theme);
      assert.notEqual(now.background, before.background, `${theme} 的底色和預設不同`);
      assert.notDeepEqual(now.volume, before.volume, `${theme} 的成交量顏色重設過`);
      const marked = await page.evaluate((sel) => [...document.querySelectorAll(`${sel} canvas`)].filter((c) => (c as HTMLCanvasElement & { mark?: number }).mark === 1).length, KL);
      assert.equal(marked, canvases, `${theme}：canvas 是同一批元素`);
      assert.equal(await page.locator(`${KL} canvas`).count(), canvases);
    }
    const dark = await lookOf(page);
    // 重新整理之後照樣是選的主題（存在裝置上），圖表建好時就拿到那個主題的顏色
    await page.reload();
    await waitBars(page);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'c-dark');
    assert.deepEqual(await lookOf(page), dark);
    // 換回原本的樣子：顏色和一開始一樣
    await page.goto('/#/settings');
    await page.locator('[data-testid="theme"]').selectOption('');
    await page.goto('/#/');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), undefined);
    await waitBars(page);
    assert.deepEqual(await lookOf(page), before);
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

const blank = () => browser.newContext({ ...DESKTOP, baseURL: server.origin, serviceWorkers: 'block' });

test('B1-2-4 主程式的模組在載入時丟出錯誤：馬上看得到錯誤與重新載入，不是一片白，也不帶錯誤訊息裡的主機與鑰匙', async () => {
  const context = await blank();
  try {
    const page = await context.newPage();
    let replaced = 0;
    // 讓主程式裡開機用到的那個模組（app.ts，存配對的那把鍵）在載入時丟錯：白畫面保護（guard.ts）先執行了，畫面掛不上去。
    await page.route('**/assets/app-*.js', async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/(["'`])istock\.device\1/, () => {
        replaced++;
        return `(()=>{throw new Error("連不上 https://${SECRET_HOST}:8443/api/watchlist?key=${SECRET_KEY}")})()`;
      });
      await route.fulfill({ response, body });
    });
    const started = Date.now();
    await page.goto('/');
    await page.locator('#boot-error').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(replaced, 1, '換到了開機用的那一行');
    assert.ok(Date.now() - started < 5000, '主程式跑了就馬上出現，不用等 8 秒');
    assert.equal(await page.locator('#app').evaluate((el) => el.childElementCount), 0);
    assert.equal(await page.locator('#boot-error .boot-error-reload').getAttribute('href'), '/');
    assert.match(await page.locator('#boot-error').innerText(), /程式出了錯/);
    assertNoSecrets(await visibleText(page));
  } finally {
    await context.close();
  }
});

test('B1-2-4 主程式的檔下載失敗（或瀏覽器太舊、程式跑不起來）：等一下就出現錯誤與重新載入', async () => {
  const context = await blank();
  try {
    const page = await context.newPage();
    await page.route('**/assets/app-*.js', (route) => route.abort('connectionrefused'));
    await page.goto('/');
    assert.equal(await page.locator('#boot-error').isVisible(), false, '一開始先不出現（正常開機時畫面早就掛上去了）');
    await page.locator('#boot-error').waitFor({ state: 'visible', timeout: 15_000 });
    assert.ok(await page.locator('#boot-error .boot-error-reload').isVisible());
    assertNoSecrets(await visibleText(page));
  } finally {
    await context.close();
  }
});

test('B1-2-4 開機卡住（IndexedDB 一直不回應）：畫面掛不上去，8 秒後照樣出現錯誤與重新載入', async () => {
  const context = await blank();
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const never = () => ({}) as IDBOpenDBRequest; // 不成功也不失敗
      Object.defineProperty(IDBFactory.prototype, 'open', { value: never });
      Object.defineProperty(IDBFactory.prototype, 'deleteDatabase', { value: never });
      Object.defineProperty(IDBFactory.prototype, 'databases', { value: () => new Promise(() => {}) });
    });
    await page.goto('/');
    await page.locator('#boot-error').waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('#app').evaluate((el) => el.childElementCount), 0);
    assert.match(await page.locator('#boot-error').innerText(), /程式沒有載入完成/, '是 8 秒後出現的那一種，不是出錯時馬上出現的');
    assertNoSecrets(await visibleText(page));
  } finally {
    await context.close();
  }
});

test('B1-2-4 畫面掛上去之前有一個無關的錯誤、之後照樣開機完成：錯誤畫面收回去，不蓋住畫面', async () => {
  const context = await blank();
  try {
    const page = await context.newPage();
    await page.route('**/assets/app-*.js', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `${await response.text()}\nPromise.reject(new Error('無關的錯誤'));\n` });
    });
    // 記下錯誤畫面有沒有出現過：確定走的是「先出現、畫面掛上去才收回去」這條路。
    await page.addInitScript(() => {
      new MutationObserver(() => {
        const box = document.getElementById('boot-error');
        if (box && box.classList.contains('boot-error-now') && !box.hidden) (window as unknown as { shown: boolean }).shown = true;
      }).observe(document, { subtree: true, attributes: true, childList: true });
    });
    await page.goto('/');
    await page.locator('#pair-code').waitFor();
    assert.equal(await page.evaluate(() => (window as unknown as { shown?: boolean }).shown), true, '錯誤畫面先出現過');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#boot-error').isVisible(), false);
    assert.ok(await page.locator('#pair-code').isVisible());
  } finally {
    await context.close();
  }
});

test('B1-2-4 看盤的版面的檔下載失敗：看盤區寫出錯誤與重新載入，狀態列照常', async () => {
  const { context, page } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block' });
  try {
    await page.route('**/assets/desktop-*.js', (route) => route.abort('connectionrefused'));
    await page.reload();
    const failed = page.locator('.board .panel-error');
    await failed.waitFor({ timeout: 15_000 });
    assert.match(await failed.innerText(), /看盤的版面的程式載入失敗/);
    assert.ok(await failed.getByRole('button', { name: '重新載入' }).isVisible());
    assert.ok(await page.locator('.topbar').isVisible());
    assertNoSecrets(await visibleText(page), (await context.cookies()).map((c) => c.value).filter((v) => v.length >= 8));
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
    assert.match(await failed.first().innerText(), /這個面板的程式載入失敗/);
    assert.equal(await failed.first().getAttribute('data-failure'), 'load');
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

test('B1-2-4 模組的檔下載到了、建立面板時丟錯：那個面板寫「出了錯」，不是下載失敗；其他面板照常', async () => {
  const { context, page } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block' });
  try {
    let replaced = 0;
    // 報價面板建立到一半丟錯（模組的檔照常載入，工廠函式跑到一半）。
    await page.route('**/assets/mod-quote-*.js', async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/(["'`])qt-title\1/, () => {
        replaced++;
        return '(()=>{throw new Error("建立到一半")})()';
      });
      await route.fulfill({ response, body });
    });
    await page.reload();
    const failed = page.locator('[data-panel="quote"] .panel-error');
    await failed.first().waitFor({ timeout: 15_000 });
    assert.equal(replaced, 1, '換到了建立面板時用的那一行');
    assert.equal(await failed.first().getAttribute('data-failure'), 'start');
    assert.match(await failed.first().innerText(), /這個面板出了錯/);
    assert.doesNotMatch(await failed.first().innerText(), /建立到一半/, '不顯示程式的錯誤訊息');
    assert.equal(await page.locator('[data-panel="quote"] .qt-name').count(), 0, '建到一半的東西清掉');
    await page.locator('[data-panel="watchlist"] .wl-add input').first().waitFor();
    assert.equal(await page.locator('#boot-error').isVisible(), false);
  } finally {
    await context.close();
  }
});
