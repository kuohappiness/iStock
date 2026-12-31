// 每個週期自訂多條均線（docs/tasks/ma-lines.md 第 5 節 MA-3～MA-7）：模擬行情、桌面版的 Chromium。
// 跑法：pnpm build:web 之後 node --test apps/web/e2e/ma-lines.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { decodeBars } from '@istock/sdk';
import { addDesktopPanel, addToWatchlist, chooseMode, DESKTOP, launchBrowser, pairedPage, startServer, toggleLines } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({
    instruments: 5, startAt: '10:00',
    // 日 K 要超過 2 年（畫面範圍）再加一年，才看得出年線有沒有暖機
    history: { ids: ['SIM:A001'], from: '2023-06-01', to: '2026-11-30', minuteDays: 3 },
  });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' }));
  await addToWatchlist(page, ['A001']);
  await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"]').click();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const kline = (p: Page = page) => p.locator('[data-panel="kline"][data-link="A"]').first();

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

interface Drawn { label: string; width: number; color: string; firstIndex: number; first: number | null; last: number | null; points: number; expectLast: number | null; expectPoints: number }
const drawn = async (panel: Locator): Promise<Drawn[]> => JSON.parse(await panel.locator('.kl-chart').getAttribute('data-lines') ?? '[]');
/**
 * 面板裡那一個元素的字色。左上角每次有新價格就整排重建：先找到元素再另外問顏色，中間被換掉就讀到空字串（2026-12-31 CI 紅過一次），
 * 所以找元素和讀顏色在頁面裡一次做完。
 */
const colorIn = (panel: Locator, selector: string) => panel.evaluate((e, s) => getComputedStyle(e.querySelector(s)!).color, selector);
const legend = (panel: Locator) => panel.locator('.kl-legend-item').allTextContents();
/** 等圖上畫的線是這幾條（照順序）。 */
const waitLines = (panel: Locator, labels: string[]) =>
  until(async () => (await drawn(panel)).map((x) => x.label), (v) => JSON.stringify(v) === JSON.stringify(labels), `線 ${labels.join('、')}`);
const waitMode = (panel: Locator, interval: string, adjusted = false) =>
  until(async () => [await panel.locator('.kl-chart').getAttribute('data-interval'), await panel.locator('.kl-chart').getAttribute('data-adjusted')],
    (v) => v[0] === interval && v[1] === String(adjusted), `${interval} 的圖`);

async function openLines(panel: Locator) {
  if (await panel.locator('.kl-lines-toggle').getAttribute('aria-expanded') !== 'true') await toggleLines(panel);
}
/** 第 n 條改成這個種類與根數。 */
async function setLine(panel: Locator, n: number, kind: string, period: number) {
  const row = panel.locator(`.kl-line-row[data-line="${n}"]`);
  if (await row.locator('select').inputValue() !== kind) await row.locator('select').selectOption(kind);
  const input = panel.locator(`.kl-line-row[data-line="${n}"] .kl-line-param`);
  await input.fill(String(period));
  await input.press('Enter');
}

