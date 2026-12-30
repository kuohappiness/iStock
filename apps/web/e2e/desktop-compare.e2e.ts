// 網頁 App 的端對端測試：電腦版第 5 段「兩張 K 線比較」（docs/tasks/desktop-layout.md 的 DL-5-1～DL-5-4）。
// 1536×864、固定種子的模擬行情、有幾個月日 K 的歷史；A002 在 11/02（週一、11 月第一個交易日）與 11/24～11/26 暫停交易
// （sim-seed 的 halts，日 K 與 1 分 K 都沒有）。
// 測試照順序跑，後面的用前面的狀態。
// 跑法：pnpm build:web && node --test apps/web/e2e/desktop-compare.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { addDesktopPanel, addToWatchlist, chooseMode, launchBrowser, openAlertAboveLast, pairedPage, startServer, symbols, tabLocator } from './harness.ts';
import type { E2EServer } from './harness.ts';

const VIEW = { viewport: { width: 1536, height: 864 }, colorScheme: 'dark' as const, serviceWorkers: 'block' as const };
const HALTED = ['2026-11-02', '2026-11-24', '2026-11-25', '2026-11-26'];

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({
    instruments: 20, startAt: '10:30',
    history: { ids: symbols(3).map((s) => `SIM:${s}`), from: '2026-07-01', to: '2026-11-30', minuteDays: 10, halts: { 'SIM:A002': HALTED } },
  });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, VIEW));
  assert.equal(await page.locator('[data-panel="kline"] .wl-nt').isDisabled(), true, '還沒選股：備註按鈕不能按');
  await addToWatchlist(page, symbols(3));
  await pick('A001');
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const klines = () => page.locator('[data-panel="kline"]');
const first = () => klines().nth(0);
const second = () => klines().nth(1);
const chartOf = (k: Locator) => k.locator('.kl-chart');
const attr = async (k: Locator, name: string) => (await chartOf(k).getAttribute(name)) ?? '';
async function pick(symbol: string): Promise<void> {
  await page.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${symbol}"]`).click();
  await page.waitForFunction((s) => {
    const c = document.querySelector('[data-panel="kline"] .kl-chart');
    return c?.getAttribute('data-instrument') === s && Number(c.getAttribute('data-bars')) > 50;
  }, `SIM:${symbol}`, { timeout: 30_000 });
}
/** 等某一張畫好：那一檔、那個週期（data-*）。 */
async function shows(k: Locator, instrument: string, interval?: string, minBars = 10): Promise<void> {
  const handle = await chartOf(k).elementHandle();
  // data-interval 是選了的週期，data-shown-mode 是畫好的（資料還在路上時不一樣；查核 R6-S1）
  await page.waitForFunction(([el, id, iv, n]) => el!.getAttribute('data-instrument') === id && Number(el!.getAttribute('data-bars')) > n
    && (!iv || (el!.getAttribute('data-interval') === iv && (el!.getAttribute('data-shown-mode') ?? '').replace('+adj', '') === iv)),
    [handle, instrument, interval, minBars] as const, { timeout: 30_000 });
}
/** 在 k 那一張點股名、打代號挑那一檔（固定看它）。 */
async function pickIn(k: Locator, code: string): Promise<void> {
  await k.locator('.kl-name').click();
  const input = k.locator('.kl-pick:not([hidden]) .kl-pick-input');
  await input.fill(code);
  await input.press('Enter');
  await shows(k, `SIM:${code}`, undefined, 0);
}
/** 連著幾個畫面都沒變才算對齊好了。 */
const STILL_FRAMES = 5;
/**
 * 兩張的格數一樣、看的是同一段時間，而且定下來了（同步對齊好了）。
 * 換股、換週期時格子馬上換成新的那一串，看的範圍要下一個畫面才套上：中間那一下兩張也一樣，寫的卻是還沒套上範圍的日期，
 * 剛好讀到就會差一天。
 */
async function aligned(): Promise<void> {
  const [a, b] = [await chartOf(first()).elementHandle(), await chartOf(second()).elementHandle()];
  const problem = await page.evaluate(([x, y, still]) => new Promise<string | undefined>((resolve) => {
    const read = (el: Element) => ['data-slots', 'data-from-time', 'data-to-time'].map((n) => el.getAttribute(n) ?? '');
    const until = performance.now() + 10_000;
    let last: string | undefined;
    let frames = 0;
    const look = () => {
      const [p, q] = [read(x!), read(y!)];
      const now = p.every((v) => v) && p.join() === q.join() ? p.join() : undefined;
      frames = now !== undefined && now === last ? frames + 1 : 0;
      last = now;
      if (frames >= still) resolve(undefined);
      else if (performance.now() > until) resolve(`${p.join()}／${q.join()}`);
      else requestAnimationFrame(look);
    };
    look();
  }), [a, b, STILL_FRAMES] as const);
  assert.equal(problem, undefined, '兩張的格數、看的時間 10 秒內對齊');
}
const infoDate = async (k: Locator) => (await k.locator('.kl-ohlc').getAttribute('data-date')) ?? '';
/** 游標在第一張由右往左移，直到左上角寫的是 date 開頭的那一根（或那一格）；回傳 x。 */
async function hoverDate(k: Locator, date: string): Promise<number> {
  const box = (await chartOf(k).boundingBox())!;
  const y = box.y + box.height * 0.4;
  for (let x = box.x + box.width - 2; x > box.x + 20; x -= 3) {
    await page.mouse.move(x, y);
    if ((await infoDate(k)).startsWith(date)) return x;
  }
  throw new Error(`找不到 ${date}`);
}

