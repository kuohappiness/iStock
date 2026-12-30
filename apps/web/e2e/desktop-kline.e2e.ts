// 網頁 App 的端對端測試：電腦版第 4 段「K 線電腦版」（docs/tasks/desktop-layout.md 的 DL-4-1～DL-4-4，與左下那組分頁的「⋯」）。
// 1536×864（草稿 P07 的大小）、固定種子的模擬行情、有幾個月日 K 的歷史。測試照順序跑，後面的用前面的狀態。
// 跑法：pnpm build:web && node --test apps/web/e2e/desktop-kline.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { addDesktopPanel, addToWatchlist, deskPref, launchBrowser, openAlertAboveLast, pairedPage, showTab, startServer, symbols, tabLocator, toggleLines } from './harness.ts';
import type { E2EServer } from './harness.ts';

const VIEW = { viewport: { width: 1536, height: 864 }, colorScheme: 'dark' as const, serviceWorkers: 'block' as const };
const FIVE = ['2m', '5m', '1d+adj', '1w+adj', '1mo+adj'];
const DEVICE_STORE = 'istock.kline'; // leak-ok: K 線設定的儲存名稱，不是金鑰

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({ instruments: 20, startAt: '10:30', history: { ids: symbols(3).map((s) => `SIM:${s}`), from: '2026-07-01', to: '2026-11-30', minuteDays: 3 } });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, VIEW));
  await addToWatchlist(page, symbols(3));
  await pick(page, 'A002');
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const kline = (p: Page = page) => p.locator('[data-panel="kline"][data-link="A"]').first();
const shownModes = (k: Locator) => k.locator('.kl-bar > button[data-mode]').evaluateAll((bs) => bs.map((b) => b.getAttribute('data-mode')));
async function pick(p: Page, symbol: string): Promise<void> {
  await p.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${symbol}"]`).click();
  await p.waitForFunction((s) => {
    const c = document.querySelector('[data-panel="kline"] .kl-chart');
    return c?.getAttribute('data-instrument') === s && Number(c.getAttribute('data-bars')) > 50;
  }, `SIM:${symbol}`, { timeout: 30_000 });
}