test('MA-3、MA-5 預設、每個週期各一組、重新整理還在、同一台裝置的另一個畫面也是；藏、刪、恢復預設、上限、根數不合', async () => {
  const k = kline();
  await chooseMode(k, '1d');
  await waitMode(k, '1d');
  await waitLines(k, ['MA5', 'MA20', 'MA60']);
  const texts = await legend(k);
  assert.deepEqual(texts.map((t) => t.split(' ')[0]), ['MA5', 'MA20', 'MA60'], '左上角列出三條');
  assert.ok(texts.every((t) => /^\S+ \d+\.\d{2}$/.test(t)), `左上角有數值：${texts.join('、')}`);
  // 十字線指到左邊的一根：左上角換成那一根的值；移開回到最後一根（先停住行情，價格不動，比得出來）
  // 「日」不在預設釘選（電腦版第 4 段），是從「更多」選的：選單在圖上，滑鼠先移開圖（不然一開始就指著一根）
  await page.mouse.move(0, 0);
  await server.pause();
  try {
    // 停之前最後一筆的線最多隔 250 毫秒才畫：等左上角隔 400 毫秒讀兩次都一樣
    let still = await legend(k);
    for (;;) {
      await new Promise((r) => setTimeout(r, 400));
      const again = await legend(k);
      if (JSON.stringify(again) === JSON.stringify(still)) break;
      still = again;
    }
    const box = (await k.locator('.kl-chart').boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
    await until(() => legend(k), (v) => JSON.stringify(v) !== JSON.stringify(still), '十字線那一根的值');
    await page.mouse.move(box.x + box.width / 2, box.y - 40);
    await until(() => legend(k), (v) => JSON.stringify(v) === JSON.stringify(still), '移開回到最後一根');
  } finally {
    await server.resume();
  }

  // 5 分 K：預設 MA20，改成 EMA144、EMA169
  await chooseMode(k, '5m');
  await waitMode(k, '5m');
  await waitLines(k, ['MA20']);
  await openLines(k);
  assert.equal(await k.locator('.kl-lines-title').textContent(), '5分 的均線');
  await setLine(k, 0, 'ema', 144);
  await k.locator('.kl-line-add').click();
  await setLine(k, 1, 'ema', 169);
  await waitLines(k, ['EMA144', 'EMA169']);

  // 日 K：加 89、240（原始與還原共用同一組）
  await chooseMode(k, '1d');
  await waitMode(k, '1d');
  await waitLines(k, ['MA5', 'MA20', 'MA60']);
  await openLines(k);
  assert.equal(await k.locator('.kl-lines-title').textContent(), '日 的均線');
  await k.locator('.kl-line-add').click();
  await setLine(k, 3, 'ma', 89);
  await k.locator('.kl-line-add').click();
  await setLine(k, 4, 'ma', 240);
  const daily = ['MA5', 'MA20', 'MA60', 'MA89', 'MA240'];
  await waitLines(k, daily);
  await chooseMode(k, '1d+adj');
  await waitMode(k, '1d', true);
  await waitLines(k, daily);
  await chooseMode(k, '5m');
  await waitMode(k, '5m');
  await waitLines(k, ['EMA144', 'EMA169']);

  // 重新整理還在；同一台裝置另開一個畫面也是同一組
  await page.reload();
  await waitMode(kline(), '5m');
  await waitLines(kline(), ['EMA144', 'EMA169']);
  const other = await context.newPage();
  try {
    await other.goto('/');
    await waitMode(kline(other), '5m');
    await waitLines(kline(other), ['EMA144', 'EMA169']);
  } finally {
    await other.close();
  }

  const p = kline();
  await chooseMode(p, '1d');
  await waitLines(p, daily);
  await openLines(p);
  // 藏起來：不畫、不列，顏色不讓出去（第 3 條還是第 3 個顏色）
  await p.locator('.kl-line-row[data-line="1"] .kl-line-hide').click();
  await waitLines(p, ['MA5', 'MA60', 'MA89', 'MA240']);
  const third = await colorIn(p, '.kl-line-row[data-line="2"] .kl-line-swatch');
  assert.equal(await colorIn(p, '.kl-legend-item:nth-child(2)'), third, '左上角第二個是第 3 條，顏色是第 3 個');
  await p.locator('.kl-line-row[data-line="1"] .kl-line-hide').click();
  await waitLines(p, daily);
  // 根數不合：寫出原因、不存
  const bad = p.locator('.kl-line-row[data-line="0"] .kl-line-param');
  await bad.fill('0');
  await bad.press('Enter');
  assert.match(await p.locator('.kl-lines-error').textContent() ?? '', /根數要是 1～400 的整數/);
  assert.equal(await bad.getAttribute('aria-invalid'), 'true');
  await page.waitForTimeout(300);
  assert.deepEqual((await drawn(p)).map((x) => x.label), daily, '線沒變');
  // 刪除
  await p.locator('.kl-line-row[data-line="0"] .kl-line-remove').click();
  await waitLines(p, ['MA20', 'MA60', 'MA89', 'MA240']);
  // 加到 8 條就不能再加
  for (let i = 0; i < 4; i++) await p.locator('.kl-line-add').click();
  assert.equal(await p.locator('.kl-line-row').count(), 8);
  assert.equal(await p.locator('.kl-line-add').isDisabled(), true, '最多 8 條');
  // 恢復預設
  await p.locator('.kl-line-reset').click();
  await waitLines(p, ['MA5', 'MA20', 'MA60']);
  await page.reload();
  await waitMode(kline(), '1d');
  await waitLines(kline(), ['MA5', 'MA20', 'MA60']);
  assert.deepEqual(errors, []);
});

test('MA-3 跟著人走：另一台裝置（另外配對的）開著時，這台改了那台馬上跟著變；那台重新整理也是同一組', async () => {
  const other = await pairedPage(browser, server, { ...DESKTOP, serviceWorkers: 'block', colorScheme: 'dark' });
  try {
    await addToWatchlist(other.page, ['A001']);
    await other.page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A001"]').click();
    const there = kline(other.page);
    await chooseMode(there, '5m');
    await waitMode(there, '5m');
    await waitLines(there, ['EMA144', 'EMA169']);
    const here = kline();
    await chooseMode(here, '5m');
    await waitMode(here, '5m');
    await openLines(here);
    await setLine(here, 1, 'ema', 200);
    await waitLines(there, ['EMA144', 'EMA200']);
    await setLine(here, 1, 'ema', 169);
    await waitLines(there, ['EMA144', 'EMA169']);
    await other.page.reload();
    await waitMode(kline(other.page), '5m');
    await waitLines(kline(other.page), ['EMA144', 'EMA169']);
    assert.deepEqual(other.errors, []);
  } finally {
    await other.context.close();
  }
});

test('MA-4 日 K 的年線在畫面最左邊那根就有值，和用全部日 K 在 Node 算的逐位元一樣；分 K 不暖機', async () => {
  const k = kline();
  await chooseMode(k, '1d');
  await waitMode(k, '1d');
  await openLines(k);
  await k.locator('.kl-line-add').click();
  await setLine(k, 3, 'ma', 240);
  await k.locator('.kl-line-add').click();
  await setLine(k, 4, 'ema', 169);
  const lines = await waitLines(k, ['MA5', 'MA20', 'MA60', 'MA240', 'EMA169']).then(() => drawn(k));
  const firstStart = Number(await k.locator('.kl-chart').getAttribute('data-first-start'));
  const bytes = await page.evaluate(async () => [...new Uint8Array(await (await fetch('/api/bars?instrument=SIM%3AA001&interval=1d&from=0')).arrayBuffer())]);
  const all = decodeBars(Uint8Array.from(bytes));
  const at = all.findIndex((b) => b.start === firstStart);
  assert.ok(at >= 240, `畫面第一根以前有超過 240 根日 K（${at}）`);
  const close = all.map((b) => b.close / 100);
  // 獨立再寫一次：最近 240 根收盤價從頭加、除以 240
  let sum = 0;
  for (let i = at - 239; i <= at; i++) sum += close[i]!;
  const ma240 = lines.find((x) => x.label === 'MA240')!;
  assert.equal(ma240.firstIndex, 0, '最左邊那根就有值');
  assert.equal(ma240.first, sum / 240);
  // EMA169：從最早的那 169 根的平均起算（要了 5 倍的暖機，手上的日 K 不到就從最早的開始）
  const warm = Math.min(at, 169 * 5);
  const start = at - warm;
  let ema = 0;
  for (let i = start; i < start + 169; i++) ema += close[i]!;
  ema /= 169;
  const alpha = 2 / 170;
  for (let i = start + 169; i <= at; i++) ema = alpha * close[i]! + (1 - alpha) * ema;
  const e = lines.find((x) => x.label === 'EMA169')!;
  assert.equal(e.firstIndex, 0);
  assert.equal(e.first, ema);

  // 分 K 不暖機：5 分 K 的 MA20 從第 20 根才有值
  await chooseMode(k, '5m');
  await waitMode(k, '5m');
  await openLines(k);
  await k.locator('.kl-line-reset').click();
  const m = await waitLines(k, ['MA20']).then(() => drawn(k));
  assert.equal(m[0]!.firstIndex, 19);
});

test('MA-6、MA-7 換深淺色 8 條線的顏色跟著變、自訂第 3 個顏色；盤中跳動時線跟著動，canvas 還是同一個', async () => {
  const k = kline();
  await chooseMode(k, '1d');
  await waitMode(k, '1d');
  const canvas = await k.locator('canvas').first().elementHandle();
  const colors = async () => JSON.parse(await k.locator('.kl-chart').getAttribute('data-colors') ?? '{}').lines as string[];
  const tokens = () => page.evaluate(() => Array.from({ length: 8 }, (_, i) => getComputedStyle(document.documentElement).getPropertyValue(i ? `--chart-ma-${i + 1}` : '--chart-ma').trim()));
  const dark = await tokens();
  assert.equal(new Set(dark).size, 8, '8 個顏色都不一樣');
  assert.deepEqual(await colors(), dark);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'istock.theme-pro/calm-light');
  const light = await tokens();
  assert.notDeepEqual(light, dark);
  await until(colors, (v) => JSON.stringify(v) === JSON.stringify(light), '淺色的線');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'istock.theme-pro/calm-dark');
  await until(colors, (v) => JSON.stringify(v) === JSON.stringify(dark), '深色的線');
  assert.ok(await canvas!.evaluate((c) => c.isConnected), '換主題不重建圖表');

  // 自訂第 3 個顏色（設定頁〈外觀〉存的格式）
  await page.evaluate(() => localStorage.setItem('istock.appearance', JSON.stringify({ colors: { 'istock.theme-pro/calm-dark': { '--chart-ma-3': '#123456' } } })));
  await page.reload();
  await waitMode(kline(), '1d');
  await until(async () => (await (async () => JSON.parse(await kline().locator('.kl-chart').getAttribute('data-colors') ?? '{}').lines as string[])())[2], (v) => v === '#123456', '自訂的第 3 個顏色');
  await page.evaluate(() => localStorage.removeItem('istock.appearance'));
  await page.reload();

  // 盤中跳動：今天形成中的日 K 一變，線的最後一個值跟著變
  const p = kline();
  await waitMode(p, '1d');
  await waitLines(p, ['MA5', 'MA20', 'MA60', 'MA240', 'EMA169']);
  const before = (await drawn(p)).find((x) => x.label === 'MA5')!.last;
  const handle = await p.locator('canvas').first().elementHandle();
  // 模擬行情的價格可能好一陣子不變：時鐘往後跳幾分鐘，讓成交價一定動到（最多試 5 次）
  const ma5 = async () => (await drawn(p)).find((x) => x.label === 'MA5')!.last;
  for (let i = 0; ; i++) {
    const paused = await server.pause();
    await server.admin('sim.clock', { action: 'jump', ts: paused + 300_000_000 });
    await server.resume();
    try {
      await until(ma5, (v) => v !== before, '線跟著跳動', 8_000);
      break;
    } catch (error) {
      if (i >= 4) throw error;
    }
  }
  assert.ok(await handle!.evaluate((c) => c.isConnected), '跳動不重建圖表');
  // 只畫尾巴：圖表裡的線和算出來的一樣（最後一個值、點的數量），不多不少
  await until(() => drawn(p), (v) => v.every((x) => x.last === x.expectLast && x.points === x.expectPoints), '圖上的線和算的一樣');
  assert.deepEqual(errors, []);
});

