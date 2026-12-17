// 網頁 App 的端對端測試：大盤指數第 2 段（畫面，docs/tasks/market-index.md、D-011）。模擬行情的模擬加權 SIM:IX0001（畫面代號 TAIEX）。
// 電腦：頂端的加權在設定頁打開才有（預設關，使用者 2026-12-16）、點了打開加權、選到指數時五檔分價逐筆的標籤藏起來、
// 停在指數重新整理照樣藏、換股不退掉頂端加權的即時成交、1440 寬預設的欄不左右捲、窄視窗不蓋到搜尋框、焦點框整圈看得到。
// 手機：頂端不放加權、自選股列的股名下方寫漲跌點數、指數的個股頁沒有五檔分價、選著指數時關掉逐筆再換回股票打開，「逐筆」出現；
// 商品清單比自選股晚到時代號與藏分頁到了會更正。
// 測試照順序跑，後面的用前面的狀態。
// 跑法：pnpm build:web && node --test apps/web/e2e/market-index.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addToWatchlist, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

const INDEX = 'SIM:IX0001';
let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  // 時鐘走快：頂端的數字要看得到跳
  server = await startServer({ instruments: 20, startAt: '09:30', extraArgs: ['--clock', 'fast', '--speed', '20'] });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, { viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', colorScheme: 'dark' }));
  // 先只放股票：頂端的加權要靠自己（keepLive）收即時，不靠自選股或「最近看過」
  await addToWatchlist(page, symbols(3));
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const top = () => page.locator('.mi-top');
const deskTab = (title: string) => page.locator('.dv-tab', { hasText: title });
async function pickDesk(id: string): Promise<void> {
  await page.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"] .wl-name`).click();
  await page.waitForFunction((x) => document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('data-instrument') === x, id, { timeout: 30_000 });
}
async function setting(testid: string, on: boolean): Promise<void> {
  await page.goto('/#/settings');
  await page.getByTestId(testid).setChecked(on);
  await page.goto('/#/');
}
/** 頂端的指數換過一次字（即時成交有進來）。 */
async function topTicks(): Promise<void> {
  // 起點要是數字（「—」到第一個數字不算跳）
  await page.waitForFunction(() => /\d/.test(document.querySelector('.mi-top .mi-last')?.textContent ?? ''), undefined, { timeout: 30_000 });
  const before = await top().locator('.mi-last').textContent();
  await page.waitForFunction((b) => {
    const t = document.querySelector('.mi-top .mi-last')?.textContent;
    return !!t && t !== '—' && t !== b;
  }, before, { timeout: 30_000 });
}

test('電腦：頂端的加權預設沒有；設定頁打開才出現、數字會跳；加權不在自選股、沒選過時換股照樣即時（keepLive）；點了打開加權（代號寫 TAIEX）', async () => {
  await page.waitForTimeout(1500);
  assert.equal(await top().count(), 0, '預設不顯示');
  await setting('top-index', true);
  await top().waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await top().locator('.mi-name').textContent(), '加權');
  await topTicks();
  // 加權不在自選股裡、也沒選過（不在「最近看過」）：只有 keepLive 讓它即時
  await pickDesk('SIM:A001');
  await pickDesk('SIM:A002');
  await pickDesk('SIM:A003');
  await topTicks();
  await topTicks();
  assert.equal(await top().evaluate((el) => el.classList.contains('stale')), false, '不是快照');
  await top().click();
  await page.waitForFunction((x) => document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('data-instrument') === x, INDEX, { timeout: 30_000 });
  assert.equal(await page.locator('[data-panel="kline"][data-link="A"] .kl-code').textContent(), 'TAIEX', '畫面上的代號照商品清單');
});

/** 存起來的電腦版版面裡，有「五檔」那一組存的是看哪一頁。 */
async function savedActive(): Promise<string | undefined> {
  return page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('istock.layout.desktop') ?? 'null') as { dock?: { grid?: { root?: unknown }; panels?: Record<string, { contentComponent?: string }> } } | null;
    const panels = raw?.dock?.panels ?? {};
    let found: string | undefined;
    const walk = (n: unknown) => {
      const node = n as { type?: string; data?: unknown };
      if (node?.type === 'branch' && Array.isArray(node.data)) node.data.forEach(walk);
      const leaf = node?.data as { views?: string[]; activeView?: string } | undefined;
      if (node?.type === 'leaf' && leaf?.views?.some((v) => panels[v]?.contentComponent === 'book')) found = panels[leaf.activeView ?? '']?.contentComponent;
    };
    walk(raw?.dock?.grid?.root);
    return found;
  });
}
const activeTab = async (title: string) => deskTab(title).evaluate((el) => el.classList.contains('dv-active-tab'));