test('DL-4-1 標題列：☆（自選股的小元件）在股名左邊、代號、成交價、三角形漲跌與幅度，同一種字型與大小、不寫昨收；右邊五個週期、更多、⋯；下面一行備註', async () => {
  const k = kline();
  const head = k.locator('.kl-head');
  assert.equal(await head.locator('.kl-code').textContent(), 'A002');
  assert.ok((await head.locator('.kl-name').textContent())?.length, '有股名');
  // ☆ 是自選股模組放進來的（K 線模組只留位置），整個畫面只有這一顆
  assert.equal(await head.locator('.kl-actions [data-widget="istock.watchlist/star"] .wl-star').count(), 1);
  assert.equal(await page.locator('.wl-star').count(), 1, '報價面板拿掉了，☆ 只在 K 線標題列');
  assert.match(await head.locator('[data-testid="kline-last"]').textContent() ?? '', /^\d+\.\d\d$/);
  const dir = await head.locator('.kl-diff').getAttribute('data-dir');
  assert.ok(['up', 'down', 'flat'].includes(dir ?? ''));
  assert.doesNotMatch(await head.locator('.kl-diff').textContent() ?? '', /[+−-]/, '漲跌點數不寫正負號');
  assert.match(await head.locator('.kl-pct').textContent() ?? '', /^[+-]?\d+\.\d\d%$/);
  assert.equal(await head.locator('.kl-ref').count(), 0, '不寫昨收（草稿 P10）');
  const star = (await head.locator('.kl-actions').boundingBox())!;
  assert.ok(star.x < (await head.locator('.kl-name').boundingBox())!.x, '☆ 在股名左邊');
  const fonts = await head.locator('.kl-title > :is(.kl-name, .kl-code, .kl-last, .kl-diff, .kl-pct)').evaluateAll((es) => es.map((e) => { const c = getComputedStyle(e); return `${c.fontFamily}|${c.fontSize}`; }));
  assert.equal(new Set(fonts).size, 1, `整行同一種字型、同一個大小：${fonts.join('、')}`);
  // 週期列在標題列的同一行、右邊
  assert.deepEqual(await shownModes(k), FIVE);
  const title = (await head.locator('.kl-title').boundingBox())!;
  const bar = (await head.locator('.kl-bar').boundingBox())!;
  assert.ok(bar.x >= title.x + title.width - 1 && Math.abs(bar.y - title.y) < 30, '週期列在標題的右邊、同一行');
  assert.ok(await head.locator('.kl-dots').isVisible(), '右邊有「⋯」');
  // 備註：沒寫過時不佔一行，標題列有一顆灰色的按鈕
  assert.equal(await k.locator('.kl-note').isVisible(), false, '沒寫過：不佔位置');
  const memo = head.locator('.kl-pct + .kl-note-action .wl-nt'); // 緊跟在漲跌幅後面
  assert.deepEqual([await memo.isVisible(), await memo.getAttribute('aria-label'), await memo.getAttribute('class')], [true, '寫備註', 'wl-nt wl-nt-desk']);
  // 成交量在 K 線下面自己的一格，左上角寫「成交量」
  assert.match(await k.locator('.kl-vol-label').textContent() ?? '', /^成交量 [\d,]+$/);
  const chart = (await k.locator('.kl-chart').boundingBox())!;
  const vol = (await k.locator('.kl-vol-label').boundingBox())!;
  assert.ok(vol.y > chart.y + chart.height * 0.75 && vol.y < chart.y + chart.height * 0.84, `成交量那一格在下面、約 K 線的五分之一高（${vol.y}／${chart.y}+${chart.height}）`);
  // 右軸的現價標籤（和手機一樣，tags.ts）
  assert.ok(await k.locator('.kl-tag-last').isVisible(), '右軸有現價標籤');
  assert.deepEqual(errors, []);
});

test('標題列換股：☆ 跟著那一檔（不在自選股的空心、在的實心）；價格延遲由標題列回報（報價面板不在預設版面）', async () => {
  const star = kline().locator('.kl-actions .wl-star');
  assert.equal(await star.getAttribute('aria-pressed'), 'true', 'A002 在自選股');
  const perfCount = () => page.evaluate(() => (JSON.parse(localStorage.getItem('istock.perf') ?? 'null') as { switches?: unknown[] } | null)?.switches?.length ?? 0);
  const before = await perfCount();
  await page.keyboard.press('Control+k');
  await page.keyboard.type('a010');
  await page.waitForFunction(() => document.querySelector('dialog.palette [role=option]')?.getAttribute('data-instrument') === 'SIM:A010');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-panel="kline"] .kl-code')?.textContent === 'A010');
  await page.waitForFunction(() => document.querySelector('[data-panel="kline"] .kl-actions .wl-star')?.getAttribute('aria-pressed') === 'false');
  // 效能紀錄（每隔一陣子才存進裝置）：這次換股有價格延遲
  await page.waitForFunction((n) => {
    const r = JSON.parse(localStorage.getItem('istock.perf') ?? 'null') as { switches?: { priceMs: number | null }[] } | null;
    const list = r?.switches ?? [];
    return list.length > n && typeof list.at(-1)?.priceMs === 'number';
  }, before, { timeout: 20_000 });
  await pick(page, 'A002');
  assert.equal(await star.getAttribute('aria-pressed'), 'true');
});