test('均線面板：改了根數直接按「藏」兩個都算數；按 Enter 後焦點還在面板裡；Esc 不存打到一半的', async () => {
  const k = kline();
  await chooseMode(k, '1w');
  await waitMode(k, '1w');
  await waitLines(k, ['MA20']);
  await openLines(k);
  const row = k.locator('.kl-line-row[data-line="0"]');
  await row.locator('.kl-line-param').fill('30');
  await row.locator('.kl-line-hide').click();
  await until(() => row.locator('.kl-line-hide').getAttribute('aria-pressed'), (v) => v === 'true', '藏起來');
  assert.equal(await row.locator('.kl-line-param').inputValue(), '30', '根數也存了');
  await row.locator('.kl-line-hide').click();
  await waitLines(k, ['MA30']);

  await row.locator('.kl-line-param').fill('40');
  await row.locator('.kl-line-param').press('Enter');
  await waitLines(k, ['MA40']);
  assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('kl-line-param')), '焦點還在根數的輸入框');

  await row.locator('.kl-line-param').fill('77');
  await row.locator('.kl-line-param').press('Escape');
  assert.ok(await k.locator('.kl-lines').isHidden(), 'Esc 收起來');
  await openLines(k);
  assert.equal(await row.locator('.kl-line-param').inputValue(), '40', '打到一半的 77 沒存');
  await waitLines(k, ['MA40']);
  await k.locator('.kl-line-reset').click();
  await waitLines(k, ['MA20']);
  assert.deepEqual(errors, []);
});

