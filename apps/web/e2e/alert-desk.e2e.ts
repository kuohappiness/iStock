// 網頁 App 的端對端測試：電腦版、iPad 的到價提示（apps/web/src/alert-desk.ts、alert-sound.ts、alert-attention.ts；docs/plans/ui-design.md〈電腦版（談定的樣子）〉）。
// 第一則是真的觸發（模擬行情跳過去）；之後要連著好幾則，從 WebSocket 的中間塞進和伺服器一樣格式的 alert.event。
// 聲音不錄：數程式排了幾個音（一次提示音 12 個），合成出來的波形另外用 OfflineAudioContext 算。測試照順序跑。
// 跑法：pnpm build:web && pnpm e2e apps/web/e2e/alert-desk.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { devices } from 'playwright';
import type { Browser, BrowserContext, BrowserContextOptions, Page, WebSocketRoute } from 'playwright';
import type { AlertCondition, AlertEvent } from '@istock/sdk';
import { addToWatchlist, at, DAY, launchBrowser, pairedPage, startServer, symbols, triggerAlertOn } from './harness.ts';
import type { E2EServer } from './harness.ts';

const VIEW = { viewport: { width: 1536, height: 864 }, colorScheme: 'dark' as const, serviceWorkers: 'block' as const };
/** 一次提示音排幾個音：四聲，每一聲三個。 */
const CHIME = 12;

let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];
let socket: WebSocketRoute | undefined;
let nextId = 1_000_000;

/** 配對好、之後的 WebSocket 都從中間過（才塞得進提醒），並數排了幾個音。 */
async function open(options: BrowserContextOptions): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const opened = await pairedPage(browser, server, options);
  await opened.page.routeWebSocket(/\/ws$/, (ws) => { socket = ws; ws.connectToServer(); });
  await opened.page.addInitScript(() => {
    const w = window as unknown as { notes: number };
    w.notes = 0;
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (this: OscillatorNode, when?: number) { w.notes++; start.call(this, when); };
  });
  return opened;
}
const reload = async (p = page) => {
  const list = p.waitForResponse((r) => r.url().endsWith('/api/alerts')); // 清單到了之後推來的才會跳
  await p.reload();
  await (await list).finished();
  await p.locator('[data-panel="watchlist"] tbody tr').first().waitFor({ state: 'attached' });
  await p.locator('.pt-status[data-device="open"]').waitFor();
};
const push = (symbol: string, price: number, condition: AlertCondition = 'price.gte') => {
  const event: AlertEvent = { id: nextId++, alertId: crypto.randomUUID(), instrument: `SIM:${symbol}`, condition, value: price, level: price, tradingDay: DAY, kind: 'trigger',
    tradeTs: at('10:21:08'), price, recvTs: at('10:21:08'), late: 'no', via: 'trade', push: 'none', createdAt: at('10:21:08') };
  socket!.send(JSON.stringify({ type: 'alert.event', event }));
};
const cards = (p = page) => p.locator('.alert-toast-desk:visible');
/** 看得到幾張；只等 5 秒，30 秒後自己收起來的不會被當成關掉。 */
const count = (n: number, p = page) => p.waitForFunction((want) => [...document.querySelectorAll<HTMLElement>('.alert-toast-desk')].filter((e) => e.offsetParent !== null || e.getClientRects().length).length === want, n, { timeout: 5000 });
const names = (p = page) => cards(p).locator('.at-name').allTextContents();
const notes = (p = page) => p.evaluate(() => (window as unknown as { notes: number }).notes);
/** 剛跳出來的 0.35 秒不收點擊；提示音 3 秒內只響一次。 */
const settle = (ms = 400, p = page) => p.waitForTimeout(ms);

