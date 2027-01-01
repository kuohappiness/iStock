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
    const Real = window.AudioContext;
    window.AudioContext = class extends Real { constructor() { super(); (window as unknown as { audio: AudioContext }).audio = this; } };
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
const audioState = (p = page) => p.evaluate(() => (window as unknown as { audio?: AudioContext }).audio?.state);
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

test('正要點 × 時新的擠進來：不管點到哪一張都不關；等一下再點才算', async () => {
  push('A001', 10_000);
  push('A002', 10_000);
  await count(2);
  await settle();
  // 游標放在一號（下面那一張）的 × 上，三號擠進來之後那裡變成二號
  const x = (await cards().nth(1).locator('.at-close').boundingBox())!;
  await page.mouse.move(x.x + x.width / 2, x.y + x.height / 2);
  push('A003', 10_000);
  await count(3);
  await page.mouse.click(x.x + x.width / 2, x.y + x.height / 2);
  assert.deepEqual(await names(), ['模擬三號', '模擬二號', '模擬一號'], '太快的點擊不算');
  await settle();
  await page.mouse.click(x.x + x.width / 2, x.y + x.height / 2);
  assert.deepEqual(await names(), ['模擬三號', '模擬一號']);
  await page.keyboard.press('Escape');
  await count(0);
});

test('Esc：先收開著的選單、搜尋，再按一次才全部關閉提示；在框裡打字時不關；焦點在拉桿、有別的東西展開著都關得掉', async () => {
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
  // 選了兩檔：第一下取消選取
  const row = (id: string) => page.locator(`[data-panel="watchlist"] tr[data-instrument="SIM:${id}"]`);
  await row('A004').click({ modifiers: ['Control'] });
  await row('A005').click({ modifiers: ['Control'] });
  await page.keyboard.press('Escape');
  assert.equal(await cards().count(), 2, '這一下只取消選取');
  // 在框裡打字（自選股「新增個股」）
  await page.evaluate(() => { const i = document.createElement('input'); i.id = 'typing'; document.body.append(i); i.focus(); });
  await page.keyboard.press('Escape');
  assert.equal(await cards().count(), 2, '打字時不關');
  await page.evaluate(() => { const i = document.querySelector<HTMLInputElement>('#typing')!; i.type = 'range'; i.focus(); });
  await page.keyboard.press('Escape');
  await count(0);
  await page.evaluate(() => {
    document.querySelector('#typing')!.remove();
    // 展開著、但不收 Esc 的東西（畫線工具列的「⋯」這種）不會讓提示一直關不掉
    const b = document.createElement('button');
    b.id = 'stuck';
    b.textContent = '展開';
    b.setAttribute('aria-expanded', 'true');
    document.body.append(b);
  });
  push('A001', 10_000);
  await count(1);
  await page.keyboard.press('Escape');
  await count(0);
  await page.evaluate(() => document.querySelector('#stuck')!.remove());
});

test('點 × 不搶焦點：原本在哪裡，關掉之後接著用', async () => {
  push('A001', 10_000);
  await count(1);
  await settle();
  await page.locator('[data-panel="watchlist"] tr[data-instrument="SIM:A002"]').click();
  const focus = () => page.evaluate(() => document.activeElement?.className);
  const was = await focus();
  await cards().first().locator('.at-close').click();
  await count(0);
  assert.equal(await focus(), was);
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
  // 被擠到第四張的不算時間，補上來才開始算；開著搜尋時也不算
  await settle(3000);
  for (const id of ['A001', 'A002', 'A003', 'A004']) push(id, 10_000);
  await count(3);
  await page.mouse.move(720, 520);
  await page.clock.runFor(20_000);
  push('A005', 10_000); // 二號被擠下去
  await count(3);
  // 到時間收掉、別張補上來的那一刻正好點到「×」：不算
  await page.evaluate(() => {
    const root = document.querySelector('.alert-desk')!;
    new MutationObserver((list) => {
      if (list.some((m) => m.removedNodes.length)) for (const b of root.querySelectorAll<HTMLElement>('.at-close')) b.click();
    }).observe(root, { childList: true });
  });
  await page.clock.runFor(10_500);
  assert.deepEqual(await names(), ['模擬五號', '模擬二號', '模擬一號'], '三號、四號到時間收掉，補上來的還在');
  await page.keyboard.press('Control+k');
  await page.locator('dialog.palette[open]').waitFor();
  await page.keyboard.type('A00');
  await page.clock.runFor(40_000);
  assert.equal(await page.locator('.alert-toast-desk').count(), 3, '搜尋蓋著時不算');
  await page.keyboard.press('Escape');
  await page.mouse.move(740, 540);
  await page.clock.runFor(30_500);
  await count(0);
  await page.clock.resume();
});