test('只有一張時：沒有連結圖示、股名不能點', async () => {
  assert.equal(await klines().count(), 1);
  assert.equal(await first().locator('.kl-link').isVisible(), false);
  assert.equal(await first().locator('.kl-name').isDisabled(), true);
  assert.deepEqual(errors, []);
});

test('加第二張：兩張都出現連結圖示（預設打開）、股名可以點；第二張跟著第一張的週期', async () => {
  // 先讓第一張看還原週，加進來的第二張要跟著換（同步中週期一起換）
  await first().locator('.kl-bar button[data-mode="1w+adj"]').click();
  await shows(first(), 'SIM:A001', '1w');
  // 先把第一張拉回去看（最右邊是倒數第 6 格）：加進來的第二張要看同一段，第一張看的日期留著（查核 R4-M1）
  const box = (await chartOf(first()).boundingBox())!;
  const edge = async (n: string) => Number(await attr(first(), n));
  const spacing = box.width / (await edge('data-right-edge') - await edge('data-left-edge'));
  const px = (await edge('data-right-edge') - (await edge('data-slots') - 6)) * spacing;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + px, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  // 真的拉回去了（拖沒成功時這條測不到原本的問題；查核 R5-S1）
  assert.ok(await edge('data-right-edge') < await edge('data-slots') - 3, `先拉回去看（右邊界 ${await edge('data-right-edge')}／${await edge('data-slots')}）`);
  const to = await attr(first(), 'data-to-time');
  await addDesktopPanel(page, 'kline', 'A');
  assert.equal(await klines().count(), 2);
  await shows(second(), 'SIM:A001', '1w');
  await aligned();
  assert.equal(await attr(first(), 'data-to-time'), to, '第一張看的日期留著');
  // 捲動的動畫結束之後也沒跳回最新
  await page.waitForTimeout(600);
  await aligned();
  assert.equal(await attr(first(), 'data-to-time'), to, '等一下還是同一段');
  for (const k of [first(), second()]) {
    assert.ok(await k.locator('.kl-link').isVisible(), '有連結圖示');
    assert.equal(await k.locator('.kl-link').getAttribute('aria-pressed'), 'true', '有兩張時預設打開');
    assert.equal(await k.locator('.kl-name').isDisabled(), false, '股名可以點');
  }
  await first().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await shows(first(), 'SIM:A001', '1d');
  await shows(second(), 'SIM:A001', '1d');
  assert.equal(await attr(second(), 'data-adjusted'), 'true', '週期一起換（還原日）');
  // 窄的標題列：五個字的股名到漲跌幅要在 406 px 內（1280 寬並排兩張時，扣掉左右留白剩這麼多）
  for (const k of [first(), second()]) {
    await k.locator('.kl-head.kl-narrow').waitFor();
    const need = await k.locator('.kl-name').evaluate((e) => {
      const was = e.textContent;
      e.textContent = '模擬五個字';
      const title = e.closest('.kl-title')!;
      const out = title.querySelector('.kl-pct')!.getBoundingClientRect().right - title.getBoundingClientRect().left;
      e.textContent = was;
      return out;
    });
    assert.ok(need <= 406, `標題要 ${need} px`);
  }
});

test('DL-5-3 第二張點股名換成 A002 就固定看它：在自選股點 A003，第一張換、第二張不換；重新整理後還是固定', async () => {
  await second().locator('.kl-name').click();
  const picker = second().locator('.kl-pick');
  assert.ok(await picker.isVisible(), '打開換股清單');
  assert.deepEqual(await picker.locator('.kl-pick-row').evaluateAll((rs) => rs.map((r) => r.getAttribute('data-instrument'))), ['SIM:IX0001', ...symbols(3).map((s) => `SIM:${s}`)], '清單最上面是大盤指數（模擬加權），再來是自選股（大盤指數第 2 段）');
  // 焦點在清單的列上時按 w：不換週期（K 線的快捷鍵不作用，查核 R1-S8）
  await picker.locator('.kl-pick-input').press('ArrowDown');
  await page.keyboard.press('w');
  await page.waitForTimeout(300);
  assert.equal(await attr(second(), 'data-interval'), '1d', '清單開著時 w 不換週期');
  await picker.locator('.kl-pick-input').focus();
  await picker.locator('.kl-pick-input').fill('A002');
  await picker.locator('.kl-pick-input').press('Enter');
  await shows(second(), 'SIM:A002');
  assert.equal(await picker.isVisible(), false);
  assert.ok(await second().locator('.kl-fixed').isVisible(), '標「固定」');
  assert.equal(await first().locator('.kl-fixed').isVisible(), false);
  await pick('A003');
  await shows(first(), 'SIM:A003');
  assert.equal(await attr(second(), 'data-instrument'), 'SIM:A002', '第二張不跟著換');
  await page.reload();
  await shows(first(), 'SIM:A003', '1d');
  await shows(second(), 'SIM:A002', '1d');
  assert.ok(await second().locator('.kl-fixed').isVisible(), '重新整理後還是固定');
  assert.deepEqual(errors, []);
});