before(async () => {
  server = await startServer({ startAt: '09:20' });
  browser = await launchBrowser();
  ({ context, page, errors } = await open(VIEW));
  await addToWatchlist(page, symbols(6));
  await reload();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

test('真的觸發一則：上方中間跳出來、不蓋到股價與週期列、響一次；點 × 就關掉', async () => {
  await triggerAlertOn(page, server, 'SIM:A003');
  await cards().first().waitFor({ timeout: 15_000 });
  await settle();
  const box = (await cards().first().boundingBox())!;
  const right = async (sel: string) => { const b = (await page.locator(`[data-panel="kline"] ${sel}`).first().boundingBox())!; return b.x + b.width; };
  const left = async (sel: string) => (await page.locator(`[data-panel="kline"] ${sel}`).first().boundingBox())!.x;
  assert.ok(box.x >= await right('.kl-title > .kl-pct') && box.x + box.width <= await left('button:text-is("2分")'), `在漲跌幅和週期列中間（${JSON.stringify(box)}）`);
  assert.ok(box.y >= 0 && box.y + box.height <= 80, `貼著最上面、不壓到 K 棒（${JSON.stringify(box)}）`);
  assert.match(await cards().first().textContent() ?? '', /漲到.*觸發 · 現價 [\d.,]+/);
  assert.equal(await notes(), CHIME, '響一次');
  assert.equal(await page.locator('.ad-mute').isVisible(), false);
  assert.equal(await page.locator('.alert-toast').count(), 0, '手機的那一種不出現');
  while (await cards().count()) { await cards().first().locator('.at-close').click(); await settle(50); }
  assert.equal(await page.locator('.alert-desk').isVisible(), false);
});

test('連著五則：最新的在最上面、看得到三張、寫還有 2 則；關一張補一張，「全部關閉」一次關完；3 秒內只響一次', async () => {
  await settle(3000);
  const before = await notes();
  for (const s of ['A001', 'A002', 'A003', 'A004', 'A005']) push(s, 10_000);
  await count(3);
  assert.deepEqual(await names(), ['模擬五號', '模擬四號', '模擬三號']);
  assert.equal(await page.locator('.ad-more').textContent(), '還有 2 則');
  assert.equal(await notes(), before + CHIME, '五則只響一次');
  await settle();
  await cards().first().locator('.at-close').click();
  assert.equal(await cards().count(), 3, '補上一張');
  assert.match((await cards().first().textContent()) ?? '', /模擬四號/);
  assert.equal(await page.locator('.ad-more').textContent(), '還有 1 則');
  await page.locator('.ad-close-all').click();
  await count(0);
});

test('正要點 × 時新的擠進來：剛跳出來的那一張不會被關掉', async () => {
  push('A001', 10_000);
  await count(1);
  await settle();
  const x = (await cards().first().locator('.at-close').boundingBox())!;
  await page.mouse.move(x.x + x.width / 2, x.y + x.height / 2);
  push('A002', 10_000);
  await count(2);
  await page.mouse.click(x.x + x.width / 2, x.y + x.height / 2);
  assert.equal(await cards().count(), 2, '太快的點擊不算');
  await settle();
  await page.mouse.click(x.x + x.width / 2, x.y + x.height / 2);
  assert.match((await cards().first().textContent()) ?? '', /模擬一號/);
  await page.keyboard.press('Escape');
  await count(0);
});

test('Esc：先收開著的選單、搜尋，再按一次才全部關閉提示；在框裡打字時不關', async () => {
  push('A001', 10_000);
  push('A002', 10_000);
  await count(2);
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A004"]').click({ button: 'right' });
  await page.locator('.wl-menu').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('.wl-menu').waitFor({ state: 'hidden' });
  assert.equal(await cards().count(), 2, '這一下只收右鍵選單');
  await page.locator('[data-panel="kline"] .kl-dots').click();
  await page.keyboard.press('Escape');
  assert.equal(await cards().count(), 2, '這一下只收 K 線的「⋯」');
  await page.keyboard.press('Control+k');
  await page.locator('dialog.palette[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog.palette[open]').waitFor({ state: 'detached' });
  assert.equal(await cards().count(), 2, '這一下只收搜尋');
  await page.keyboard.press('Escape');
  await count(0);
});

test('人不在這個視窗：標題換成那一則，回來就換回去；提示一直留著，動了滑鼠才開始算 30 秒', async () => {
  await page.clock.install();
  await reload();
  await page.evaluate(() => {
    const w = window as unknown as { away: boolean };
    w.away = true;
    document.hasFocus = () => !w.away;
  });
  push('A001', 10_000);
  await count(1);
  assert.match(await page.title(), /^🔔 .*漲到 100/);
  await page.clock.runFor(1000);
  assert.equal(await page.title(), 'iStock', '一秒換一次');
  await page.clock.runFor(120_000);
  assert.equal(await cards().count(), 1, '兩分鐘沒人動，還在');
  await page.evaluate(() => { (window as unknown as { away: boolean }).away = false; window.dispatchEvent(new Event('focus')); });
  assert.equal(await page.title(), 'iStock');
  await page.mouse.move(700, 500);
  await page.clock.runFor(29_000);
  assert.equal(await cards().count(), 1);
  await page.clock.runFor(1500);
  assert.equal(await cards().count(), 0, '動了滑鼠 30 秒後自己收');
  await page.clock.resume();
});

test('設定頁關掉提示音就不響、提示照樣跳；「試聽」照樣響；重新整理後記得', async () => {
  await reload();
  await page.locator('.topbar .settings-open').click();
  const box = page.getByTestId('alert-sound');
  assert.equal(await box.isChecked(), true, '預設開');
  await box.uncheck();
  const before = await notes();
  push('A001', 10_000);
  await count(1);
  await settle(700);
  assert.equal(await notes(), before, '關著不響');
  await page.getByTestId('alert-sound-test').click();
  await page.waitForFunction((n) => (window as unknown as { notes: number }).notes === n, before + CHIME);
  await reload();
  assert.equal(await box.isChecked(), false);
  await box.check();
  await page.locator('.topbar .brand').click();
});

test('瀏覽器不准出聲（還沒點過頁面）：提示寫出來；點了頁面那行字就不見，下一則照樣響', async () => {
  await page.addInitScript(() => {
    // 照瀏覽器的規則：使用者點過之前 resume() 一直等著
    const real = AudioContext.prototype.resume;
    let touched = false;
    const waiting: (() => void)[] = [];
    Object.defineProperty(AudioContext.prototype, 'state', { get(this: { fake?: string }) { return this.fake ?? 'suspended'; } });
    AudioContext.prototype.resume = async function (this: AudioContext & { fake?: string }) {
      if (!touched) await new Promise<void>((r) => waiting.push(r));
      await real.call(this);
      this.fake = 'running';
    };
    const suspend = AudioContext.prototype.suspend;
    AudioContext.prototype.suspend = async function (this: AudioContext & { fake?: string }) { await suspend.call(this); this.fake = 'suspended'; };
    window.addEventListener('pointerdown', () => { touched = true; for (const r of waiting.splice(0)) r(); }, true);
  });
  await reload();
  push('A001', 10_000);
  await count(1);
  await page.locator('.ad-mute').waitFor({ state: 'visible' });
  assert.equal(await notes(), 0);
  await page.locator('.topbar').click({ position: { x: 300, y: 20 } });
  await page.locator('.ad-mute').waitFor({ state: 'hidden' });
  push('A002', 10_000);
  await count(2);
  await page.waitForFunction((n) => (window as unknown as { notes: number }).notes === n, CHIME);
  assert.deepEqual(errors, []);
});

test('提示音的波形：聽得到、不破音、1.9 秒內收完', async () => {
  const code = stripTypeScriptTypes(readFileSync(new URL('../src/alert-sound.ts', import.meta.url), 'utf8')).replace(/^export /gm, '');
  const blank = await browser.newPage();
  const { peak, tail } = await blank.evaluate(async (src) => {
    const { scheduleChime, CHIME_SECONDS } = new Function(`${src}; return { scheduleChime, CHIME_SECONDS };`)() as { scheduleChime(c: BaseAudioContext, at: number): void; CHIME_SECONDS: number };
    const ctx = new OfflineAudioContext(1, 44_100 * 3, 44_100);
    scheduleChime(ctx, 0);
    const data = (await ctx.startRendering()).getChannelData(0);
    const top = (from: number, to: number) => { let m = 0; for (let i = from; i < to; i++) m = Math.max(m, Math.abs(data[i]!)); return m; };
    return { peak: top(0, data.length), tail: top(Math.round(CHIME_SECONDS * 44_100), data.length) };
  }, code);
  await blank.close();
  assert.ok(peak > 0.3 && peak < 1, `最大聲 ${peak}`);
  assert.equal(tail, 0);
});

test('iPad：同一種提示，手指左右滑掉也行，× 夠大', async () => {
  const { deviceScaleFactor: _scale, viewport: _view, defaultBrowserType: _type, ...ipad } = devices['iPad Pro 11 landscape'];
  const pad = await open({ ...ipad, viewport: { width: 1180, height: 820 }, colorScheme: 'dark', serviceWorkers: 'block' });
  try {
    const p = pad.page;
    await reload(p);
    push('A001', 10_000);
    push('A002', 10_000, 'price.lte');
    await count(2, p);
    await settle(400, p);
    const x = (await cards(p).first().locator('.at-close').boundingBox())!;
    assert.ok(x.width >= 44 && x.height >= 44, `× ${x.width}×${x.height}`);
    const box = (await cards(p).first().boundingBox())!;
    const cdp = await pad.context.newCDPSession(p);
    const y = box.y + box.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 60, y }] });
    for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + 60 + i * 20, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await count(1, p);
    assert.match((await cards(p).first().textContent()) ?? '', /模擬一號/);
    await settle(400, p); // 送得太快的滑動之後，Chromium 會吃掉馬上接著的那一下
    await cards(p).first().locator('.at-close').tap();
    await count(0, p);
    assert.deepEqual(pad.errors, []);
  } finally {
    await pad.context.close();
  }
});
