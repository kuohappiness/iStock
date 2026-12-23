// 網頁 App 的端對端測試（docs/tasks/skeleton.md 第 5 段的必過）：伺服器重開、關掉、撤銷配對、快取期限與手機的版面。
// 測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addDesktopPanel, addToWatchlist, DESKTOP, launchBrowser, pairedPage, showTab, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({
    instruments: 20, startAt: '10:00',
    history: { ids: ['SIM:A001', 'SIM:A002'], from: '2026-06-01', to: '2026-11-30', minuteDays: 5 },
  });
  browser = await launchBrowser();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const panel = (p: Page, type: string, link = 'A') => p.locator(`[data-panel="${type}"][data-link="${link}"]`);

/** 這台裝置的 IndexedDB：每個資料庫的名稱與日 K 存了幾檔。 */
const idbState = (p: Page) => p.evaluate(async () => {
  const out: { name: string; daily: number }[] = [];
  for (const info of await indexedDB.databases()) {
    if (!info.name?.startsWith('istock-cache-')) continue;
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open(info.name!); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const count = db.objectStoreNames.contains('daily')
      ? await new Promise<number>((resolve) => { const r = db.transaction('daily').objectStore('daily').count(); r.onsuccess = () => resolve(r.result); })
      : 0;
    db.close();
    out.push({ name: info.name, daily: count });
  }
  return out;
});