test('DL-5-2 A002 中間暫停交易 3 天：兩張用日期對齊，十字線停在同一天、不會錯開 3 根', async () => {
  await aligned();
  const [a, b] = [Number(await attr(first(), 'data-bars')), Number(await attr(second(), 'data-bars'))];
  assert.equal(a - b, HALTED.length, `A002 少 ${HALTED.length} 根日 K（A003 ${a}、A002 ${b}）`);
  // 停的那幾天：第二張那一格是空的，寫「沒有交易」
  for (const day of HALTED) {
    const date = day.replaceAll('-', '/');
    await hoverDate(first(), date);
    assert.ok((await infoDate(second())).startsWith(date), `第二張的十字線也在 ${date}（${await infoDate(second())}）`);
    assert.equal(await second().locator('.kl-ohlc').getAttribute('data-gap') !== null, true, `${date} 第二張是空的一格`);
    assert.match(await second().locator('.kl-ohlc').textContent() ?? '', /沒有交易/);
  }
  // 停牌之後、之前的日子照樣對得上（錯開 3 根的話會寫成別天）
  for (const date of ['2026/11/27', '2026/11/20', '2026/10/30']) {
    await hoverDate(first(), date);
    assert.ok((await infoDate(second())).startsWith(date), `第二張的十字線也在 ${date}（${await infoDate(second())}）`);
    assert.equal(await second().locator('.kl-ohlc').getAttribute('data-gap'), null);
  }
  // 游標移開：第二張的十字線也收起來（左上角回到最後一根）
  await page.mouse.move(5, 5);
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="kline"] .kl-ohlc[data-pointed="false"]').length === 2);
});

test('還原週、還原月：A002 週一（月初）停牌，那一週、那個月兩張還是同一格（查核 R1-M2）', async () => {
  for (const [mode, interval, date, real] of [['1w+adj', '1w', '2026/11/02', '2026/11/03'], ['1mo+adj', '1mo', '2026/11', '2026/11']] as const) {
    await first().locator(`.kl-bar button[data-mode="${mode}"]`).click();
    await shows(first(), 'SIM:A003', interval, 3);
    await shows(second(), 'SIM:A002', interval, 3);
    await aligned();
    // 每一週、每個月兩檔都有交易：格數就是根數，不會多出「沒有交易」的格子
    assert.equal(await attr(first(), 'data-slots'), await attr(first(), 'data-bars'), `${interval} 格數等於根數`);
    assert.equal(await attr(second(), 'data-bars'), await attr(first(), 'data-bars'), `${interval} 兩檔一樣多根`);
    await hoverDate(first(), date);
    assert.equal(await second().locator('.kl-ohlc').getAttribute('data-gap'), null, `${date} 第二張不是空格`);
    // 左上角寫那一根真的第一個交易日（A002 那一週從週二開始）
    assert.ok((await infoDate(second())).startsWith(real), `第二張寫 ${real}（${await infoDate(second())}）`);
  }
  await first().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await shows(first(), 'SIM:A003', '1d');
  await shows(second(), 'SIM:A002', '1d');
  await aligned();
  assert.deepEqual(errors, []);
});

test('DL-5-1 同步時拖第一張、用滾輪縮放，第二張同一段日期跟著動', async () => {
  const before = await attr(second(), 'data-from-time');
  const box = (await chartOf(first()).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 250, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await aligned();
  assert.notEqual(await attr(second(), 'data-from-time'), before, '第二張跟著往前');
  const spanBefore = Number(await attr(second(), 'data-to-time')) - Number(await attr(second(), 'data-from-time'));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(300);
  await aligned();
  const spanAfter = Number(await attr(second(), 'data-to-time')) - Number(await attr(second(), 'data-from-time'));
  assert.notEqual(spanAfter, spanBefore, '第二張跟著縮放');
  // 拖第二張，第一張也跟著
  const before2 = await attr(first(), 'data-from-time');
  const box2 = (await chartOf(second()).boundingBox())!;
  await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
  await page.mouse.down();
  await page.mouse.move(box2.x + box2.width / 2 - 150, box2.y + box2.height / 2, { steps: 10 });
  await page.mouse.up();
  await aligned();
  assert.notEqual(await attr(first(), 'data-from-time'), before2);
});

test('分 K 照時間對齊：換 5 分兩張一起換，格數一樣，游標同一個位置寫的是同一個時間', async () => {
  await second().locator('.kl-bar button[data-mode="5m"]').click();
  await shows(first(), 'SIM:A003', '5m');
  await shows(second(), 'SIM:A002', '5m');
  await aligned();
  assert.ok(Number(await attr(first(), 'data-bars')) > Number(await attr(second(), 'data-bars')), 'A002 停的那三天沒有 5 分 K');
  // 前一個測試拖過、縮放過才換週期：兩張都捲到最新（舊週期的範圍套過來會停在不相干的一段；改之前偶爾停在左半邊空白）
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="kline"] .kl-chart')]
    .every((c) => Number(c.getAttribute('data-right-edge')) >= Number(c.getAttribute('data-slots')) - 1.5), undefined, { timeout: 3000 });
  const box = (await chartOf(first()).boundingBox())!;
  for (const dx of [0.2, 0.5, 0.8]) {
    await page.mouse.move(box.x + box.width * dx, box.y + box.height * 0.4);
    // 等第一張的十字線指到那一格（整套一起跑時畫面慢一點），再比兩張寫的時間
    await first().locator('.kl-ohlc[data-pointed="true"]').waitFor();
    await page.waitForFunction(() => {
      const d = [...document.querySelectorAll('[data-panel="kline"] .kl-ohlc')].map((e) => e.getAttribute('data-date'));
      return d.length === 2 && d[0] === d[1];
    }, undefined, { timeout: 3000 }).catch(() => undefined);
    const [a, b] = [await infoDate(first()), await infoDate(second())];
    assert.ok(a.length > 0 && a === b, `同一個時間（${a}／${b}）`);
  }
  // 縮小看到停牌那幾天：第一張那幾分鐘有 K 棒，第二張是空的一格，十字線停在同一個時間
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let n = 0; n < 25; n++) { await page.mouse.wheel(0, 600); await page.waitForTimeout(40); }
  await aligned();
  await hoverDate(first(), '11/25');
  const at = await infoDate(first());
  assert.equal(await infoDate(second()), at, `第二張也停在 ${at}`);
  assert.notEqual(await second().locator('.kl-ohlc').getAttribute('data-gap'), null, `${at} 第二張是空的一格`);
  await second().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await shows(first(), 'SIM:A003', '1d');
  await shows(second(), 'SIM:A002', '1d');
  await aligned();
  assert.deepEqual(errors, []);
});