test('視窗在背景時斷線：一分多鐘後自己重連', async () => {
  await reload();
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }));
  const old = socket!;
  await old.close();
  await page.clock.runFor(50_000);
  assert.equal(socket, old, '還沒到一分鐘');
  await page.clock.runFor(45_000);
  for (let i = 0; i < 50 && socket === old; i++) await settle(100);
  assert.notEqual(socket, old);
  await page.locator('.pt-status[data-device="open"]').waitFor({ state: 'attached' });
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

/** 換成照著規則走的假音效：點過頁面才准、打開要多久（毫秒）。 */
const fakeAudio = (p: Page, needTouch: boolean, delay: number) => p.addInitScript(([touch, ms]) => {
  type Fake = AudioContext & { fake?: string };
  const proto = window.AudioContext.prototype;
  const base = Object.getPrototypeOf(proto) as AudioContext;
  let touched = !touch;
  // 之後又被擋住（例如被電話中斷）：block(true) 是第一次 resume() 永遠不回來，再叫一次才行
  let hang = false;
  (window as unknown as { block(lost: boolean): void }).block = (lost) => { touched = false; hang = lost; };
  const waiting: (() => void)[] = [];
  Object.defineProperty(proto, 'state', { configurable: true, get(this: Fake) { return this.fake ?? 'suspended'; } });
  proto.resume = async function (this: Fake) {
    if (!touched) { const lost = hang; hang = false; await new Promise<void>((r) => { if (!lost) waiting.push(r); }); }
    await new Promise((r) => setTimeout(r, ms as number));
    await base.resume.call(this);
    this.fake = 'running';
  };
  proto.suspend = async function (this: Fake) { await base.suspend.call(this); this.fake = 'suspended'; };
  window.addEventListener('pointerdown', () => { touched = true; for (const r of waiting.splice(0)) r(); }, true);
}, [needTouch, delay] as const);

test('瀏覽器不准出聲（還沒點過頁面）：提示寫出來；馬上點頁面就補響、那行字不見，響完停住音效', async () => {
  const { context: c, page: q, errors: e } = await open(VIEW);
  try {
    await fakeAudio(q, true, 0);
    await reload(q);
    push('A001', 10_000);
    await count(1, q);
    await q.locator('.ad-mute').waitFor({ state: 'visible' });
    assert.equal(await notes(q), 0);
    await q.locator('.topbar').click({ position: { x: 300, y: 20 } });
    await q.locator('.ad-mute').waitFor({ state: 'hidden' });
    assert.equal(await notes(q), CHIME, '補響一次');
    assert.equal(await audioState(q), 'running');
    await settle(3100, q);
    assert.equal(await audioState(q), 'suspended', '響完停住');
    push('A002', 10_000);
    await count(2, q);
    await q.waitForFunction((n) => (window as unknown as { notes: number }).notes === n, CHIME * 2);
    // 點過之後又被擋住：再點一下照樣補響、那行字收掉；前一次 resume() 一直不回來也一樣
    for (const [i, lost] of [false, true].entries()) {
      await settle(3100, q);
      await q.evaluate((l) => (window as unknown as { block(lost: boolean): void }).block(l), lost);
      push('A004', 10_000);
      await q.locator('.ad-mute').waitFor({ state: 'visible' });
      await q.locator('.topbar').click({ position: { x: 300, y: 20 } });
      await q.locator('.ad-mute').waitFor({ state: 'hidden' });
      assert.equal(await notes(q), CHIME * (3 + i));
    }
    // 隔太久才點：不補響
    await reload(q);
    push('A003', 10_000);
    await q.locator('.ad-mute').waitFor({ state: 'visible' });
    await settle(5200, q);
    await q.locator('.topbar').click({ position: { x: 300, y: 20 } });
    await q.locator('.ad-mute').waitFor({ state: 'hidden' });
    await settle(200, q);
    assert.equal(await notes(q), 0);
    assert.equal(await audioState(q), 'suspended');
    assert.deepEqual(e, []);
  } finally {
    await c.close();
  }
});