test('準備：配對、加自選股、看過 A001 與 A002 的日 K（存進 IndexedDB）', async () => {
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  await addToWatchlist(page, symbols(5));
  await page.waitForFunction(() => /SIM:A001 .*，\d+ 根$/.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
  await panel(page, 'watchlist').locator('[data-keys]').focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => /SIM:A002 .*，\d+ 根$/.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(async () => {
    for (const info of await indexedDB.databases()) if (info.name?.startsWith('istock-cache-')) return true;
    return false;
  });
  await page.waitForTimeout(500);
  // 畫線的資料庫（istock-cache-drawings-…）另外算：K 線圖一開就有，撤銷配對時一起清
  const state = (await idbState(page)).filter((s) => !s.name.startsWith('istock-cache-drawings-'));
  assert.equal(state.length, 1);
  assert.ok(state[0]!.daily >= 2, `日 K 存了 ${state[0]!.daily} 檔`);
});

test('5-7 伺服器重開（換世代）：逐筆面板標出缺口', async () => {
  // 逐筆預設不顯示（草稿 P10）：設定頁打勾，疊進左下那組分頁；點標籤才看得到
  await page.goto('/#/settings');
  await page.locator('[data-testid="show-trades"]').setChecked(true);
  await page.goto('/#/');
  await showTab(page, '逐筆');
  await panel(page, 'trades').locator('tbody tr[data-ts]').first().waitFor({ timeout: 15_000 });
  await server.stop();
  await page.waitForSelector('.status[data-device="closed"], .status[data-device="connecting"]', { timeout: 15_000 });
  await server.restart('10:05');
  await page.waitForSelector('.status[data-device="open"]', { timeout: 40_000 });
  await panel(page, 'trades').locator('tr[data-gap]').first().waitFor({ timeout: 15_000 });
});

test('商品清單比畫面晚到、小數位數和量的單位和預設的不一樣（台指期沒有小數、量是口）：各面板與提醒改用清單寫的重畫', async () => {
  // 報價與全部提醒的面板不在預設版面
  await addDesktopPanel(page, 'quote', 'A');
  await addDesktopPanel(page, 'alerts', 'A');
  // 模擬行情都是 2 位小數的股票：把清單的回應扣住，放行時改成 0 位的期貨，再多一檔伺服器沒有報價的
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/api/instruments', async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { instruments: { instrument: string; symbol: string; name: string; kind: string; priceDecimals: number }[] };
    for (const i of body.instruments) Object.assign(i, { priceDecimals: 0, kind: 'future' });
    body.instruments.push({ ...body.instruments[0]!, instrument: 'SIM:Z0001', symbol: 'Z0001', name: '沒有報價的' });
    await held;
    // 放行之後就收掉攔截：還在路上的那一個可能已經被放掉了
    await route.fulfill({ response, json: body }).catch(() => undefined);
  });
  const price = panel(page, 'trades').locator('tbody tr[data-ts]').first().locator('td').nth(1);
  const tag = panel(page, 'kline').locator('.kl-tag-last');
  // 圖上這一檔有一條等待中的提醒，價位在現價附近
  const instrument = /SIM:A\d+/.exec(await panel(page, 'kline').locator('.kl-chart').getAttribute('aria-label') ?? '')![0];
  await tag.waitFor({ state: 'visible', timeout: 15_000 });
  const level = Number((await tag.textContent())!.replace('.', ''));
  await page.route('**/api/alerts', async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { alerts: unknown[] };
    const one = { condition: 'price.gte', enabled: true, daily: false, side: 'pending', revision: 1, createdAt: 0, updatedAt: 0 };
    body.alerts.push({ ...one, id: 'e2e-late', instrument, value: level, level }, { ...one, id: 'e2e-no-quote', instrument: 'SIM:Z0001', value: 23_100, level: 23_100 });
    await route.fulfill({ response, json: body }).catch(() => undefined);
  });
  const alertTag = panel(page, 'kline').locator('.kl-tag-alert');
  try {
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 40_000 });
    await showTab(page, '逐筆');
    await price.waitFor({ timeout: 15_000 });
    await tag.waitFor({ state: 'visible', timeout: 15_000 });
    assert.match(await price.textContent() ?? '', /\.\d{2}$/, '清單還沒到：先照 2 位寫');
    assert.match(await tag.textContent() ?? '', /\.\d{2}$/);
    await alertTag.waitFor({ state: 'visible', timeout: 15_000 });
    assert.match(await alertTag.textContent() ?? '', /\.\d{2}$/);
    // 行情停住：之後沒有新成交、沒有新的 K 棒，畫面變了就是清單到了的關係
    await server.pause();
    await page.waitForTimeout(1500);
    // 價格在程式裡是整數：小數位數從 2 變 0，畫面上就是少了小數點
    const readRows = () => page.evaluate((sel) => [...document.querySelectorAll<HTMLElement>(`${sel} tbody tr[data-ts]`)].map((tr) => [tr.dataset.ts!, ...[...tr.children].map((td) => td.textContent!)]), '[data-panel="trades"][data-link="A"]');
    const before = await readRows();
    assert.ok(before.length > 0, '放行之前就有資料');
    const texts = (sel: string) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.textContent!), sel);
    /** 逐筆開著的時候讀（沒開著的分頁不在畫面上）。 */
    const units = async () => ({
      quote: (await texts('[data-panel="quote"][data-link="A"] dl')).join(' '),
      trades: (await texts('[data-panel="trades"][data-link="A"] th')).at(-1), kline: (await texts('[data-panel="kline"][data-link="A"] .kl-info-label')).at(-1),
    });
    const lots = await units();
    assert.match(lots.quote, /量（張）/);
    assert.deepEqual([lots.trades, lots.kline], ['單量（股）', '張']);
    const waiting = () => texts('[data-panel="alerts"] li').then((all) => all.find((x) => x.includes('Z0001')) ?? '');
    assert.match(await waiting(), /231\.00/);
    /** 換到五檔讀每一檔的量，讀完換回逐筆。 */
    const book = async () => {
      await showTab(page, '五檔');
      await page.waitForFunction(() => document.querySelector('[data-panel="book"] .bk-bsize')?.textContent, undefined, { timeout: 10_000 });
      const sizes = await texts('[data-panel="book"][data-link="A"] :is(.bk-bsize, .bk-asize)');
      await showTab(page, '逐筆');
      return sizes;
    };
    const bookLots = await book();
    release();
    await page.waitForFunction((sel) => [...document.querySelectorAll(`${sel} tbody tr[data-ts]`)].every((tr) => !tr.children[1]!.textContent!.includes('.')), '[data-panel="trades"][data-link="A"]', { timeout: 10_000 });
    assert.deepEqual(await readRows(), before.map((r) => r.map((text, i) => (i === 2 ? String(Number(text.replace('.', ''))) : text))), '重畫之後一筆都沒少，每一列的時間、量、價格都對');
    await page.waitForFunction(() => { const t = document.querySelector<HTMLElement>('[data-panel="kline"][data-link="A"] .kl-tag-last'); return !!t && !t.textContent!.includes('.'); }, undefined, { timeout: 10_000 });
    // 現價框照 K 棒的座標放：K 棒沒有跟著換成 0 位的話，價位差 100 倍，會在圖的外面（藏起來）
    await tag.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await alertTag.textContent(), String(level), '提醒的價位框也照新的位數');
    await alertTag.waitFor({ state: 'visible', timeout: 5_000 });
    const values = await panel(page, 'kline').locator('.kl-info-value').allTextContents();
    assert.ok(values.length >= 4 && values.slice(0, 4).every((v) => !v.includes('.')), `開高低收沒有小數：${values.join(' ')}`);
    const contracts = await units();
    assert.match(contracts.quote, /量（口）/);
    assert.deepEqual([contracts.trades, contracts.kline], ['單量（口）', '口']);
    // 五檔的行情停著：同一份換了單位，除以 1,000 就是原本寫的張
    const sizes = (await book()).map((x) => Number(x.replaceAll(',', '')));
    assert.ok(sizes.some((x) => x >= 1000), sizes.join(' '));
    assert.deepEqual(sizes.map((x) => Math.floor(x / 1000).toLocaleString('en-US')), bookLots);
    await showTab(page, '分價');
    await page.waitForFunction(() => document.querySelector('.pvp-h-vol')?.textContent === '口數', undefined, { timeout: 10_000 });
    await showTab(page, '今日走勢');
    await page.waitForFunction(() => /總量 [\d,]{5,} 口/.test(document.querySelector('[data-panel="intraday"]')?.textContent ?? ''), undefined, { timeout: 10_000 });
    // 還沒有報價的那一檔：提醒的名稱與價位也照清單
    assert.match(await waiting(), /沒有報價的.*23100/);
  } finally {
    release();
    await page.unroute('**/api/instruments');
    await page.unroute('**/api/alerts');
    await server.resume();
  }
  await page.reload();
  await page.waitForSelector('.status[data-device="open"]', { timeout: 40_000 });
  await showTab(page, '逐筆');
});

