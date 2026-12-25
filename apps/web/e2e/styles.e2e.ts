// 網頁 App 的端對端測試：第一批第 2 段（docs/tasks/first-release-batch1.md，樣式變數、白畫面保護）的 B1-2-3、B1-2-4，
// 第 5 段（套用設計、樣式自訂）的 B1-5-1、B1-5-2、B1-5-3、B1-5-5、B1-5-6（B1-5-4 與對比在 apps/web/tests/themes.test.ts、packages/model/tests/manifest.test.ts）。
// B1-2-2（換變數前後算出來的樣式都一樣）是一次性的比對，用 apps/web/e2e/style-snapshot.ts，結果寫在規格的結果檔（docs/tasks/results/first-release-batch1.md）。
// 跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, Page } from 'playwright';
import { decodeSnapshots, encodeSnapshots } from '@istock/sdk';
import { addDesktopPanel, addToWatchlist, closeTab, DESKTOP, launchBrowser, pairedPage, showTab, startServer, symbols } from './harness.ts';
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
interface ChartLook { background: string; text: string; grid: string[]; border: string[]; candles: string[]; volume: string[]; ma: string; lines: string[]; font: string; fontSize: number }
const lookOf = async (page: Page) => JSON.parse(await page.locator(KL).getAttribute('data-colors') ?? 'null') as ChartLook;
/** 樣式變數算出來的值（給圖表的要和它一樣）。 */
const token = (page: Page, name: string) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
/** 照現在的主題的變數，圖表應該拿到的顏色與字。 */
async function expected(page: Page): Promise<ChartLook> {
  const t = (name: string) => token(page, name);
  const [bg, text, grid, border, up, down, vup, vdown, ma, font, size] = await Promise.all(
    ['--chart-bg', '--chart-text', '--chart-grid', '--chart-border', '--chart-up', '--chart-down', '--chart-volume-up', '--chart-volume-down', '--chart-ma', '--chart-font', '--chart-font-size'].map(t));
  // 8 條線的顏色（docs/tasks/ma-lines.md 3.6）
  const lines = await Promise.all(['--chart-ma', ...Array.from({ length: 7 }, (_, i) => `--chart-ma-${i + 2}`)].map(t));
  return {
    background: bg!, text: text!, grid: [grid!, grid!], border: [border!, border!], candles: [up!, down!, up!, down!, up!, down!],
    volume: [vup!, vdown!], ma: ma!, lines, font: font!, fontSize: Number.parseFloat(size!),
  };
}
const waitBars = (page: Page) => page.waitForFunction((sel) => /，\d+ 根$/.test(document.querySelector(sel)?.getAttribute('aria-label') ?? ''), KL, { timeout: 15_000 });

/** 認得出原本的 canvas：在元素上做記號，之後還找得到這個記號就是同一個元素。 */
const markCanvases = (page: Page) => page.evaluate((sel) => { document.querySelectorAll(`${sel} canvas`).forEach((c) => { (c as HTMLCanvasElement & { mark?: number }).mark = 1; }); return document.querySelectorAll(`${sel} canvas`).length; }, KL);
const markedCanvases = (page: Page) => page.evaluate((sel) => [...document.querySelectorAll(`${sel} canvas`)].filter((c) => (c as HTMLCanvasElement & { mark?: number }).mark === 1).length, KL);
const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);
async function openChart(page: Page): Promise<void> {
  await addToWatchlist(page, symbols(3));
  await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"]').click();
  await page.waitForFunction((sel) => /SIM:A001 .*，\d+ 根$/.test(document.querySelector(sel)?.getAttribute('aria-label') ?? ''), KL, { timeout: 15_000 });
}
/** 設定頁〈外觀〉選深淺色。 */
async function chooseScheme(page: Page, mode: 'system' | 'dark' | 'light'): Promise<void> {
  await page.goto('/#/settings');
  await page.getByTestId('appearance-mode').selectOption(mode);
}