test('音效裝置醒得慢（0.8 秒）：晚一點照樣響，不會漏掉，也不會留著那行字', async () => {
  const { context: c, page: q } = await open(VIEW);
  try {
    await fakeAudio(q, false, 800);
    await reload(q);
    push('A001', 10_000);
    await q.waitForFunction((n) => (window as unknown as { notes: number }).notes === n, CHIME, { timeout: 5000 });
    await q.locator('.ad-mute').waitFor({ state: 'hidden' });
    await settle(2600, q);
    assert.equal(await audioState(q), 'suspended');
  } finally {
    await c.close();
  }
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

test('1280 寬：壓成一行放在頂端一行裡，不蓋到 K 線的股價；股名長也看得到現價', async () => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await reload();
  push('A001', 10_000);
  await count(1);
  await settle();
  const card = (await cards().first().boundingBox())!;
  const price = (await page.locator('[data-panel="kline"] .kl-title > .kl-last').boundingBox())!;
  assert.ok(card.y >= 0 && card.y + card.height <= price.y, `${JSON.stringify(card)}，股價 ${JSON.stringify(price)}`);
  // 股名很長、字又放大：先縮時間與股名，條件與現價整個看得到
  await cards().first().locator('.at-name').evaluate((e) => { e.textContent = '很長很長的股名正2'; });
  await page.evaluate(() => { for (const [k, v] of [['--fs-lg', '23px'], ['--fs-base', '17px']]) document.documentElement.style.setProperty(k!, v!); });
  for (const width of [1280, 1024, 720]) {
    await page.setViewportSize({ width, height: 720 });
    const view = (await cards().first().locator('.at-view').boundingBox())!;
    for (const sel of ['.at-cond', '.at-now']) {
      const b = (await cards().first().locator(sel).boundingBox())!;
      const cut = await cards().first().locator(sel).evaluate((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== 'visible');
      assert.ok(b.x + b.width <= view.x && !cut, `${width} 寬 ${sel}：${JSON.stringify(b)}，查看 ${JSON.stringify(view)}`);
    }
  }
  await page.keyboard.press('Escape');
  await count(0);
  assert.deepEqual(errors, []);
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
    const price = (await p.locator('[data-panel="kline"] .kl-title > .kl-last').boundingBox())!;
    const top = (await cards(p).first().boundingBox())!;
    assert.ok(top.y + top.height <= price.y, `不蓋到股價（${JSON.stringify(top)}，${JSON.stringify(price)}）`);
    const box = (await cards(p).first().boundingBox())!;
    const cdp = await pad.context.newCDPSession(p);
    const y = box.y + box.height / 2;
    // CI 偶爾在這裡等不到剩一張，原因還沒找到（backlog 技術債）：失敗時印出收到的指標事件、每張的位置與張數。
    await p.evaluate(() => {
      const seen: string[] = (window as unknown as { swipe: string[] }).swipe = [];
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) document.addEventListener(type, (e) => { seen.push(`${Math.round(e.timeStamp)} ${type} ${e.pointerType} ${Math.round(e.clientX)},${Math.round(e.clientY)} ${(e.target as Element).className}`); }, true);
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 60, y }] });
    for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + 60 + i * 20, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await count(1, p).catch(async (e: unknown) => {
      const state = await p.evaluate(() => ({ now: Math.round(performance.now()), events: (window as unknown as { swipe: string[] }).swipe, cards: [...document.querySelectorAll('.alert-toast-desk')].map((c) => { const b = c.getBoundingClientRect(); return [b.x, b.y, b.width, b.height].map(Math.round).join(','); }) }));
      throw new Error(`滑掉之後沒有剩一張；手指從 ${Math.round(box.x + 60)},${Math.round(y)} 開始：${JSON.stringify(state)}`, { cause: e });
    });
    assert.match((await cards(p).first().textContent()) ?? '', /模擬一號/);
    await settle(400, p); // 送得太快的滑動之後，Chromium 會吃掉馬上接著的那一下
    await cards(p).first().locator('.at-close').tap();
    await count(0, p);
    assert.deepEqual(pad.errors, []);
  } finally {
    await pad.context.close();
  }
});