test('DL-4-1 第 7 點：按標題列的備註按鈕寫備註，標題下面才多一行全文、不加底色；自選股清單股名旁出現小記號', async () => {
  const k = kline();
  const memo = k.locator('.kl-note-action .wl-nt');
  await memo.click();
  assert.match((await page.locator('dialog.wl-note-editor[open] .wl-picker-title').textContent())!, /A002 的備註$/);
  await page.locator('.wl-note-input:visible').fill('回到月線再看');
  await page.locator('.wl-note-save:visible').click();
  await page.waitForFunction(() => document.querySelector('[data-panel="kline"] .kl-note .wl-note-line')?.textContent === '回到月線再看');
  assert.equal(await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A002"] .wl-note-mark:not([hidden])').count(), 1, '清單上的小記號');
  const line = k.locator('.kl-note .wl-note-line');
  assert.equal(await k.locator('.kl-title > .kl-pct + .kl-note-action .wl-nt').count(), 1, '有沒有備註，按鈕都在漲跌幅後面');
  assert.equal(await line.evaluate((e) => getComputedStyle(e).backgroundColor), 'rgba(0, 0, 0, 0)', '不加底色');
  assert.deepEqual([await memo.getAttribute('aria-label'), await memo.evaluate((e) => e.classList.contains('on'))], ['修改備註', true]);
  // 點那一句或按鈕都是修改
  for (const open of [line, memo]) {
    await open.click();
    assert.equal(await page.locator('.wl-note-input:visible').inputValue(), '回到月線再看');
    await page.keyboard.press('Escape');
    await page.locator('dialog.wl-note-editor[open]').waitFor({ state: 'detached' });
  }
  // 換一檔：那一檔沒寫過，那一行就不見
  await pick(page, 'A001');
  await k.locator('.kl-note').waitFor({ state: 'hidden' });
  await pick(page, 'A002');
  await line.waitFor();
  // 自選股「⋯」關掉「K 線上的備註」：整行不出現（每台裝置各記）；再打開回來
  const before = (await k.locator('.kl-chart').boundingBox())!;
  await deskPref(page, page.locator('[data-panel="watchlist"]'), { column: 'note' });
  await k.locator('.kl-note').waitFor({ state: 'hidden' });
  await page.waitForFunction((y) => (document.querySelector('[data-panel="kline"] .kl-chart')?.getBoundingClientRect().y ?? y) < y, before.y);
  assert.equal(await memo.locator('.wl-nt-dot').isVisible(), true, '收起來了：按鈕上有小圓點');
  await deskPref(page, page.locator('[data-panel="watchlist"]'), { column: 'note' });
  await k.locator('.kl-note .wl-note-line').waitFor();
});

test('DL-4-3 游標移到某一根，左上角寫那一根的日期、開高低收、漲跌、量；和報價面板的今天一樣、往左一根換成前一天', async () => {
  // 報價面板不在預設版面：加一個當作另一個來源（今天的開高低、量）
  await addDesktopPanel(page, 'quote');
  const k = kline();
  await server.pause();
  try {
    await page.waitForTimeout(500);
    const chart = (await k.locator('.kl-chart').boundingBox())!;
    // 最右邊一根（今天）：從右軸往左找到指到最後一根
    const bars = Number(await k.locator('.kl-chart').getAttribute('data-bars'));
    const lastStart = await k.locator('.kl-chart').getAttribute('data-last-start');
    // 從右軸往左移，找到十字線指到最後一根的位置（右軸上沒有指到任何一根）
    const infoBox = k.locator('[data-testid="kline-info"]');
    const pointedAt = async () => (await infoBox.getAttribute('data-pointed')) === 'true' ? await infoBox.getAttribute('data-start') : null;
    let x = chart.x + chart.width - 30;
    for (; x > chart.x + chart.width - 300; x -= 2) {
      await page.mouse.move(x, chart.y + chart.height * 0.4);
      await page.waitForTimeout(30); // 十字線在下一個畫面才換
      if (await pointedAt() === lastStart) break;
    }
    assert.equal(await pointedAt(), lastStart, `十字線指到最後一根（共 ${bars} 根）`);
    const info = async () => k.locator('[data-testid="kline-info"]').evaluate((e) => {
      const parts = [...e.children].map((c) => c.textContent ?? '');
      const value = (label: string) => parts[parts.indexOf(label) + 1];
      return { date: e.getAttribute('data-date') ?? '', shown: getComputedStyle(e).display !== 'none', dateShown: parts.some((p) => /\d+\/\d+/.test(p)), open: value('開'), high: value('高'), low: value('低'), close: value('收'), volume: value('量') };
    });
    const now = await info();
    const q = page.locator('[data-panel="quote"]');
    const grid = await q.locator('.qt-grid').evaluate((dl) => {
      const out: Record<string, string> = {};
      const dts = [...dl.querySelectorAll('dt')];
      for (const dt of dts) out[dt.textContent ?? ''] = (dt.nextElementSibling?.textContent ?? '');
      return out;
    });
    assert.equal(now.open, grid['開']);
    assert.equal(now.high, grid['高']);
    assert.equal(now.low, grid['低']);
    assert.equal(now.close, await q.locator('[data-testid="quote-last"]').textContent());
    assert.equal(now.volume, grid['量（張）']);
    assert.match(now.date ?? '', /^2026\/12\/01 二$/, '今天（模擬行情的日子）');
    assert.ok(now.shown, '游標停在 K 線上時出現開高低收那一行');
    assert.ok(!now.dateShown, '那一行不寫日期（草稿 P10）');
    // 標題列的漲跌和報價面板（參考價）一樣：點數不帶正負號、方向由三角形
    const quoteDiff = (await q.locator('.qt-diff').textContent() ?? '').trim();
    const head = k.locator('.kl-head');
    assert.equal(await head.locator('.kl-diff').textContent(), quoteDiff.replace(/^[+-]/, ''));
    assert.equal(await head.locator('.kl-diff').getAttribute('data-dir'), quoteDiff.startsWith('+') ? 'up' : quoteDiff.startsWith('-') ? 'down' : 'flat');
    const change = await k.locator('[data-testid="kline-info"] .kl-info-change').evaluate((e) => ({ text: e.textContent, dir: e.getAttribute('data-dir') }));
    // 往左移到前一根：日期與值都換
    for (let left = x - 2; left > x - 40; left -= 2) {
      await page.mouse.move(left, chart.y + chart.height * 0.4);
      await page.waitForTimeout(50);
      const at = await pointedAt();
      if (at && at !== lastStart) break;
    }
    const before = await info();
    assert.match(before.date ?? '', /^2026\/11\/30 一$/, '前一天');
    // 今天那一根的漲跌是和前一根的收盤比
    const diff = Number(now.close) - Number(before.close);
    assert.equal(change.text, Math.abs(diff).toFixed(2), `今天 ${now.close}、前一天 ${before.close}`);
    assert.equal(change.dir, diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat');
    // 還原日：除權息以前的 K 棒乘上因子是小數，資訊列照樣寫兩位小數（第二輪查核 N1）
    for (let f = 0.05; f < 0.9; f += 0.1) {
      await page.mouse.move(chart.x + chart.width * f, chart.y + chart.height * 0.4);
      await page.waitForTimeout(50);
      const v = await info();
      const changeText = await k.locator('[data-testid="kline-info"] .kl-info-change').textContent();
      for (const s of [v.open, v.high, v.low, v.close, changeText]) assert.match(s ?? '', /^\d+\.\d\d$/, `${v.date} 的資訊列：${JSON.stringify(v)} ${changeText}`);
    }
    // 移開圖：回到最後一根
    await page.mouse.move(0, 0);
    await page.waitForFunction((s) => {
      const e = document.querySelector('[data-panel="kline"] [data-testid="kline-info"]');
      return e?.getAttribute('data-start') === s && e.getAttribute('data-pointed') === 'false';
    }, lastStart);
    assert.ok(!(await infoBox.isVisible()), '游標離開 K 線：開高低收那一行收起來（只剩均線那一行）');
  } finally {
    await server.resume();
  }
  // 報價面板拿掉，回到預設
  await page.locator('.layout-lock').click();
  await page.click('.add-panel button:has-text("預設版面")');
  await page.locator('.layout-lock').click();
  await kline().locator('.kl-chart').waitFor();
});

test('滾輪縮放（草稿 P10）：看得到最新那一根時游標在哪都貼住右邊；拖去看歷史時照游標縮放', async () => {
  const k = kline();
  const holder = k.locator('.kl-chart');
  const edge = async (n: string) => Number(await holder.getAttribute(n));
  await page.waitForFunction(() => { const c = document.querySelector('[data-panel="kline"] .kl-chart'); return Number(c?.getAttribute('data-right-edge')) >= Number(c?.getAttribute('data-slots')) - 1.5; });
  const box = (await holder.boundingBox())!;
  const right = await edge('data-right-edge');
  const span = right - await edge('data-left-edge');
  // 游標在左邊五分之一放大、縮小：最新那一根一直在右邊
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.4);
  for (const dy of [-300, -300, 300]) {
    await page.mouse.wheel(0, dy);
    await page.waitForTimeout(150);
    assert.ok(Math.abs(await edge('data-right-edge') - right) < 0.6, `右邊界不動（${await edge('data-right-edge')}／原本 ${right}）`);
  }
  assert.ok(await edge('data-right-edge') - await edge('data-left-edge') < span - 1, '真的放大了');
  // 拖去看歷史：照游標縮放，右邊界跟著變
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + box.width * 0.4, box.y + box.height * 0.4, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const back = await edge('data-right-edge');
  assert.ok(back < await edge('data-slots') - 3, `先拉回去看（右邊界 ${back}）`);
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.4);
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(150);
  assert.ok(Math.abs(await edge('data-right-edge') - back) > 0.6, `看歷史時照游標縮放（${back} → ${await edge('data-right-edge')}）`);
  // 回到最新（換股會捲到最新；之後的測試從最新開始）
  await pick(page, 'A001');
  await pick(page, 'A002');
});