test('5-11 伺服器關掉後重開 App：外殼照常出來、顯示連不上；Cache Storage 只有外殼與用過的模組', async () => {
  await server.stop();
  await page.reload();
  await page.waitForSelector('.topbar .status', { timeout: 10_000 });
  await page.waitForFunction(() => document.querySelector('.status')?.getAttribute('data-device') !== 'open');
  assert.match(await page.locator('.status').textContent() ?? '', /連不上|斷線|連線中/);
  const cached = await page.evaluate(async () => {
    const out: Record<string, string[]> = {};
    for (const name of await caches.keys()) out[name] = (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname);
    return out;
  });
  const names = Object.keys(cached).sort();
  assert.equal(names.length, 2, names.join(','));
  assert.match(names[0]!, /^modules$/);
  assert.match(names[1]!, /^shell-/);
  const all = Object.values(cached).flat();
  assert.ok(all.includes('/'));
  for (const path of all) assert.match(path, /^\/$|^\/manifest\.webmanifest$|^\/icons\/|^\/assets\//, `不該快取：${path}`);
  assert.ok(cached.modules!.some((p) => /mod-kline-chart/.test(p)), '用過的模組在快取裡');
  // 連上之後商品清單的回應晚 2.5 秒才給：自選股與快照先到、列先建好，名稱之後才有（第四輪審查 R4-S3：CPU 不忙時清單常常先到，測不到這個順序）
  await page.route('**/api/instruments', async (route) => {
    const response = await route.fetch();
    await new Promise((r) => setTimeout(r, 2500));
    // 等的時候測試已經收掉攔截的，那一個由瀏覽器自己送出去了
    await route.fulfill({ response }).catch(() => undefined);
  });
  try {
    await server.restart('10:10');
    await page.waitForSelector('.status[data-device="open"]', { timeout: 40_000 });
    // 開 App 時連不上、之後才連上：商品清單補拿（第三輪審查 R3-M1：名稱不是代碼、用代號加得進去）
    await page.waitForFunction(() => /模擬一號/.test(document.querySelector('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]')?.textContent ?? ''), null, { timeout: 15_000 });
  } finally {
    await page.unroute('**/api/instruments');
  }
  await addToWatchlist(page, ['A006']);
});

test('5-10 14 天沒有通過伺服器的驗證：伺服器連不上時開 App（時鐘往後撥 15 天），快取被清掉', async () => {
  assert.ok((await idbState(page)).some((s) => s.daily > 0), '開始前有快取');
  await server.stop();
  try {
    const later = await context.newPage();
    // 只撥裝置的時鐘（Date.now 與 new Date()），計時器照真的時間走
    await later.addInitScript((offset) => {
      const RealDate = Date;
      const realNow = RealDate.now;
      class Shifted extends RealDate {
        constructor(...args: unknown[]) { if (args.length) super(...(args as [number])); else super(realNow() + offset); }
        static override now() { return realNow() + offset; }
      }
      globalThis.Date = Shifted as DateConstructor;
    }, 15 * 24 * 3600_000);
    await later.goto('/');
    await later.waitForSelector('.topbar .status', { timeout: 10_000 });
    await later.waitForTimeout(1000);
    const state = await idbState(later);
    assert.ok(state.every((s) => s.daily === 0), JSON.stringify(state));
    await later.close();
  } finally {
    await server.restart('10:15');
  }
  await page.reload();
  await page.waitForSelector('.status[data-device="open"]', { timeout: 40_000 });
});

test('5-10 撤銷配對：回到配對頁，IndexedDB 與裝置上存的東西清空', async () => {
  // 重新看一次 A001，讓 IndexedDB 有東西
  await page.waitForFunction(() => /，\d+ 根$/.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
  const deviceId = await page.evaluate(() => localStorage.getItem('istock.device'));
  assert.ok(deviceId);
  await server.admin('revoke', { id: deviceId });
  await page.waitForSelector('#pair-code', { timeout: 40_000 });
  const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('istock.')));
  assert.deepEqual(keys, []);
  assert.deepEqual(await idbState(page), []);
  assert.equal(await page.locator('.kl-chart').count(), 0);
});