test('B1-2-3 與第 5 段第 3 點：固定深色、淺色、跟著系統，K 線圖的顏色跟著變，canvas 還是同一個；重新整理還在；瀏覽器的 theme-color 跟著底色', async () => {
  const { context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await openChart(page);
    assert.equal(await theme(page), 'istock.theme-pro/calm-dark', '預設跟著系統：系統是深色');
    const dark = await lookOf(page);
    assert.deepEqual(dark, await expected(page), '圖表拿到的就是變數的值（成交量漲、跌兩種）');
    assert.equal(dark.background, '#000000', '專業高密度的深色');
    const canvases = await markCanvases(page);
    const meta = () => page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute('content'));
    assert.equal(await meta(), '#000000');

    await chooseScheme(page, 'light');
    await page.goto('/#/');
    assert.equal(await theme(page), 'istock.theme-pro/calm-light');
    const light = await lookOf(page);
    assert.deepEqual(light, await expected(page));
    assert.equal(light.background, '#ffffff');
    assert.notDeepEqual(light.volume, dark.volume, '成交量的顏色重設過');
    assert.equal(await markedCanvases(page), canvases, 'canvas 是同一批元素');
    assert.equal(await page.locator(`${KL} canvas`).count(), canvases);
    assert.equal(await meta(), '#ffffff');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'light');

    // 重新整理之後照樣是固定淺色（存在裝置上），圖表建好時就拿到淺色
    await page.reload();
    await waitBars(page);
    assert.equal(await theme(page), 'istock.theme-pro/calm-light', '系統是深色，但固定了淺色');
    assert.deepEqual(await lookOf(page), light);

    // 跟著系統：系統換成淺色、再換回深色，畫面馬上跟著換（不用重新整理）
    await chooseScheme(page, 'system');
    await page.goto('/#/');
    await waitBars(page);
    assert.equal(await theme(page), 'istock.theme-pro/calm-dark');
    await markCanvases(page);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'istock.theme-pro/calm-light');
    assert.deepEqual(await lookOf(page), light);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'istock.theme-pro/calm-dark');
    assert.deepEqual(await lookOf(page), dark);
    assert.equal(await markedCanvases(page), canvases);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('B1-5-1 自訂一個顏色、拉字級：畫面與 K 線圖馬上變（canvas 是同一個）；重新整理後還在；「回到原樣」之後和主題的一樣', async () => {
  const { context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await openChart(page);
    const before = await lookOf(page);
    const fontBefore = await token(page, '--fs-base');
    const canvases = await markCanvases(page);
    await page.goto('/#/settings');
    const started = await page.evaluate(() => performance.now());
    await page.locator('.look-color[data-token="--chart-up"] input[type="color"]').fill('#3366ff');
    // 改一個值到畫面變好的時間（量測，不擋合併）：從設定的值到下一個畫面
    const changedMs = await page.evaluate((t0) => new Promise<number>((done) => requestAnimationFrame(() => done(performance.now() - t0))), started);
    console.log(`自訂改一個顏色到下一個畫面：${changedMs.toFixed(0)} 毫秒（含 Playwright 送輸入的時間）`);
    await page.getByTestId('appearance-scale').fill('1.3');
    assert.equal(await token(page, '--chart-up'), '#3366ff');
    assert.equal(await token(page, '--fs-base'), '17px');
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.settings h2')!).fontSize), `${Math.round(15 * 1.3 * 2) / 2}px`, '設定頁本身的字也變大');
    await page.goto('/#/');
    const custom = await lookOf(page);
    assert.deepEqual(custom, await expected(page));
    assert.deepEqual(custom.candles, ['#3366ff', before.candles[1], '#3366ff', before.candles[3], '#3366ff', before.candles[5]]);
    assert.equal(custom.fontSize, 15.5, 'K 線圖刻度的字跟著整體字級');
    assert.equal(await markedCanvases(page), canvases, 'canvas 是同一批元素');

    await page.reload();
    await waitBars(page);
    assert.deepEqual(await lookOf(page), custom, '重新整理後還在');
    assert.equal(await token(page, '--fs-base'), '17px');

    await page.goto('/#/settings');
    await page.getByTestId('appearance-reset').click();
    await page.goto('/#/');
    assert.deepEqual(await lookOf(page), before, '回到原樣：和主題的一樣');
    assert.equal(await token(page, '--fs-base'), fontBefore);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('B1-5-2 存的外觀被改壞（不是顏色、不認得的變數、帶 ; 或 url(、整份不是 JSON）：壞的丟掉、其他照用，畫面不白，設定頁寫出丟了幾項', async () => {
  const bad = JSON.stringify({
    mode: 'light', scale: 1.2, swap: 'yes',
    colors: { 'istock.theme-pro/calm-light': { '--up': '#0000ff', '--down': 'notacolor', '--bg': 'red;}html{display:none', '--text': 'url(https://example.invalid/x)', '--nope': '#fff' } },
  });
  for (const [raw, droppedText, applied] of [[bad, '5', true], ['{這不是 JSON', '1', false]] as const) {
    const { context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
    try {
      await page.evaluate((v) => localStorage.setItem('istock.appearance', v), raw);
      await page.reload();
      await page.locator('[data-panel="watchlist"] .wl-add input').first().waitFor({ timeout: 15_000, state: 'attached' });
      assert.equal(await page.locator('#boot-error').isVisible(), false, '畫面不白');
      if (applied) {
        assert.equal(await theme(page), 'istock.theme-pro/calm-light', '好的那幾項照用（固定淺色）');
        assert.equal(await token(page, '--up'), '#0000ff');
        assert.equal(await token(page, '--fs-base'), '15.5px');
        assert.equal(await token(page, '--bg'), '#ffffff', '壞的不用');
        assert.equal(await token(page, '--text'), '#000000');
      } else {
        assert.equal(await theme(page), 'istock.theme-pro/calm-dark', '整份讀不懂：全部用預設（跟著系統）');
      }
      await page.goto('/#/settings');
      assert.match(await page.getByTestId('appearance-dropped').innerText(), new RegExp(`有 ${droppedText} 項讀不懂`));
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});

test('B1-5-3 漲跌對調：漲、跌、漲停、跌停、閃色、K 線、成交量、五檔的買賣價都換過來；再按一次換回原樣', async () => {
  const { context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await openChart(page);
    // 五檔疊在左下那組分頁裡（docs/tasks/desktop-layout.md 第 1 段）：點標籤才看得到
    await showTab(page, '五檔');
    const names = ['--up', '--down', '--limit-up', '--limit-down', '--flash-up', '--flash-down', '--chart-up', '--chart-down', '--chart-volume-up', '--chart-volume-down'];
    const read = () => Promise.all(names.map((n) => token(page, n)));
    // 五檔（P03-F）委買、委賣比例條的紅綠（買價、賣價的顏色看和參考價比，不固定是漲或跌）
    const bookColors = () => page.evaluate(() => ['.bk-ratio-bid', '.bk-ratio-ask'].map((sel) => {
      const c = document.querySelector(`[data-panel="book"][data-link="A"] ${sel}`);
      return c ? getComputedStyle(c).backgroundColor : '';
    }));
    const [base, chart, book] = [await read(), await lookOf(page), await bookColors()];
    await page.goto('/#/settings');
    await page.getByTestId('appearance-swap').click();
    assert.equal(await page.getByTestId('appearance-swap').getAttribute('aria-pressed'), 'true');
    const swapped = await read();
    for (let i = 0; i < names.length; i += 2) {
      assert.equal(swapped[i], base[i + 1], names[i]!);
      assert.equal(swapped[i + 1], base[i], names[i + 1]!);
    }
    await page.goto('/#/');
    const chartSwapped = await lookOf(page);
    assert.deepEqual(chartSwapped.candles, [chart.candles[1], chart.candles[0], chart.candles[3], chart.candles[2], chart.candles[5], chart.candles[4]], 'K 線');
    assert.deepEqual(chartSwapped, await expected(page), '圖表拿到的就是對調後的變數（成交量漲的那一根用原本跌的顏色）');
    assert.deepEqual(chartSwapped.volume, [chart.volume[1], chart.volume[0]], '成交量漲的那一根換成原本跌的顏色（每一根重設過）');
    assert.deepEqual(await bookColors(), [book[1], book[0]], '五檔的委買、委賣比例條');
    await page.goto('/#/settings');
    await page.getByTestId('appearance-swap').click();
    assert.deepEqual(await read(), base, '再按一次換回原樣');
    await page.goto('/#/');
    assert.deepEqual(await lookOf(page), chart);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('外觀預覽：改設定時預覽馬上跟著變（漲跌對調、字級、K 線的顏色、閃色）；捲到下面還看得到；電腦放右邊、手機放上面', async () => {
  for (const [name, layout] of [['desktop', { ...DESKTOP }], ['iphone', { ...devices['iPhone 13'] }]] as const) {
    const { context, page, errors } = await pairedPage(browser, server, { ...layout, serviceWorkers: 'block', colorScheme: 'dark' });
    try {
      if (name === 'desktop') {
        // 電腦：先把五檔面板關掉（編輯版面才關得掉）、重新整理，看盤區就不會載入五檔的樣式，預覽要自己載（loadStyles）
        await closeTab(page, '五檔');
        await page.waitForTimeout(500);
        await page.reload();
        await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
      }
      await page.goto('/#/settings');
      const preview = page.getByTestId('appearance-preview');
      await preview.waitFor();
      // 預覽借用面板模組的樣式：五檔的表頭和真的面板一樣是小一號的字（看盤區沒有五檔面板時也是）
      if (name === 'desktop') assert.equal(await page.locator('[data-panel="book"]').count(), 0, '電腦：看盤區沒有開著的五檔面板');
      await page.waitForFunction(() => {
        const th = document.querySelector('[data-testid="appearance-preview"] .bk-table th');
        return th !== null && getComputedStyle(th).fontSize !== getComputedStyle(document.body).fontSize;
      }, undefined, { timeout: 5000 });
      const style = (testid: string, prop: string) => page.getByTestId(testid).evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
      const candle = () => page.locator('[data-testid="preview-chart"] rect.pv-candle-up').first().evaluate((el) => getComputedStyle(el).fill);
      const up = await style('preview-price', 'color');
      const size = Number.parseFloat(await style('preview-price', 'font-size'));
      const chartUp = await candle();
      assert.equal(chartUp, await style('preview-price', 'color'), `${name}：K 線漲的顏色預設和漲一樣`);
      // 漲跌對調：預覽的價格變成原本跌的顏色，K 線也換
      const down = await page.locator('[data-testid="appearance-preview"] .bk-table td.ask').first().evaluate((el) => getComputedStyle(el).color);
      await page.getByTestId('appearance-swap').click();
      assert.equal(await style('preview-price', 'color'), down, `${name}：對調後漲用原本跌的顏色`);
      assert.notEqual(await candle(), chartUp, `${name}：K 線跟著換`);
      await page.getByTestId('appearance-swap').click();
      assert.equal(await style('preview-price', 'color'), up);
      // 整體字級拉到 130%：預覽的價格跟著放大
      await page.getByTestId('appearance-scale').fill('1.3');
      assert.ok(Number.parseFloat(await style('preview-price', 'font-size')) > size * 1.2, `${name}：字級跟著變`);
      // 閃色：預覽的範例一成交價每 2 秒閃一次，閃多久照設定（拉到 1 秒量一次）；拉到 0 就不閃
      await page.getByTestId('appearance-flash').fill('1');
      const flashMs = await page.getByTestId('preview-last').evaluate((el) => new Promise<number>((resolve) => {
        let since = 0;
        new MutationObserver(() => {
          const on = /flash-/.test(el.className);
          if (on && !since) since = performance.now();
          else if (!on && since) resolve(performance.now() - since);
        }).observe(el, { attributes: true, attributeFilter: ['class'] });
      }));
      assert.ok(flashMs > 800 && flashMs < 1400, `${name}：閃 1 秒（量到 ${flashMs.toFixed(0)} ms）`);
      await page.getByTestId('appearance-flash').fill('0');
      const flashedAtZero = await page.getByTestId('preview-last').evaluate((el) => new Promise<boolean>((resolve) => {
        const watch = new MutationObserver(() => { if (/flash-/.test(el.className)) resolve(true); });
        watch.observe(el, { attributes: true, attributeFilter: ['class'] });
        setTimeout(() => { watch.disconnect(); resolve(/flash-/.test(el.className)); }, 4500);
      }));
      assert.equal(flashedAtZero, false, `${name}：拉到 0 就不閃`);
      // 往下捲到外觀的最後一個按鈕剛好露出來：預覽還在畫面裡（跟著停在上面）。不用 scrollIntoViewIfNeeded：它把按鈕捲到正中間，
      // 外觀下面的設定變長時（頂端一行多了「顯示加權指數」）會捲過外觀這一段的底，預覽跟著這一段離開是對的
      await page.getByTestId('appearance-reset').evaluate((el) => el.scrollIntoView({ block: 'end' }));
      const box = (await preview.boundingBox())!;
      const viewport = page.viewportSize()!;
      assert.ok(box.y >= 0 && box.y < viewport.height / 2, `${name}：捲到下面預覽還看得到（y=${box.y.toFixed(0)}）`);
      // 收合用的標題也停在上面、沒被捲走（手機上按它把預覽收起來）
      const summary = (await page.locator('.look-preview > summary').boundingBox())!;
      const scroller = (await page.locator('.settings').boundingBox())!;
      assert.ok(summary.y >= scroller.y - 0.5, `${name}：預覽的標題沒被捲走（標題 y=${summary.y.toFixed(0)}，捲動區 y=${scroller.y.toFixed(0)}）`);
      const controls = (await page.locator('.look-controls').boundingBox())!;
      if (name === 'desktop') assert.ok(box.x > controls.x + controls.width - 1, '電腦：預覽在設定的右邊');
      else assert.ok(box.width > viewport.width * 0.8, '手機：預覽在上面，佔滿寬度');
      if (name === 'desktop') {
        // 鍵盤走到拉桿：看得到焦點框（拉桿沒有邊框可以變色）
        await page.getByTestId('appearance-scale').focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        const ring = await page.evaluate(() => { const el = document.activeElement!; return { testid: el.getAttribute('data-testid'), outline: getComputedStyle(el).outlineStyle }; });
        assert.deepEqual(ring, { testid: 'appearance-scale', outline: 'solid' }, '拉桿有焦點框');
      }
      await page.getByTestId('appearance-reset').click();
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});

test('iPhone、iPad 頂端那一條照 iOS 26 的規則擺（是不是真的不糊要實機看）：頂端正中間往下 4 像素點到的是一條 fixed、夠寬、不透明、和上面那條同色的窄條，更新提示出現時也是；不蓋到上面那條的字；沒有觸控螢幕的電腦沒有；關於頁的頂端檢查量得到', async () => {
  for (const [name, layout] of [['iphone', { ...devices['iPhone 13'] }], ['ipad', { ...devices['iPad (gen 7)'] }], ['desktop', { ...DESKTOP }]] as const) {
    const { context, page, errors } = await pairedPage(browser, server, { ...layout, serviceWorkers: 'block', colorScheme: 'dark' });
    try {
      for (const route of ['/#/', '/#/settings']) {
        await page.goto(route);
        await page.waitForTimeout(300);
        const edge = await page.evaluate(() => {
          const strip = document.querySelector('.top-edge') as HTMLElement;
          const bar = document.querySelector('.topbar') as HTMLElement;
          const s = getComputedStyle(strip);
          const r = strip.getBoundingClientRect();
          // 上面那條裡最上面的字或按鈕（看不到的、只給讀螢幕的 1×1 不算）；手機正常連線時上面那條裡沒有東西，就看它下面的頁面從哪裡開始
          const tops = [...bar.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 1 && r.height > 1).map((r) => r.top);
          const contentTop = tops.length > 0 ? Math.min(...tops) : bar.getBoundingClientRect().bottom;
          // 讀不懂的顏色寫法當成透明（測試失敗），不當成不透明
          const alpha = (c: string) => { const m = /^rgba?\(([^)]+)\)$/.exec(c); const parts = m ? m[1]!.split(',') : []; return parts.length === 4 ? Number(parts[3]) : parts.length === 3 ? 1 : 0; };
          const vw = document.documentElement.clientWidth;
          const hit = document.elementFromPoint(vw / 2, 4);
          // 更新提示出現時再點一次（提示在頂端正中間）
          const banner = document.createElement('button');
          banner.className = 'update-banner';
          banner.textContent = '有新版本，點一下更新';
          document.body.append(banner);
          const hitWithBanner = document.elementFromPoint(vw / 2, 4);
          banner.remove();
          return { display: s.display, position: s.position, top: r.top, bottom: r.bottom, width: r.width, height: r.height, color: s.backgroundColor, alpha: alpha(s.backgroundColor), bar: getComputedStyle(bar).backgroundColor, contentTop, vw, hit: hit === strip, hitWithBanner: hitWithBanner === strip };
        });
        if (name === 'desktop') { assert.equal(edge.display, 'none', '沒有觸控螢幕的電腦沒有這一條'); continue; }
        assert.equal(edge.position, 'fixed', `${name} ${route}：fixed`);
        assert.ok(edge.top <= 0 && edge.bottom > 4, `${name} ${route}：蓋到頂端往下 4 像素（${edge.top}～${edge.bottom}）`);
        assert.ok(edge.width >= 0.9 * (edge.vw - 8), `${name} ${route}：寬度至少九成（${edge.width}／${edge.vw}）`);
        assert.ok(edge.height > 10, `${name} ${route}：高度超過 10 像素（${edge.height}），WebKit 直接讀底色`);
        assert.ok(edge.alpha >= 0.75, `${name} ${route}：不透明（${edge.color}）`);
        assert.equal(edge.color, edge.bar, `${name} ${route}：和上面那條同色，看不出來`);
        assert.ok(edge.bottom <= edge.contentTop + 0.5, `${name} ${route}：不蓋到上面那條的字（窄條到 ${edge.bottom}，字從 ${edge.contentTop}）`);
        assert.ok(edge.hit, `${name} ${route}：頂端正中間往下 4 像素點到的是窄條`);
        assert.ok(edge.hitWithBanner, `${name} ${route}：更新提示出現時，點到的還是窄條`);
      }
      // 關於頁的頂端檢查（實機用來分辨是哪一種情況）：模擬的瀏覽器不是主畫面 App、沒有狀態列的安全區域，頂端點到窄條
      await page.goto('/#/about');
      const check = page.getByTestId('top-check');
      await check.waitFor();
      if (name === 'desktop') assert.match(await check.innerText(), /頂端點到 沒有/, '電腦：沒有窄條');
      else {
        assert.equal(await check.getAttribute('data-kind'), 'browser', `${name}：不是主畫面 App`);
        assert.match(await check.innerText(), /瀏覽器｜狀態列設定 default｜安全區域 0｜高度 \d+／\d+｜頂端點到 div\.top-edge/, `${name}：量到的數字`);
      }
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});

test('B1-5-5 對比提示：把文字調成和面板底色差不多，設定頁寫出是哪兩個顏色；照樣存得了', async () => {
  const { context, page } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await page.goto('/#/settings');
    assert.equal(await page.getByTestId('appearance-contrast').count(), 0, '內建的主題沒有提示');
    await page.locator('.look-color[data-token="--text"] input[type="color"]').fill('#1a1a1a');
    const warn = await page.getByTestId('appearance-contrast').innerText();
    assert.match(warn, /「文字」在「面板底色」上的對比只有 1\.\d:1/);
    assert.equal(await token(page, '--text'), '#1a1a1a', '照樣存（使用者自己的選擇）');
    await page.getByTestId('appearance-reset').click();
    assert.equal(await page.getByTestId('appearance-contrast').count(), 0);
  } finally {
    await context.close();
  }
});

/** 一個面板裡每一段字實際畫出來的範圍（被捲動、ellipsis 裁掉的部分不算），兩兩重疊的列出來。 */
async function overlaps(page: Page, panel: string): Promise<string[]> {
  return page.evaluate((sel) => {
    const out: string[] = [];
    const root = document.querySelector(sel);
    if (!root) return [`找不到 ${sel}`];
    const boxes: { text: string; r: DOMRect }[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.textContent?.trim();
      const parent = n.parentElement;
      if (!text || !parent || parent.closest('[hidden], .wl-sr, .sr-only') || getComputedStyle(parent).visibility === 'hidden') continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      let r = range.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // 裁到會裁字的祖先（overflow 不是 visible 的）裡
      for (let a: Element | null = parent; a && a !== root.parentElement; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.display === 'none') { r = new DOMRect(0, 0, 0, 0); break; }
        if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
          const c = a.getBoundingClientRect();
          const x = Math.max(r.left, c.left), y = Math.max(r.top, c.top);
          r = new DOMRect(x, y, Math.max(0, Math.min(r.right, c.right) - x), Math.max(0, Math.min(r.bottom, c.bottom) - y));
        }
      }
      if (r.width > 0 && r.height > 0) boxes.push({ text, r });
    }
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!.r, b = boxes[j]!.r;
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        // 半個像素以內是字型的行高四捨五入，不算
        if (w > 0.5 && h > 0.5) out.push(`「${boxes[i]!.text}」和「${boxes[j]!.text}」重疊 ${w.toFixed(1)}×${h.toFixed(1)}`);
      }
    }
    if (boxes.length < 3) out.push(`${sel} 只有 ${boxes.length} 段字（畫面沒準備好？）`);
    return out;
  }, panel);
}

test('B1-5-6 字級拉到最大與最小：電腦、iPad、iPhone 三種版面的自選股、報價、五檔，字互不重疊', async () => {
  const layouts = { desktop: { ...DESKTOP }, ipad: { ...devices['iPad Pro 11 landscape'] }, iphone: { ...devices['iPhone 13'] } };
  for (const [name, options] of Object.entries(layouts)) {
    const { context, page } = await pairedPage(browser, server, { ...options, serviceWorkers: 'block', colorScheme: 'dark' });
    try {
      await addToWatchlist(page, symbols(5));
      // 電腦、iPad：報價面板不在預設版面，五檔疊在左下那組分頁裡（docs/tasks/desktop-layout.md 第 1 段）
      if (name !== 'iphone') { await addDesktopPanel(page, 'quote'); await showTab(page, '五檔'); }
      await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').first().click();
      await page.waitForFunction(() => document.querySelector('[data-panel="quote"] [data-testid=quote-last]')?.getAttribute('data-value') !== '', null, { timeout: 15_000 });
      // 量法本身抓得到重疊：在報價面板放兩段疊在一起的字，要被列出來
      await page.locator('[data-panel="quote"]').first().scrollIntoViewIfNeeded();
      await page.evaluate(() => {
        const q = document.querySelector('[data-panel="quote"]')!;
        const r = q.getBoundingClientRect();
        for (const t of ['疊一', '疊二']) { const s = document.createElement('span'); s.className = 'e2e-overlap'; s.textContent = t; Object.assign(s.style, { position: 'fixed', left: `${r.left + 4}px`, top: `${r.top + 4}px` }); q.prepend(s); }
      });
      const probe = await overlaps(page, '[data-panel="quote"]');
      assert.ok(probe.some((o) => o.includes('疊一') && o.includes('疊二')), `${name}：量法抓得到重疊 ${JSON.stringify(probe)}`);
      await page.evaluate(() => document.querySelectorAll('.e2e-overlap').forEach((e) => e.remove()));
      for (const [scale, price] of [['1.3', '48'], ['0.85', '14']] as const) {
        await page.goto('/#/settings');
        await page.getByTestId('appearance-scale').fill(scale);
        await page.getByTestId('appearance-price').fill(price);
        await page.getByTestId('appearance-density').fill(scale === '1.3' ? '2' : '0.5');
        await page.goto('/#/');
        await page.waitForTimeout(300);
        for (const panel of ['watchlist', 'quote', 'book']) {
          const sel = `[data-panel="${panel}"]`;
          // 手機一次一頁（換頁用底部快捷列）：自選股在第一頁，報價、五檔在個股頁（點自選股的列換過去）
          if (name === 'iphone') {
            // 已經在自選股頁時再點群組列是換群組：不在那一頁才點
            const toList = async () => { if (await page.locator('section.phone-list').isHidden()) await page.locator('.tabbar [data-tab="list"]').click(); };
            if (panel === 'watchlist') await toList();
            else if (await page.locator('section.phone-stock').isHidden()) {
              await toList();
              await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').first().click();
            }
            // 五檔在下層的「五檔」分頁（草稿 P09）
            if (panel === 'book') {
              const tab = page.locator('.phone-stock .pp-tab[data-tab="五檔"]');
              if (await tab.getAttribute('aria-selected') !== 'true') await tab.click();
            }
            await page.locator(sel).first().waitFor({ state: 'visible' });
          }
          await page.locator(sel).first().scrollIntoViewIfNeeded();
          assert.deepEqual(await overlaps(page, sel), [], `${name} 字級 ${scale}、價格 ${price}px 的${panel}`);
        }
      }
    } finally {
      await context.close();
    }
  }
});

test('第 2 段試看時存的主題：選過 B 淺色的換成固定淺色，舊的鍵刪掉', async () => {
  const { context, page } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await page.evaluate(() => { localStorage.removeItem('istock.appearance'); localStorage.setItem('istock.theme', 'b-light'); });
    await page.reload();
    await page.locator('[data-panel="watchlist"] .wl-add input').first().waitFor({ timeout: 15_000, state: 'attached' });
    assert.equal(await theme(page), 'istock.theme-pro/calm-light');
    assert.equal(await page.evaluate(() => localStorage.getItem('istock.theme')), null);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('istock.appearance') ?? '{}').mode), 'light');
  } finally {
    await context.close();
  }
});

// ---- 閃色（第 5 段第 2 點、審查 S1、M1）----

/** 記下每一次閃色：哪個元素、哪一檔、什麼時候加上、什麼時候拿掉。 */
async function recordFlashes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { flashes: { tag: string; cls: string; instrument: string; on: number; off?: number }[] };
    w.flashes = [];
    const open = new Map<Element, number>();
    // 同一批裡同一格合起來看（第三輪審查的小 1）：每一筆之後的 class 是下一筆的 oldValue，最後是現在的 class。
    // 已經在閃的，最後沒有閃色才算結束（漲閃直接換跌閃中間那一刻沒有閃色，不拆成兩次）；
    // 沒在閃的，最後有閃色算開始；中間閃了又拿掉（重畫列）記一筆長度 0 的。
    new MutationObserver((records) => {
      const now = performance.now();
      const byElement = new Map<Element, string[]>();
      for (const r of records) {
        const el = r.target as Element;
        const list = byElement.get(el);
        if (list) list.push(r.oldValue ?? ''); else byElement.set(el, []);
      }
      for (const [el, between] of byElement) {
        const after = el.className;
        const states = [...between, after];
        const at = open.get(el);
        const flashingNow = /\bjump-/.test(after);
        const push = (cls: string, off?: number) => w.flashes.push({ tag: el.tagName, cls, instrument: el.closest('tr')?.getAttribute('data-instrument') ?? '', on: now, ...(off === undefined ? {} : { off }) });
        if (at !== undefined) {
          if (!flashingNow) { w.flashes[at]!.off = now; open.delete(el); }
        } else if (flashingNow) {
          open.set(el, w.flashes.length);
          push(after);
        } else {
          const blink = states.find((c) => /\bjump-/.test(c));
          if (blink !== undefined) push(blink, now);
        }
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  });
}
const flashes = (page: Page) => page.evaluate(() => (window as unknown as { flashes: { tag: string; cls: string; instrument: string; on: number; off?: number }[] }).flashes);

test('跳價：沒在看的列（沒訂逐筆、價格靠即時推來的快照）也閃；只在成交價底下閃一條細線（電腦版第 3 段，和手機一樣），閃色長短的 2.5 倍之後拿掉', async () => {
  const { context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await addToWatchlist(page, symbols(8));
    await page.waitForSelector('[data-panel="watchlist"] tr[data-from="snapshot"]', { timeout: 15_000 });
    await recordFlashes(page);
    // 模擬行情 10:00 起 6 秒內只有兩三檔跳價，固定等 6 秒時哪一檔剛好落在外面就失敗（頁面打開慢一點就會）：
    // 等到至少兩檔沒訂逐筆的列閃過、而且至少兩次閃完拿掉，最多 30 秒
    await page.waitForFunction(() => {
      const all = (window as unknown as { flashes: { instrument: string; off?: number }[] }).flashes;
      const snap = new Set([...document.querySelectorAll('[data-panel="watchlist"] tr[data-from="snapshot"]')].map((tr) => tr.getAttribute('data-instrument')));
      return new Set(all.filter((f) => snap.has(f.instrument)).map((f) => f.instrument)).size >= 2 && all.filter((f) => f.off !== undefined).length >= 2;
    }, null, { timeout: 30_000, polling: 200 }).catch(() => { /* 下面的斷言會說差在哪 */ });
    const all = await flashes(page);
    const fromSnapshot = await page.evaluate(() => [...document.querySelectorAll('[data-panel="watchlist"] tr[data-from="snapshot"]')].map((tr) => tr.getAttribute('data-instrument')));
    const flashed = new Set(all.map((f) => f.instrument));
    assert.ok([...flashed].filter((id) => fromSnapshot.includes(id)).length >= 2, `沒訂逐筆的列也閃（閃過的：${[...flashed].join('、')}）`);
    for (const f of all) {
      assert.equal(f.tag, 'SPAN', '只閃成交價的字底下，不是整列、整格');
      assert.match(f.cls, /\bwl-price\b/, '是成交價');
      // 閃的時候價格又變了會延長（從最後一次算），所以只量下限；上限看下面停住行情之後全部拿掉（第二輪審查的小 5）
      // 下限 800：細線留閃色時間的 2.5 倍（0.4 秒 → 1 秒），改回 1 倍（0.4 秒）時失敗（第 3 段第 1 輪查核 S1）
      if (f.off !== undefined && f.off > f.on) assert.ok(f.off - f.on >= 800, `閃 ${(f.off - f.on).toFixed(0)} 毫秒（主題是 0.4 秒，細線留 2.5 倍）`);
    }
    const ended = all.filter((f) => f.off !== undefined);
    assert.ok(ended.length >= 2, '有拿掉');
    assert.ok(ended.some((f) => f.off! - f.on <= 1500), '只閃一次的在 1 秒左右拿掉（0.4 秒的 2.5 倍）');
    // 時間到就拿掉、不會一直留著：行情停住 1.5 秒之後一格都不閃
    await server.pause();
    try {
      await page.waitForTimeout(1500);
      assert.deepEqual((await flashes(page)).filter((f) => f.off === undefined), []);
    } finally {
      await server.resume();
    }
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('閃色：長短設 0、系統設「減少動態效果」都不閃；重新連上時補送的那一份、重拿的整份讓價格變了也不閃', async () => {
  // 長短設 0
  {
    const { context, page } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
    try {
      await addToWatchlist(page, symbols(8));
      await page.goto('/#/settings');
      await page.getByTestId('appearance-flash').fill('0');
      await page.goto('/#/');
      await recordFlashes(page);
      await page.waitForTimeout(4000);
      assert.deepEqual(await flashes(page), [], '閃色設 0');
    } finally {
      await context.close();
    }
  }
  // 減少動態效果
  {
    const { context, page } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark', reducedMotion: 'reduce' });
    try {
      await addToWatchlist(page, symbols(8));
      await recordFlashes(page);
      await page.waitForTimeout(4000);
      assert.deepEqual(await flashes(page), [], '減少動態效果');
    } finally {
      await context.close();
    }
  }
  // 斷線期間價格變了，重新連上時伺服器補送的最新一份（WebSocket）不閃（第二輪審查的中 1）：
  // 斷線時行情停住、往後跳；重拿的整份（HTTP）晚 3 秒才給，價格先由補送的那一份改掉
  {
    const { context, page } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
    try {
      await addToWatchlist(page, symbols(8));
      // 只管得到之後開的連線：重新整理讓第一條也經過這裡
      let blocked = false;
      await page.routeWebSocket('**/ws', (ws) => { if (blocked) void ws.close(); else ws.connectToServer(); });
      await page.reload();
      await page.waitForSelector('[data-panel="watchlist"] tr[data-from="live"]', { timeout: 15_000 });
      await page.waitForSelector('[data-panel="watchlist"] tr[data-from="snapshot"]', { timeout: 15_000 });
      const values = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-panel="watchlist"] tr[data-from="snapshot"]')]
        .map((tr) => [tr.getAttribute('data-instrument'), tr.querySelector('td.wl-last .wl-price')?.getAttribute('data-value')])));
      // 先讓伺服器切斷，等斷線後正在看的那兩列也改成快照（第三輪審查的小 2：不然它們一回來就算「變了」，沒驗到補送），再斷網。
      // 先斷網的話，瀏覽器偶爾收不到伺服器的切斷，畫面一直是「即時連線」，等不到這兩列改成快照。
      // 網頁約 1 秒後會自己重連，斷網切不掉已經接好的：切斷以前先擋住新的連線，要接回時才放行
      blocked = true;
      await server.admin('sim.drop');
      await page.waitForFunction(() => !document.querySelector('[data-panel="watchlist"] tr[data-from="live"]'), undefined, { timeout: 15_000 });
      await context.setOffline(true);
      const offline = await values();
      // 斷線期間行情往後跳 2 分鐘（價格一定有幾檔變了），之後停住
      const paused = await server.pause();
      await server.admin('sim.clock', { action: 'jump', ts: paused + 120_000_000 });
      await page.waitForTimeout(1500);
      await page.route('**/api/snapshot', async (route) => { await new Promise((r) => setTimeout(r, 3000)); await route.continue().catch(() => undefined); });
      await recordFlashes(page);
      blocked = false;
      await context.setOffline(false);
      // 接回、訂好（正在看的那一列回到即時）之後再等 1 秒
      await page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A001"][data-from="live"]', { timeout: 15_000 });
      await page.waitForTimeout(1000);
      const changed = Object.entries(await values()).filter(([id, v]) => id in offline && offline[id] !== v).map(([id]) => id);
      assert.ok(changed.length >= 1, '斷線期間有列的價格變了，接回後補上');
      assert.deepEqual((await flashes(page)).filter((f) => changed.includes(f.instrument)), [], '補送的那一份不閃');
    } finally {
      await page.unroute('**/api/snapshot').catch(() => undefined);
      await server.resume();
      await context.close();
    }
  }
  // 重新連上時重拿的快照（HTTP）讓價格變了：行情停著，重拿的那一份把 A003 的成交價改掉
  const { context, page } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await addToWatchlist(page, symbols(8));
    await page.waitForTimeout(1000);
    await server.pause();
    await page.waitForTimeout(1000);
    const cell = page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A003"] td.wl-last .wl-price').first();
    const before = Number(await cell.getAttribute('data-value'));
    let changed = 0;
    await page.route('**/api/snapshot', async (route) => {
      const response = await route.fetch();
      const list = decodeSnapshots(new Uint8Array(await response.body()));
      for (const s of list) if (s.instrument === 'SIM:A003') { s.last = before + 1; changed++; }
      await route.fulfill({ response, body: Buffer.from(encodeSnapshots(list)) });
    });
    await recordFlashes(page);
    await server.admin('sim.drop');
    await page.waitForFunction((v) => document.querySelector('[data-panel="watchlist"] tr[data-instrument="SIM:A003"] td.wl-last .wl-price')?.getAttribute('data-value') === String(v), before + 1, { timeout: 15_000 });
    assert.ok(changed >= 1, '重拿的那一份改到了');
    await page.waitForTimeout(500);
    assert.deepEqual((await flashes(page)).filter((f) => f.instrument === 'SIM:A003'), [], '重拿的整份讓價格變了，不閃');
  } finally {
    await page.unroute('**/api/snapshot');
    await server.resume();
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
    // 報價面板不在預設版面（docs/tasks/desktop-layout.md 第 1 段）：先加進來（版面存著，重新整理後還在）
    await addDesktopPanel(page, 'quote');
    let block = true;
    await page.route('**/assets/mod-quote-*.js', (route) => (block ? route.abort('connectionrefused') : route.continue()));
    await page.reload();
    const failed = page.locator('[data-panel="quote"] .panel-error');
    await failed.first().waitFor({ timeout: 15_000 });
    assert.equal(await failed.count(), await page.locator('[data-panel="quote"]').count(), '每個報價面板都寫出來');
    assert.match(await failed.first().innerText(), /這個面板的程式載入失敗/);
    assert.equal(await failed.first().getAttribute('data-failure'), 'load');
    assert.ok(await failed.first().getByRole('button', { name: '重新載入' }).isVisible());
    await page.locator('[data-panel="watchlist"] .wl-add input').first().waitFor({ state: 'attached' });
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
    await addDesktopPanel(page, 'quote');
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
    await page.locator('[data-panel="watchlist"] .wl-add input').first().waitFor({ state: 'attached' });
    assert.equal(await page.locator('#boot-error').isVisible(), false);
  } finally {
    await context.close();
  }
});