test('盤中新的一根：兩張一起往右一格，跟著的那張不會停在舊的右邊界（查核 R1-M1）', async () => {
  // 第一張 A001、第二張固定 A003、1 分 K：模擬行情的種子固定，換分鐘時 A003 的新一根比 A001 早幾秒到（改之前跟著的那張卡在舊的右邊界幾秒）
  await pick('A001');
  await pickIn(second(), 'A003');
  await chooseMode(second(), '1m');
  await shows(first(), 'SIM:A001', '1m');
  await shows(second(), 'SIM:A003', '1m');
  await aligned();
  const atEnd = () => page.evaluate(() => [...document.querySelectorAll('[data-panel="kline"] .kl-chart')]
    .map((c) => ({ right: Number(c.getAttribute('data-right-edge')), slots: Number(c.getAttribute('data-slots')) })));
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="kline"] .kl-chart')]
    .every((c) => Number(c.getAttribute('data-right-edge')) >= Number(c.getAttribute('data-slots')) - 1.5), undefined, { timeout: 5000 });
  await page.mouse.move(5, 5);
  let bad = 0;
  const samples: string[] = [];
  // 跳到下一分鐘的 58 秒，看換過去之後的 9 秒（兩次換分鐘）：兩張的右邊界都在最後一格（偶爾一個畫面還沒對好不算）
  const now = await server.pause();
  let next = Math.floor(now / 60_000_000) * 60_000_000 + 58_000_000;
  if (next <= now) next += 60_000_000;
  await server.admin('sim.clock', { action: 'jump', ts: next });
  await server.resume();
  for (let k = 0; k < 90; k++) {
    await page.waitForTimeout(100);
    const [a, b] = await atEnd();
    if (!a || !b || a.slots !== b.slots || Math.abs(a.right - b.right) > 0.5 || a.right < a.slots - 1.5 || b.right < b.slots - 1.5) {
      bad++;
      samples.push(`${k}: ${a?.right}/${a?.slots} ${b?.right}/${b?.slots}`);
    }
  }
  // 錯開的那幾次印出來（偶發失敗時看得出是哪一張、差多少；查核 R3-S3）
  assert.ok(bad <= 3, `右邊界錯開的取樣 ${bad} 次（90 次裡）：${samples.join('；')}`);
  // 回到前面的樣子：第一張 A003、第二張固定 A002、還原日
  await second().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await pickIn(second(), 'A002');
  await pick('A003');
  await shows(first(), 'SIM:A003', '1d');
  await shows(second(), 'SIM:A002', '1d');
  await aligned();
  assert.deepEqual(errors, []);
});

test('DL-5-4 關掉連結圖示後兩張各自縮放（不再對齊、週期各自換）；打開又對齊', async () => {
  await second().locator('.kl-link').click();
  for (const k of [first(), second()]) assert.equal(await k.locator('.kl-link').getAttribute('aria-pressed'), 'false', '兩張一起關');
  await page.waitForFunction(() => {
    const c = document.querySelectorAll('[data-panel="kline"] .kl-chart');
    return [...c].every((x) => x.getAttribute('data-slots') === x.getAttribute('data-bars'));
  });
  const before = await attr(second(), 'data-from-time');
  const box = (await chartOf(first()).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 200, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  assert.equal(await attr(second(), 'data-from-time'), before, '第二張不動');
  await first().locator('.kl-bar button[data-mode="1w+adj"]').click();
  await shows(first(), 'SIM:A003', '1w');
  await page.waitForTimeout(300);
  assert.equal(await attr(second(), 'data-interval'), '1d', '週期各自換');
  // 打開：第二張換成第一張的週期，又對齊
  await first().locator('.kl-link').click();
  await shows(second(), 'SIM:A002', '1w');
  await aligned();
  assert.deepEqual(errors, []);
});

test('拖到上下並排：第二張拖到第一張下面吸附，十字線照樣對齊；「跟著自選股」改回跟著換', async () => {
  await page.locator('.layout-lock').click();
  await page.waitForTimeout(300);
  const k1 = (await first().boundingBox())!;
  const tab = tabLocator(page, 'K 線圖').nth(1);
  const t = (await tab.boundingBox())!;
  await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2);
  await page.mouse.down();
  await page.mouse.move(t.x + t.width / 2 + 30, t.y + t.height / 2 + 30, { steps: 5 });
  await page.mouse.move(k1.x + k1.width / 2, k1.y + k1.height - 20, { steps: 12 });
  await page.waitForTimeout(150);
  await page.mouse.up();
  await page.locator('.layout-lock').click();
  await page.waitForTimeout(400);
  const [a, b] = [(await chartOf(first()).boundingBox())!, (await chartOf(second()).boundingBox())!];
  assert.ok(b.y > a.y + a.height - 2 && Math.abs(a.x - b.x) < 2 && Math.abs(a.width - b.width) < 2, `上下並排、一樣寬（${JSON.stringify([a, b])}）`);
  await aligned();
  await hoverDate(first(), '2026/11');
  assert.equal(await infoDate(second()), await infoDate(first()));
  // 改回跟著自選股
  await second().locator('.kl-name').click();
  await second().locator('.kl-pick-row[data-follow]').click();
  await shows(second(), 'SIM:A003');
  assert.equal(await second().locator('.kl-fixed').isVisible(), false);
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A001"]').click();
  await shows(first(), 'SIM:A001');
  await shows(second(), 'SIM:A001');
  assert.deepEqual(errors, []);
});