test('電腦：選到指數時五檔、分價、逐筆的標籤藏起來，換回股票再出現、回到原本看的五檔；暫時換頁不進存檔（第 3 段）', async () => {
  await addToWatchlist(page, ['IX0001']);
  await setting('show-trades', true);
  await pickDesk('SIM:A001');
  for (const t of ['五檔', '分價', '逐筆']) await deskTab(t).waitFor({ state: 'visible' });
  await deskTab('五檔').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.dv-tab.dv-active-tab')].some((t) => t.textContent?.includes('五檔')));
  assert.equal(await savedActive(), 'book', '自己點的五檔存起來');
  await pickDesk(INDEX);
  for (const t of ['五檔', '分價', '逐筆']) await deskTab(t).waitFor({ state: 'hidden' });
  assert.ok(await deskTab('今日走勢').isVisible(), '今日走勢照樣在');
  assert.ok(await activeTab('今日走勢'), '暫時看今日走勢');
  await page.waitForTimeout(300);
  assert.equal(await savedActive(), 'book', '暫時換的頁不存');
  await pickDesk('SIM:A002');
  for (const t of ['五檔', '分價', '逐筆']) await deskTab(t).waitFor({ state: 'visible' });
  assert.ok(await activeTab('五檔'), '換回股票回到五檔');
  // 藏著的時候自己點了別頁：照使用者的，換回股票不換回去
  await pickDesk(INDEX);
  await deskTab('五檔').waitFor({ state: 'hidden' });
  await deskTab('到價提醒').click();
  await pickDesk('SIM:A001');
  await deskTab('五檔').waitFor({ state: 'visible' });
  assert.ok(await activeTab('到價提醒'), '使用者點的到價提醒');
  assert.equal(await savedActive(), 'stock-alerts');
  // 用鍵盤換頁也算使用者自己選的（第 1 輪審查 S5）
  await deskTab('五檔').click();
  await pickDesk(INDEX);
  await deskTab('五檔').waitFor({ state: 'hidden' });
  await deskTab('到價提醒').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('.dv-tab.dv-active-tab')].some((t) => t.textContent?.includes('到價提醒')));
  await pickDesk('SIM:A001');
  await deskTab('五檔').waitFor({ state: 'visible' });
  assert.ok(await activeTab('到價提醒'), '鍵盤選的到價提醒');
  await deskTab('五檔').click();
});

test('電腦：指數的量寫成交金額（億）：自選股的量欄、今日走勢的總額、K 線的資訊列；股票的量欄與 K 線照張（第 3 段）', async () => {
  const row = (id: string) => page.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"] .wl-c-vol`);
  await page.waitForFunction((id) => /億$/.test(document.querySelector(`[data-panel="watchlist"] tr[data-instrument="${id}"] .wl-c-vol`)?.textContent ?? ''), INDEX, { timeout: 30_000 });
  assert.match((await row('SIM:A001').textContent()) ?? '', /^[\d,]+$/, '股票照張');
  await pickDesk(INDEX);
  await page.waitForFunction(() => /^成交金額 [\d,.]+億$/.test(document.querySelector('.ic-total')?.textContent ?? ''), undefined, { timeout: 30_000 });
  await page.waitForFunction(() => {
    const t = document.querySelector('[data-panel="kline"][data-link="A"] .kl-ohlc')?.textContent ?? '';
    return t.includes('金額') && !t.includes('張');
  }, undefined, { timeout: 30_000 });
  await pickDesk('SIM:A001');
  // 換回股票：今日走勢藏在五檔後面不重畫，只看 K 線
  await page.waitForFunction(() => (document.querySelector('[data-panel="kline"][data-link="A"] .kl-ohlc')?.textContent ?? '').includes('張'), undefined, { timeout: 30_000 });
});