test('DL-4-4 點右軸的價位設提醒：設提醒的視窗先填好那個價位；存了右軸出現那一條的標籤，點標籤打開那一條', async (t) => {
  await pick(page, 'A002');
  t.after(() => server.resume());
  await server.pause();
  const k = kline();
  const chart = (await k.locator('.kl-chart').boundingBox())!;
  const before = await k.locator('.kl-tag-alert').count();
  const dialog = page.locator('dialog.alert-editor');
  const value = await openAlertAboveLast(page, k);
  assert.match(await dialog.locator('.ae-title').textContent() ?? '', /A002/);
  assert.match(value, /^\d+\.\d\d$/, '價位先填好');
  assert.equal(await dialog.locator('.ae-delete').isVisible(), false, '新的一條');
  await dialog.locator('.ae-submit').click();
  // 還沒有裝置開通知時，存好後視窗留著說明，按鈕變「完成」（和到價提醒的測試一樣）
  const done = dialog.locator('.ae-submit', { hasText: '完成' });
  // 等不到「完成」時把視窗寫的話、按鈕、價位、連線與伺服器的紀錄印出來，才分得出是被拒絕、沒連上還是沒回應。
  // 等 12 秒：伺服器沒回應的那句話要 10 秒才出現（ALERT_REPLY_MS）
  await done.waitFor({ timeout: 12_000 }).catch(async (error: unknown) => {
    const text = (selector: string) => page.locator(selector).first().textContent({ timeout: 1000 }).catch(() => '（沒有）');
    throw new Error([
      `按下「設定」後沒有變成「完成」：按鈕「${await text('dialog.alert-editor .ae-submit')}」、提示「${await text('dialog.alert-editor .ae-message')}」`,
      `價位 ${value}、視窗的現價「${await text('dialog.alert-editor .ae-now')}」、右軸現價 ${await text('[data-panel="kline"] .kl-tag-last')}`,
      `頂端一行：${await text('.topbar')}`, `網頁的錯誤：${JSON.stringify(errors)}`, `伺服器最後的紀錄：\n${server.output().split('\n').slice(-30).join('\n')}`,
    ].join('\n'), { cause: error });
  });
  await done.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction((n) => document.querySelectorAll('[data-panel="kline"] .kl-tag-alert').length > n, before);
  const tag = k.locator('.kl-tag-alert').last();
  assert.equal(await tag.textContent(), value, '右軸標的是那個價位');
  await tag.click();
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await dialog.locator('.ae-value').inputValue(), value);
  assert.ok(await dialog.locator('.ae-delete').isVisible(), '打開的是那一條（可以刪）');
  await dialog.locator('button', { hasText: '取消' }).click();
  await dialog.waitFor({ state: 'hidden' });
  // 和手機一樣，右軸左邊有那一條的小鈴鐺：電腦版預設畫出來（實心），點了收起線與價位框、不打開設提醒；這台裝置記住，再點畫回來（✅ 使用者 2026-12-17）
  const bell = k.locator('.kl-alert-bell').last();
  assert.equal(await bell.getAttribute('aria-pressed'), 'true', '預設畫出來');
  await bell.click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="kline"] .kl-alert-bell')].at(-1)?.getAttribute('aria-pressed') === 'false');
  assert.equal(await k.locator('.kl-tag-alert').last().isVisible(), false, '收起來時價位框也收起來');
  assert.equal(await dialog.isVisible(), false, '點鈴鐺不打開設提醒');
  await page.reload();
  await k.locator('.kl-alert-bell').last().waitFor({ state: 'visible' });
  assert.equal(await k.locator('.kl-alert-bell').last().getAttribute('aria-pressed'), 'false', '重新整理後照記住的');
  await k.locator('.kl-alert-bell').last().click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="kline"] .kl-alert-bell')].at(-1)?.getAttribute('aria-pressed') === 'true');
  assert.equal(await k.locator('.kl-tag-alert').last().textContent(), value, '畫回來，價位框也回來');
  // 價格區間一直自動貼合（和手機一樣）：拖右軸、在圖上上下拖都不會改價格的比例，也不會打開設提醒；點成交量那一格的右軸也不開
  await server.pause();
  try {
    await page.waitForTimeout(400);
    const tagY = async () => (await k.locator('.kl-tag-last').boundingBox())!.y;
    const y0 = await tagY();
    await page.mouse.move(chart.x + chart.width - 15, chart.y + chart.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(chart.x + chart.width - 15, chart.y + chart.height * 0.5, { steps: 5 });
    await page.mouse.up();
    await page.mouse.move(chart.x + chart.width * 0.5, chart.y + chart.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(chart.x + chart.width * 0.5, chart.y + chart.height * 0.6, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    assert.equal(await dialog.isVisible(), false, '拖完沒有打開設提醒');
    assert.ok(Math.abs(await tagY() - y0) <= 1, '價格的比例沒變（現價標籤在同一個高度）');
    const vol = (await k.locator('.kl-vol-label').boundingBox())!;
    await page.mouse.click(chart.x + chart.width - 15, vol.y + 20);
    await page.waitForTimeout(300);
    assert.equal(await dialog.isVisible(), false, '成交量那一格的右軸不設提醒');
  } finally {
    await server.resume();
  }
  // 換到價位差很多的一檔：K 棒與現價標籤都在畫面裡
  await pick(page, 'A001');
  await page.waitForFunction(() => { const t = document.querySelector<HTMLElement>('[data-panel="kline"] .kl-tag-last'); return t && !t.hidden; });
  await pick(page, 'A002');
});

test('第 6 點：K 線的「⋯」打開設定清單，「均線設定」打開這個週期的均線；Esc 收起、焦點回到「⋯」', async () => {
  const k = kline();
  await toggleLines(k);
  assert.ok(await k.locator('.kl-lines').isVisible());
  assert.equal(await k.locator('.kl-dots-menu').isVisible(), false, '清單收起來');
  await page.keyboard.press('Escape');
  assert.equal(await k.locator('.kl-lines').isVisible(), false);
  assert.equal(await k.locator('.kl-dots').evaluate((b) => b === document.activeElement), true);
});

test('左下那組分頁的「⋯」：今日走勢那一頁有「均價線」可以勾掉，重新整理還在；換到沒有選項的那一頁「⋯」不見', async () => {
  await showTab(page, '今日走勢');
  const header = page.locator('.dv-groupview').filter({ has: tabLocator(page, '今日走勢') }).locator('.dock-menu-toggle');
  assert.ok(await header.isVisible(), '今日走勢那一頁有「⋯」');
  await header.click();
  const menu = page.locator('.dock-menu:not([hidden])');
  const avg = menu.locator('[data-item="avg"] input');
  assert.equal(await avg.isChecked(), true, '預設畫均價線');
  await avg.uncheck();
  await page.waitForFunction(() => document.querySelector('[data-panel="intraday"]')?.classList.contains('ic-no-avg'));
  await page.keyboard.press('Escape');
  assert.equal(await menu.count(), 0, 'Esc 收起');
  // 用鍵盤打開：焦點在第一個勾選框
  await header.focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.dock-menu-item')?.getAttribute('data-item')), 'avg');
  await page.keyboard.press('Escape');
  assert.equal(await header.evaluate((b) => b === document.activeElement), true, 'Esc 回到「⋯」');
  await showTab(page, '五檔');
  assert.equal(await header.isVisible(), false, '五檔沒有選項：「⋯」不見');
  await showTab(page, '今日走勢');
  await page.reload();
  await kline().locator('.kl-chart').waitFor();
  await page.waitForFunction(() => document.querySelector('[data-panel="intraday"]')?.classList.contains('ic-no-avg'));
  await page.locator('.dv-groupview').filter({ has: tabLocator(page, '今日走勢') }).locator('.dock-menu-toggle').click();
  await page.locator('.dock-menu:not([hidden]) [data-item="avg"] input').check();
  await page.waitForFunction(() => !document.querySelector('[data-panel="intraday"]')?.classList.contains('ic-no-avg'));
  await page.mouse.click(5, 5);
});

test('DL-4-2 沒釘過的看到五個週期、看的是還原日；自己釘過的照存的（電腦與手機都測）', async () => {
  for (const options of [VIEW, { ...devices['iPhone 13'], serviceWorkers: 'block' as const, colorScheme: 'dark' as const }]) {
    const phone = 'isMobile' in options;
    const fresh = await pairedPage(browser, server, options);
    try {
      const p = fresh.page;
      await addToWatchlist(p, ['A001']);
      const k = phone ? p.locator('.phone-stock [data-panel="kline"]') : kline(p);
      await k.locator('.kl-bar').waitFor({ state: 'attached' });
      assert.deepEqual(await shownModes(k), FIVE, `${phone ? '手機' : '電腦'}：沒釘過的五個`);
      assert.equal(await k.locator('.kl-bar > button[aria-pressed="true"]').getAttribute('data-mode'), '1d+adj', '第一次看還原日');
      // 以前自己釘過（存的是舊的預設三個加 60 分）：照存的，不換成新的五個
      await p.evaluate(([key]) => localStorage.setItem(key!, JSON.stringify({ chosen: '60m', pinned: ['2m', '5m', '60m', '1d+adj'] })), [DEVICE_STORE]);
      await p.reload();
      await k.locator('.kl-bar > button[data-mode]').first().waitFor({ state: 'attached' });
      assert.deepEqual(await shownModes(k), ['2m', '5m', '60m', '1d+adj'], `${phone ? '手機' : '電腦'}：照存的`);
      if (phone) {
        // 電腦版關掉的均價線不帶到手機（手機沒有「⋯」打開回來）
        await p.evaluate(() => localStorage.setItem('istock.intraday', JSON.stringify({ avg: false })));
        await p.reload();
        await p.locator('[data-panel="intraday"]').first().waitFor({ state: 'attached' });
        await p.waitForTimeout(300);
        assert.equal(await p.locator('[data-panel="intraday"].ic-no-avg, [data-panel="intraday"] .ic-no-avg').count(), 0, '手機照樣畫均價線');
      }
      assert.deepEqual(fresh.errors, []);
    } finally {
      await fresh.context.close();
    }
  }
});