/** 電腦用代號搜尋（Ctrl＋K）切到一檔，停 ms 毫秒（照 watchlist-auto.e2e.ts 的做法）。 */
async function view(code: string, ms: number): Promise<void> {
  await page.keyboard.press('Control+k');
  const dialog = page.locator('dialog.palette');
  await dialog.waitFor({ state: 'visible' });
  await dialog.locator('.pl-input').fill(code);
  await page.waitForFunction((c) => document.querySelector('dialog.palette [role=option][aria-selected=true]')?.getAttribute('data-instrument') === `SIM:${c}`, code);
  await dialog.locator('.pl-input').press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForTimeout(ms);
}

test('固定看的那一檔不在正在看的群組、也不在剛看過的 5 檔裡：照樣訂著（即時），改回跟著自選股後不再訂', async () => {
  // A010 只在「最近看過」（自動群組，沒在看）；之後看 6 檔別的，A010 擠出剛看過的訂閱
  await view('A010', 2600);
  for (const code of ['A011', 'A012', 'A013', 'A001', 'A002', 'A003']) await view(code, 150);
  const fixed = second();
  await fixed.locator('.kl-name').click();
  await fixed.locator('.kl-pick-row[data-instrument="SIM:A010"]').click();
  await shows(fixed, 'SIM:A010', undefined, 0);
  // 訂著：報價是即時的（標題列不寫「快照 幾點幾分」與「資料不是即時的」：沒訂的價格來自快照），價格有寫
  await page.waitForFunction((el) => /^\d/.test(el!.querySelector('.kl-last')?.textContent ?? '') && !/不是即時|快照/.test(el!.querySelector('.kl-flags')?.textContent ?? ''),
    await fixed.elementHandle(), { timeout: 15_000 });
  await page.waitForTimeout(1500);
  assert.doesNotMatch(await fixed.locator('.kl-flags').textContent() ?? '', /不是即時|快照/);
  // 挑的時候 A010 又進了剛看過的 5 檔；再看 6 檔別的把它擠出去，固定著的照樣訂著
  for (const code of ['A011', 'A012', 'A013', 'A001', 'A002', 'A003']) await view(code, 150);
  await page.waitForTimeout(2500);
  assert.equal(await attr(fixed, 'data-instrument'), 'SIM:A010');
  assert.doesNotMatch(await fixed.locator('.kl-flags').textContent() ?? '', /不是即時|快照/, '擠出剛看過的之後還是即時');
  // 改回跟著自選股：A010 不再訂（標題列換成 A003，A010 的報價變成不是即時的由資料中心決定，這裡只看換回來了）
  await fixed.locator('.kl-name').click();
  await fixed.locator('.kl-pick-row[data-follow]').click();
  await shows(fixed, 'SIM:A003');
  assert.deepEqual(errors, []);
});