test('電腦：停在指數重新整理，五檔、分價照樣藏；存的還是五檔，換回股票回到五檔', async () => {
  await pickDesk(INDEX);
  await page.reload();
  await page.waitForFunction((x) => document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('data-instrument') === x, INDEX, { timeout: 30_000 });
  for (const t of ['五檔', '分價']) await deskTab(t).waitFor({ state: 'hidden', timeout: 15_000 });
  await page.waitForTimeout(300);
  assert.equal(await savedActive(), 'book');
  await pickDesk('SIM:A002');
  await deskTab('五檔').waitFor({ state: 'visible' });
  assert.ok(await activeTab('五檔'));
  await deskTab('今日走勢').click();
});

test('電腦：1440 寬預設的欄不左右捲；頂端那一格的焦點框往內畫（整圈看得到）', async () => {
  const over = await page.locator('[data-panel="watchlist"] .wl-scroll').evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(over <= 0, `自選股沒有左右捲（多 ${over} px）`);
  // 用鍵盤走過去（:focus-visible 只在鍵盤移動時算）：從 iStock 的連結按 Tab，最多 5 下走到頂端的加權
  await page.bringToFront();
  // 上一個測試重新整理過：頂端的加權收到第一筆才出現，出現前按 Tab 會跳過它
  await top().waitFor({ state: 'visible', timeout: 15_000 });
  await page.locator('.desk-top .brand').focus();
  for (let i = 0; i < 5 && !(await top().evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
  assert.equal(await top().evaluate((el) => el === document.activeElement && el.matches(':focus-visible')), true, `焦點在頂端的加權（現在在 ${await page.evaluate(() => document.activeElement?.className ?? '')}）`);
  const offset = await top().evaluate((el) => getComputedStyle(el).outlineOffset);
  assert.equal(offset, '-2px');
});

test('電腦：窄視窗時頂端的加權不蓋到搜尋框，先拿掉小走勢', async () => {
  await setting('top-search', true);
  for (const width of [1024, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(300);
    const slot = (await page.locator('.dt-index').boundingBox())!;
    const search = (await page.locator('.search-open').boundingBox())!;
    assert.ok(slot.x + slot.width <= search.x + 0.5, `${width}：頂端那一格在搜尋框左邊`);
    assert.equal(await page.locator('.mi-spark').isVisible(), false, `${width}：小走勢拿掉了`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.deepEqual(errors, []);
});

test('手機：頂端不放加權；自選股列的股名下方寫漲跌點數（股票寫代號）；指數的個股頁沒有五檔、分價；選著指數時關掉逐筆、換回股票再打開，「逐筆」出現', async () => {
  const phone = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block', colorScheme: 'dark' });
  const p = phone.page;
  try {
    const tab = (label: string) => p.locator(`.phone-stock .pp-tab[data-tab="${label}"]`);
    const open = async (id: string) => {
      if (await p.locator('section.phone-list').isHidden()) await p.locator('.tabbar [data-tab="list"]').tap();
      await p.locator(`.phone-list tr[data-instrument="${id}"] .wl-c-name`).tap();
      await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
    };
    const settingP = async (on: boolean) => {
      await p.goto('/#/settings');
      await p.getByTestId('show-trades').setChecked(on);
      await p.goto('/#/');
    };
    await p.waitForSelector(`.phone-list tr[data-instrument="${INDEX}"]`, { timeout: 30_000 });
    assert.equal(await p.locator('.mi-top').count(), 0, '手機頂端不放加權');
    // 股名下方：指數寫漲跌點數（▲▼ 加點數、照漲跌上色），不寫代號（使用者 2026-12-17）；股票照樣寫代號。
    // 代號那一格裡另有藏著的「試撮」小標籤：只讀第一段字。清單比自選股晚到時先寫 IX0001 再改（下一項）
    await p.waitForFunction((id) => {
      const box = document.querySelector(`.phone-list tr[data-instrument="${id}"] .wl-code`);
      const text = box?.firstChild?.textContent ?? '';
      return /^[▲▼]?[\d,]+\.\d{2}$/.test(text) && box!.classList.contains('wl-points')
        && box!.classList.contains('up') === text.startsWith('▲') && box!.classList.contains('down') === text.startsWith('▼');
    }, INDEX, { timeout: 15_000 });
    // 點數真的是紅／綠字，不是代號的灰字（.wl-code 的灰色曾蓋掉全域 .up/.down，使用者 2026-12-17 回報）
    const pointColor = await p.locator(`.phone-list tr[data-instrument="${INDEX}"] .wl-code`).evaluate((box) => {
      const dir = box.classList.contains('up') ? 'up' : box.classList.contains('down') ? 'down' : undefined;
      if (!dir) return undefined;
      const probe = document.createElement('span');
      probe.className = dir;
      document.body.append(probe);
      const want = getComputedStyle(probe).color;
      probe.remove();
      const muted = getComputedStyle(document.querySelector('.phone-list tr[data-instrument="SIM:A001"] .wl-code')!).color;
      return { got: getComputedStyle(box).color, want, muted };
    });
    if (pointColor) {
      assert.equal(pointColor.got, pointColor.want, '點數照漲跌上色');
      assert.notEqual(pointColor.got, pointColor.muted, '點數不是代號的灰字');
    }
    const stockCode = await p.locator('.phone-list tr[data-instrument="SIM:A001"] .wl-code').evaluate((el) => [el.firstChild?.textContent, el.classList.contains('wl-points')]);
    assert.deepEqual(stockCode, ['A001', false], '股票照樣寫代號');
    await settingP(true);
    await open(INDEX);
    for (const t of ['五檔', '分價', '逐筆']) await tab(t).waitFor({ state: 'hidden' });
    assert.ok(await tab('提醒').isVisible());
    // 選著指數時關掉逐筆（獨立查核 S3）
    await settingP(false);
    await open('SIM:A001');
    for (const t of ['五檔', '分價']) await tab(t).waitFor({ state: 'visible' });
    await settingP(true);
    await open('SIM:A001');
    await tab('逐筆').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await p.locator('.mi-top').count(), 0, '最後也沒有掛上頂端的加權');
    assert.deepEqual(phone.errors, []);
  } finally {
    await phone.context.close();
  }
});

test('手機：商品清單比自選股晚到（剛配對）：先寫 IX0001、五檔分價還在，清單到了股名下方改寫漲跌點數、五檔分價藏起來、K 線的成交量那一格改畫成交金額（獨立查核 S2、第 3 輪 M1、第 3 段審查 S1）', async () => {
  const ctx = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block', colorScheme: 'dark', baseURL: server.origin });
  try {
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    await ctx.route('**/api/instruments', async (route) => { await held; await route.continue(); });
    const p = await ctx.newPage();
    const errs: string[] = [];
    p.on('pageerror', (e) => errs.push(e.message));
    await p.goto('/');
    await p.waitForSelector('#pair-code');
    const { code } = (await server.admin('pair')) as { code: string };
    await p.fill('#pair-code', code);
    await p.click('button[type=submit]');
    const row = p.locator(`.phone-list tr[data-instrument="${INDEX}"]`);
    await row.waitFor({ timeout: 30_000 });
    const codeText = () => row.locator('.wl-code').evaluate((el) => el.firstChild?.textContent);
    assert.equal(await codeText(), 'IX0001', '清單還沒到：先寫代碼');
    await row.locator('.wl-c-name').tap();
    await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
    const tab = (label: string) => p.locator(`.phone-stock .pp-tab[data-tab="${label}"]`);
    for (const t of ['五檔', '分價']) await tab(t).waitFor({ state: 'visible' });
    const klineVolume = () => p.locator('.phone-stock .kl-chart').getAttribute('data-volume');
    await p.waitForFunction(() => document.querySelector('.phone-stock .kl-chart')?.getAttribute('data-volume') === 'volume', undefined, { timeout: 30_000 });
    release();
    for (const t of ['五檔', '分價']) await tab(t).waitFor({ state: 'hidden', timeout: 15_000 });
    // K 線的成交量那一格：清單到了改畫成交金額（第 3 段審查 S1）
    await p.waitForFunction(() => document.querySelector('.phone-stock .kl-chart')?.getAttribute('data-volume') === 'amount', undefined, { timeout: 15_000 });
    assert.equal(await klineVolume(), 'amount');
    await p.locator('.tabbar [data-tab="list"]').tap();
    // 清單到了：股名下方改寫漲跌點數（指數不寫代號，使用者 2026-12-17）
    await p.waitForFunction((id) => /^[▲▼]?[\d,]+\.\d{2}$/.test(document.querySelector(`.phone-list tr[data-instrument="${id}"] .wl-code`)?.firstChild?.textContent ?? ''), INDEX, { timeout: 15_000 });
    assert.deepEqual(errs, []);
  } finally {
    await ctx.close();
  }
});