test('每條線自己挑顏色與粗細：預設 0.5，改了圖上、左上角、重新整理都是新的；別條不變；恢復預設變回來', async () => {
  const k = kline();
  await chooseMode(k, '1d');
  await waitMode(k, '1d');
  await openLines(k);
  await k.locator('.kl-line-reset').click();
  await waitLines(k, ['MA5', 'MA20', 'MA60']);
  const token = (n: number) => page.evaluate((i) => getComputedStyle(document.documentElement).getPropertyValue(i === 1 ? '--chart-ma' : `--chart-ma-${i}`).trim(), n);
  const look = async (p: Locator) => (await drawn(p)).map((x) => [x.color, x.width]);
  const want = async (p: Locator, v: [string, number][]) => until(() => look(p), (x) => JSON.stringify(x) === JSON.stringify(v), JSON.stringify(v));
  const first = await want(k, [[await token(1), 0.5], [await token(2), 0.5], [await token(3), 0.5]]);
  await k.locator('.kl-line-row[data-line="1"] .kl-line-swatch').click();
  assert.equal(await k.locator('.kl-line-style').count(), 1, '打開那一列的顏色與粗細');
  assert.equal(await k.locator('.kl-line-colors button').count(), 8);
  await k.locator('.kl-line-colors button[aria-label="第 8 色"]').click();
  await k.locator('.kl-line-widths button[aria-label="1.5 點"]').click();
  const next: [string, number][] = [first[0] as [string, number], [await token(8), 1.5], first[2] as [string, number]];
  await want(k, next);
  assert.equal(await k.locator('.kl-line-widths button[aria-label="1.5 點"]').getAttribute('aria-pressed'), 'true');
  assert.ok(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === '1.5 點'), '焦點留在剛按的那一顆');
  assert.equal(await colorIn(k, '.kl-legend-item:nth-child(2)'), await colorIn(k, '.kl-line-row[data-line="1"] .kl-line-swatch'), '左上角的字跟著換');
  // 關掉面板再打開：顏色與粗細那一塊收著，按第一下就打開
  await toggleLines(k);
  await toggleLines(k);
  assert.equal(await k.locator('.kl-line-style').count(), 0, '重新打開面板時收著');
  await k.locator('.kl-line-row[data-line="1"] .kl-line-swatch').click();
  assert.equal(await k.locator('.kl-line-style').count(), 1, '第一下就打開');
  // 刪掉前面一條：第 1 列換成另一條，收起來，不會改錯條
  await k.locator('.kl-line-row[data-line="0"] .kl-line-remove').click();
  await waitLines(k, ['MA20', 'MA60']);
  assert.equal(await k.locator('.kl-line-style').count(), 0, '線數變了就收起');
  await k.locator('.kl-line-reset').click();
  await waitLines(k, ['MA5', 'MA20', 'MA60']);
  await k.locator('.kl-line-row[data-line="1"] .kl-line-swatch').click();
  await k.locator('.kl-line-colors button[aria-label="第 8 色"]').click();
  await k.locator('.kl-line-widths button[aria-label="1.5 點"]').click();
  await want(k, next);
  // 改根數、藏起來再打開：顏色與粗細都留著
  await setLine(k, 1, 'ma', 30);
  await waitLines(k, ['MA5', 'MA30', 'MA60']);
  await want(k, next);
  await k.locator('.kl-line-row[data-line="1"] .kl-line-hide').click();
  await waitLines(k, ['MA5', 'MA60']);
  await k.locator('.kl-line-row[data-line="1"] .kl-line-hide').click();
  await want(k, next);
  await page.reload();
  await waitMode(kline(), '1d');
  await waitLines(kline(), ['MA5', 'MA30', 'MA60']);
  await want(kline(), next);
  await openLines(kline());
  await kline().locator('.kl-line-reset').click();
  await waitLines(kline(), ['MA5', 'MA20', 'MA60']);
  await want(kline(), first as [string, number][]);
  assert.deepEqual(errors, []);
});

test('MA-3 同一個版面的兩個 K 線面板看同一個週期是同一組：一個改了另一個跟著換', async () => {
  await addDesktopPanel(page, 'kline');
  const both = page.locator('[data-panel="kline"][data-link="A"]');
  await until(() => both.count(), (n) => n === 2, '兩個 K 線面板');
  const [a, b] = [both.nth(0), both.nth(1)];
  for (const p of [a, b]) { await chooseMode(p, '1mo'); await waitMode(p, '1mo'); }
  await waitLines(a, ['MA20']);
  await waitLines(b, ['MA20']);
  await openLines(a);
  await setLine(a, 0, 'ema', 12);
  await waitLines(a, ['EMA12']);
  await waitLines(b, ['EMA12']);
  await a.locator('.kl-line-reset').click();
  await waitLines(b, ['MA20']);
  assert.deepEqual(errors, []);
});