test('以 K 棒比較少的那一張為準：換股、換週期、拖過再換股，兩張都還是同一段日期（查核 R2-M1）', async () => {
  // 第一張 A002（停牌 4 天，日 K 比較少）、第二張固定 A003；關掉再從第一張打開連結，以第一張為準
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A002"]').click();
  await shows(first(), 'SIM:A002', undefined, 3);
  await pickIn(second(), 'A003');
  await first().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await first().locator('.kl-link').click();
  await first().locator('.kl-link').click();
  await shows(first(), 'SIM:A002', '1d');
  await shows(second(), 'SIM:A003', '1d');
  await aligned();
  // 第二張換一檔（根數不同）
  await pickIn(second(), 'A001');
  await aligned();
  // 換週期再換回來
  for (const [mode, interval] of [['1w+adj', '1w'], ['1d+adj', '1d']] as const) {
    await first().locator(`.kl-bar button[data-mode="${mode}"]`).click();
    await shows(first(), 'SIM:A002', interval, 3);
    await shows(second(), 'SIM:A001', interval, 3);
    await aligned();
  }
  // 拖過第一張，再在自選股換一檔根數不同的
  const box = (await chartOf(first()).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 150, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await aligned();
  await pick('A003');
  await shows(first(), 'SIM:A003', '1d');
  await aligned();
  assert.deepEqual(errors, []);
});

test('拉回去看時換股（另一張停牌的日子在看的那段右邊）：來回換幾次，看的日期都留著（查核 R3-M1）', async () => {
  // 第二張固定 A002（11 月底停牌 3 天）；第一張拉回去看到停牌之前，在自選股 A003、A002 來回換：
  // 對齊的時間一下有那 3 天、一下沒有，看的日期不能跟著漂
  await pickIn(second(), 'A002');
  await pick('A003');
  await aligned();
  // 拖到最右邊是倒數第 10 格（11 月中，停牌的 3 天在右邊）：照現在一格多寬算要拖多遠
  const box = (await chartOf(first()).boundingBox())!;
  const edge = async (n: string) => Number(await attr(first(), n));
  const spacing = box.width / (await edge('data-right-edge') - await edge('data-left-edge'));
  const px = (await edge('data-right-edge') - (await edge('data-slots') - 10)) * spacing;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + px, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await aligned();
  const to = await attr(first(), 'data-to-time');
  const nov24 = Date.parse('2026-11-24T00:00:00Z') / 1000;
  assert.ok(Number(to) < nov24, `先拉回去看到停牌之前（${to}）`);
  for (let i = 0; i < 3; i++) {
    for (const code of ['A002', 'A003']) {
      await pick(code);
      await aligned();
      assert.equal(await attr(first(), 'data-to-time'), to, `第 ${i + 1} 次換成 ${code}：最右邊還是同一天`);
    }
  }
  assert.deepEqual(errors, []);
});

test('拉回去看時關掉、打開「拖到最新一根就停住」：兩張還是同一段日期（查核 R3-M2）', async () => {
  const box = (await chartOf(first()).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 250, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await aligned();
  const right = Number(await attr(first(), 'data-right-edge'));
  assert.ok(right < Number(await attr(first(), 'data-slots')) - 5, `先拉回去看（${right}）`);
  const lock = async (on: boolean) => {
    await first().locator('.kl-more-toggle').click();
    const box2 = first().getByTestId('kline-lock-right');
    if ((await box2.isChecked()) !== on) await box2.click();
    await first().locator('.kl-more-toggle').click();
  };
  for (const on of [false, true]) {
    await lock(on);
    await page.waitForTimeout(300);
    await aligned();
    assert.ok(Math.abs(Number(await attr(first(), 'data-right-edge')) - right) < 0.5, `${on ? '打開' : '關掉'}後留在原處`);
  }
  assert.deepEqual(errors, []);
});

test('拉回去看時換週期、另一張的資料晚幾百毫秒到：兩張都捲到最新（查核 R4-M2）', async () => {
  // 第一張 A003、第二張固定 A002；拉回去看，在第二張換週期，第一張（A003）的新週期資料晚 375 ms 到：
  // 那時第二張正在捲到最新，第一張不能把它中途的位置當成拉回去看的日期
  await shows(first(), 'SIM:A003', '1d');
  await shows(second(), 'SIM:A002', '1d');
  let delayed = 0;
  await page.route('**/api/bars*', async (route) => {
    if (route.request().url().includes(encodeURIComponent('SIM:A003'))) {
      delayed++;
      await new Promise((r) => setTimeout(r, 375));
    }
    await route.continue();
  });
  try {
    const box = (await chartOf(second()).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 200, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await aligned();
    assert.ok(Number(await attr(second(), 'data-right-edge')) < Number(await attr(second(), 'data-slots')) - 3, '先拉回去看');
    await chooseMode(second(), '15m');
    await shows(second(), 'SIM:A002', '15m', 3);
    await shows(first(), 'SIM:A003', '15m', 3);
    await page.waitForTimeout(1200);
    assert.ok(delayed > 0, '第一張的資料有經過延後');
    await aligned();
    for (const k of [first(), second()]) {
      assert.ok(Number(await attr(k, 'data-right-edge')) >= Number(await attr(k, 'data-slots')) - 1.5, `捲到最新（${await attr(k, 'data-right-edge')}／${await attr(k, 'data-slots')}）`);
    }
  } finally {
    await page.unroute('**/api/bars*');
  }
  await second().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await shows(first(), 'SIM:A003', '1d');
  await shows(second(), 'SIM:A002', '1d');
  await aligned();
  assert.deepEqual(errors, []);
});

test('關掉同步、一張換週期拉回去看，再從它打開同步：兩張看它原本看的那一段（查核 R5-M1）', async () => {
  // 第一張 A002（停牌的日子沒有 K 棒）、第二張固定 A003：打開同步時對齊的時間多了 A002 沒有的那幾天
  await pickIn(second(), 'A003');
  await pick('A002');
  await shows(first(), 'SIM:A002', '1d', 3);
  await shows(second(), 'SIM:A003', '1d');
  await first().locator('.kl-link').click();
  await page.waitForFunction(() => !document.querySelector('[data-panel="kline"] .kl-link[aria-pressed="true"]'));
  await chooseMode(first(), '5m');
  await shows(first(), 'SIM:A002', '5m', 3);
  await page.waitForTimeout(600);
  const box = (await chartOf(first()).boundingBox())!;
  const edge = async (n: string) => Number(await attr(first(), n));
  const spacing = box.width / (await edge('data-right-edge') - await edge('data-left-edge'));
  // 前面的測試縮到很小（一格約半個像素）：照一格多寬算，至少拖 40 px
  const px = Math.max(40, (await edge('data-right-edge') - (await edge('data-slots') - 20)) * spacing);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + px, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  assert.ok(await edge('data-right-edge') < await edge('data-slots') - 10, `先拉回去看（右邊界 ${await edge('data-right-edge')}／${await edge('data-slots')}）`);
  const to = await attr(first(), 'data-to-time');
  await first().locator('.kl-link').click();
  await shows(second(), 'SIM:A003', '5m', 3);
  await aligned();
  await page.waitForTimeout(600);
  await aligned();
  assert.equal(await attr(first(), 'data-to-time'), to, '打開同步的那一張看的日期留著');
  // 回到前面的樣子：第一張 A003、第二張固定 A002、還原日
  await first().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await pickIn(second(), 'A002');
  await pick('A003');
  await shows(first(), 'SIM:A003', '1d');
  await shows(second(), 'SIM:A002', '1d');
  await aligned();
  assert.deepEqual(errors, []);
});

test('關掉同步、一張換週期還在拿資料時打開同步：兩張換成同一個週期、一起拖（查核 R5-M2）', async () => {
  await first().locator('.kl-link').click();
  await page.waitForFunction(() => !document.querySelector('[data-panel="kline"] .kl-link[aria-pressed="true"]'));
  let delayed = 0;
  await page.route('**/api/bars*', async (route) => {
    if (route.request().url().includes(encodeURIComponent('SIM:A003'))) {
      delayed++;
      await new Promise((r) => setTimeout(r, 600));
    }
    await route.continue();
  });
  try {
    // 60 分要 60 個交易日的 1 分 K，前面沒拿過這麼多：會發請求
    await chooseMode(first(), '60m');
    await page.waitForTimeout(100);
    await first().locator('.kl-link').click();
    await shows(first(), 'SIM:A003', '60m', 3);
    await shows(second(), 'SIM:A002', '60m', 3);
    assert.ok(delayed > 0, '第一張的資料有經過延後');
    await aligned();
    const box = (await chartOf(first()).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await aligned();
  } finally {
    await page.unroute('**/api/bars*');
  }
  await first().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await shows(first(), 'SIM:A003', '1d');
  await shows(second(), 'SIM:A002', '1d');
  await aligned();
  assert.deepEqual(errors, []);
});

/** 拖 k 那一張，讓最右邊停在倒數第 back 格左右（照現在一格多寬算，至少拖 40 px）。 */
async function dragBack(k: Locator, back: number): Promise<void> {
  const box = (await chartOf(k).boundingBox())!;
  const edge = async (n: string) => Number(await attr(k, n));
  const spacing = box.width / (await edge('data-right-edge') - await edge('data-left-edge'));
  const px = Math.max(40, (await edge('data-right-edge') - (await edge('data-slots') - back)) * spacing);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + px, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  assert.ok(await edge('data-right-edge') < await edge('data-slots') - 3, `先拉回去看（右邊界 ${await edge('data-right-edge')}／${await edge('data-slots')}）`);
}
/** 兩張都在最新（右邊界在最後一格）。 */
async function bothLatest(): Promise<void> {
  await page.waitForFunction(() => [...document.querySelectorAll('[data-panel="kline"] .kl-chart')]
    .every((c) => Number(c.getAttribute('data-right-edge')) >= Number(c.getAttribute('data-slots')) - 1.5), undefined, { timeout: 5000 })
    .catch(async () => {
      const edges = await page.evaluate(() => [...document.querySelectorAll('[data-panel="kline"] .kl-chart')].map((c) => `${c.getAttribute('data-right-edge')}／${c.getAttribute('data-slots')}`));
      throw new Error(`沒有捲到最新：${edges.join('、')}`);
    });
}

test('換週期正在捲到最新時打開、關掉同步：兩張都捲到最新，不停在半路（查核 R6-M1）', async () => {
  // 第一張 A002、第二張固定 A001（A001 的 15 分、60 分前面沒拿過：資料要等，攔住它 200 ms）
  await pickIn(second(), 'A001');
  await pick('A002');
  await shows(first(), 'SIM:A002', '1d', 3);
  await shows(second(), 'SIM:A001', '1d');
  let delayed = 0;
  await page.route('**/api/bars*', async (route) => {
    if (route.request().url().includes(encodeURIComponent('SIM:A001'))) {
      delayed++;
      await new Promise((r) => setTimeout(r, 200));
    }
    await route.continue();
  });
  try {
    // 打開：關掉同步、第一張拉回去看，換 15 分（A002 的 15 分拿過，馬上開始捲到最新），捲動中打開同步
    await first().locator('.kl-link').click();
    await page.waitForFunction(() => !document.querySelector('[data-panel="kline"] .kl-link[aria-pressed="true"]'));
    await dragBack(first(), 30);
    await chooseMode(first(), '15m');
    await shows(first(), 'SIM:A002', '15m', 3);
    await first().locator('.kl-link').click();
    await shows(second(), 'SIM:A001', '15m', 3);
    assert.ok(delayed > 0, '第二張的資料有經過延後');
    await page.waitForTimeout(800);
    await aligned();
    await bothLatest();
    // 關掉：同步開著換 60 分，第一張捲動中關掉同步
    await dragBack(first(), 30);
    await aligned();
    await chooseMode(first(), '60m');
    await shows(first(), 'SIM:A002', '60m', 3);
    await first().locator('.kl-link').click();
    await shows(second(), 'SIM:A001', '60m', 3);
    await page.waitForTimeout(800);
    await bothLatest();
    await first().locator('.kl-link').click();
  } finally {
    await page.unroute('**/api/bars*');
  }
  await first().locator('.kl-bar button[data-mode="1d+adj"]').click();
  await shows(first(), 'SIM:A002', '1d');
  await shows(second(), 'SIM:A001', '1d');
  await aligned();
  assert.deepEqual(errors, []);
});

test('日 K 拉回去看時加第二張、換股、關掉它，來回 6 次：每次都同一段日期（查核 R6-M2、R6-S2）', async () => {
  // 先關掉現在的第二張，剩第一張 A002 還原日
  const closeSecond = async () => {
    await page.locator('.layout-lock').click();
    const group = second().locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " dv-groupview ")][1]');
    await group.locator('.dv-default-tab-action').first().click();
    await page.locator('.layout-lock').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-panel="kline"]').length === 1);
  };
  await closeSecond();
  await shows(first(), 'SIM:A002', '1d', 3);
  await page.waitForTimeout(300);
  await dragBack(first(), 40);
  const to = await attr(first(), 'data-to-time');
  for (let i = 1; i <= 6; i++) {
    await addDesktopPanel(page, 'kline', 'A');
    await shows(second(), 'SIM:A002', '1d', 3);
    await page.waitForTimeout(600);
    await aligned();
    assert.equal(await attr(first(), 'data-to-time'), to, `第 ${i} 次加第二張：同一段日期`);
    // 第二張換成沒有停牌的 A003：對齊的時間多了 A002 沒有的日子
    await pickIn(second(), 'A003');
    await shows(second(), 'SIM:A003', '1d');
    await aligned();
    assert.equal(await attr(first(), 'data-to-time'), to, `第 ${i} 次換股：同一段日期`);
    await closeSecond();
    await page.waitForTimeout(300);
    assert.equal(await attr(first(), 'data-to-time'), to, `第 ${i} 次關掉第二張：剩下那張同一段日期`);
  }
  assert.deepEqual(errors, []);
});

test('到價提醒線兩張共用一份收起的清單：兩張不同檔各收一條，重新整理後都還收著；同一檔時點一張，另一張跟著（查核 M1，2026-12-17）', async (t) => {
  await addDesktopPanel(page, 'kline', 'A');
  await pickIn(second(), 'A003');
  await pick('A001');
  // 前一個測試拉回去看歷史：換週期兩張都捲到最新，現價標籤才在畫面上
  await chooseMode(first(), '5m');
  await shows(first(), 'SIM:A001', '5m');
  await shows(second(), 'SIM:A003', '5m');
  const dialog = page.locator('dialog.alert-editor');
  /** 在 k 那一張點現價標籤上面一點設一條提醒，回傳那一條的鈴鐺（最上面那一顆）。 */
  const addAlert = async (k: Locator) => {
    const n = await k.locator('.kl-alert-bell').count();
    await openAlertAboveLast(page, k);
    await dialog.locator('.ae-submit').click();
    // 還沒有裝置開通知時，存好後視窗留著說明，按鈕變「完成」（和 desktop-kline 的 DL-4-4 一樣）
    await dialog.locator('.ae-submit', { hasText: '完成' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(([el, c]) => el!.querySelectorAll('.kl-alert-bell').length > c, [await k.elementHandle(), n] as const);
  };
  const pressed = (k: Locator) => k.locator('.kl-alert-bell:not([hidden])').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-pressed')));
  t.after(() => server.resume());
  await server.pause();
  await addAlert(first());
  await addAlert(second());
  // 鈴鐺在下一個畫面才重畫：點完等那一張變成收起再往下
  await first().locator('.kl-alert-bell:not([hidden])').first().click();
  await first().locator('.kl-alert-bell[aria-pressed="false"]:not([hidden])').waitFor();
  await second().locator('.kl-alert-bell:not([hidden])').first().click();
  await second().locator('.kl-alert-bell[aria-pressed="false"]:not([hidden])').waitFor();
  assert.deepEqual(await pressed(first()), ['false']);
  assert.deepEqual(await pressed(second()), ['false']);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('istock.kl.hidden-lines') ?? '[]') as string[]);
  assert.equal(stored.length, 2, '兩條都記著（不會一張蓋掉另一張）');
  assert.equal(await page.evaluate(() => localStorage.getItem('istock.kl.shown-lines')), null, '和手機分開記');
  await page.reload();
  await shows(first(), 'SIM:A001', '5m');
  await shows(second(), 'SIM:A003', '5m');
  await first().locator('.kl-alert-bell:not([hidden])').first().waitFor();
  await second().locator('.kl-alert-bell:not([hidden])').first().waitFor();
  assert.deepEqual(await pressed(first()), ['false'], '重新整理後第一張還收著');
  assert.deepEqual(await pressed(second()), ['false'], '重新整理後第二張還收著');
  // 第一張也看 A003：點第二張的鈴鐺畫回來，第一張跟著畫
  await pick('A003');
  await shows(first(), 'SIM:A003', '5m');
  await first().locator('.kl-alert-bell:not([hidden])').first().waitFor();
  assert.deepEqual(await pressed(first()), ['false']);
  // 行情停住：沒有成交推來時，第一張只能靠共用清單的通知重畫（查核 R2-S1）
  await server.pause();
  try {
    await page.waitForTimeout(1000);
    await second().locator('.kl-alert-bell:not([hidden])').first().click();
    await page.waitForFunction(() => {
      const bs = [...document.querySelectorAll('[data-panel="kline"] .kl-alert-bell:not([hidden])')];
      return bs.length === 2 && bs.every((b) => b.getAttribute('aria-pressed') === 'true');
    }, undefined, { timeout: 5000 });
  } finally {
    await server.resume();
  }
  assert.deepEqual(errors, []);
});