test('5-15 手機的畫面大小：一次一頁，點自選股的一列換到個股頁、左上的「‹」回來', async () => {
  const phone = await pairedPage(browser, server, { ...devices['iPhone 13'] });
  try {
    const p = phone.page;
    assert.equal(await p.locator('.board.phone').count(), 1);
    assert.equal(await p.locator('.dv-dockview, .dockview-theme-dark').count(), 0, '手機沒有多面板');
    await addToWatchlist(p, ['A001', 'A002', 'A003']);
    const stock = p.locator('section.phone-stock');
    assert.equal(await stock.isHidden(), true, '一開始在自選股頁');
    await p.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A003"]').tap();
    await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden, null, { timeout: 5000 });
    assert.equal(await p.locator('section.phone-list').isHidden(), true, '一次只顯示一頁');
    await p.waitForFunction(() => document.querySelector('.phone-quote .qt-symbol')?.textContent === 'A003');
    await p.waitForFunction(() => /SIM:A003 .*，\d+ 根$/.test(document.querySelector('.phone-kline .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
    await p.locator('.phone-stock .phone-back').tap();
    await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-list')!.hidden, null, { timeout: 5000 });
    assert.equal(await stock.isHidden(), true);
    // 頂端：連上、行情正常時什麼都不顯示、不佔一行、不寫時間（使用者 2026-12-14）；上方沒有導覽列與搜尋鈕
    await p.waitForFunction(() => document.querySelector('.pt-status')?.getAttribute('data-tone') === 'ok', null, { timeout: 15_000 });
    assert.equal(await p.locator('.pt-status').isVisible(), false, '正常連線不顯示');
    assert.equal(await p.locator('.pt-clock').count(), 0, '手機不寫時間');
    assert.ok((await p.locator('.topbar.phone-top').boundingBox())!.height <= 16, '頂端只留讓出狀態列的高度');
    assert.equal(await p.locator('.topbar .nav, .topbar .search-open').count(), 0);
    // 底部快捷列：四格一樣寬、一樣高（草稿 P09 拿掉搜尋／編輯）；「大盤」還沒做好，灰掉不能點；目前的頁面只換顏色
    const tabs = await p.locator('.tabbar .tab').evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { tab: (el as HTMLElement).dataset.tab, w: Math.round(r.width), h: Math.round(r.height), bg: getComputedStyle(el).backgroundColor } }));
    assert.deepEqual(tabs.map((t) => t.tab), ['list', 'market', 'alerts', 'settings']);
    assert.equal(new Set(tabs.map((t) => t.w)).size, 1, `四格一樣寬 ${JSON.stringify(tabs)}`);
    assert.ok(tabs.every((t) => t.h === 44), `高度只留手指點得到的 44 px ${JSON.stringify(tabs)}`);
    assert.ok(tabs.every((t) => t.bg === 'rgba(0, 0, 0, 0)'), '不加底色塊');
    assert.equal(await p.locator('.tabbar [data-tab="market"]').isDisabled(), true);
    assert.equal(await p.locator('.tabbar [data-tab="list"]').getAttribute('aria-current'), 'page');
    const accent = await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
    assert.equal(await p.locator('.tabbar [data-tab="list"]').evaluate((el) => getComputedStyle(el).color), rgb(accent), '目前的頁面用重點色');
    // 設定：效能紀錄、關於從設定頁的最下面進去，進去後快捷列照樣標在設定
    await p.locator('.tabbar [data-tab="settings"]').tap();
    await p.waitForFunction(() => location.hash === '#/settings');
    await p.locator('main.board').waitFor({ state: 'hidden' });
    await p.locator('.settings-more a', { hasText: '關於' }).tap();
    await p.waitForFunction(() => location.hash === '#/about');
    assert.equal(await p.locator('.tabbar [data-tab="settings"]').getAttribute('aria-current'), 'page');
    // 回自選股
    await p.locator('.tabbar [data-tab="list"]').tap();
    await p.waitForFunction(() => location.hash === '#/' && !document.querySelector<HTMLElement>('section.phone-list')!.hidden);
    assert.deepEqual(phone.errors, []);
  } finally {
    await phone.context.close();
  }
});

test('執行時沒有錯誤', () => {
  assert.deepEqual(errors, []);
});
