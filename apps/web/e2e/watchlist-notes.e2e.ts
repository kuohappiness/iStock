// 網頁 App 的端對端測試：自選股第 4 段（docs/tasks/watchlist-editing.md）的備註與群組摘要，WL-4-1、WL-4-2、WL-4-4 的畫面那一半。
// 一台電腦、一台手機（iPhone 尺寸）連同一台伺服器。模擬行情的代號（A001⋯）與股名、備註的字都是虛構的。
// 測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && node --test apps/web/e2e/watchlist-notes.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addDesktopPanel, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let phone: { context: BrowserContext; page: Page; errors: string[] };
let desk: { context: BrowserContext; page: Page; errors: string[] };
/** 手機現在收不收得到伺服器推的自選股變動、自己送的指令的回覆（扣住的話，做出「推播還沒到」「回覆晚到」）。 */
let phoneHears = true;
let phoneHoldsResults = false;
const held: string[] = [];
let release: (() => void) | undefined;
/** 手機現在這條 WebSocket（關掉它就是斷線，App 會自己重新連上）。 */
let closeWs: (() => void) | undefined;
/** 下一次 GET /api/watchlist：先向伺服器拿好，回應扣住，等 releaseList 才交給手機（做出「斷線前送出的回應晚到」）。 */
let holdList = false;
let heldList = false;
let releaseList: (() => void) | undefined;
/** 被扣住的那一個清單請求（等它結束時認這一筆，不認同網址的其他請求）。 */
let heldRequest: import('playwright').Request | undefined;
/** 自編、一看就知道是測試的字：之後在伺服器的輸出裡找。 */
const NOTE = '端對端測試的備註甲乙';

/**
 * 用頁面自己的連線（帶配對的 cookie）另外開一條 WebSocket 送自選股的指令；回每個指令的結果。
 * 只從電腦那一頁送：手機那一頁的 WebSocket 都經過下面的轉手，另外開的一條會把 release、closeWs 換成它的。
 */
async function commands(page: Page, list: Record<string, unknown>[]): Promise<{ ok: boolean; code?: string }[]> {
  return page.evaluate(async (cmds) => {
    const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const out: { ok: boolean; code?: string }[] = [];
    for (const [i, command] of cmds.entries()) {
      const opId = `e2e-${Date.now()}-${i}`;
      const done = new Promise<{ ok: boolean; code?: string }>((resolve) => {
        ws.addEventListener('message', function on(e) {
          const m = JSON.parse(String(e.data)) as { type: string; opId?: string; result?: { ok: boolean; code?: string } };
          if (m.type === 'watchlist.result' && m.opId === opId) { ws.removeEventListener('message', on); resolve(m.result!); }
        });
      });
      ws.send(JSON.stringify({ type: 'watchlist.command', opId, command }));
      out.push(await done);
    }
    ws.close();
    return out;
  }, list);
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const IDS = symbols(6).map((s) => `SIM:${s}`);

before(async () => {
  server = await startServer({ instruments: 40, startAt: '10:00' });
  browser = await launchBrowser();
  desk = await pairedPage(browser, server, DESKTOP);
  // 電腦的報價面板不在預設版面（docs/tasks/desktop-layout.md 第 1 段）：在編輯版面加進來
  await addDesktopPanel(desk.page, 'quote');
  const list: Record<string, unknown>[] = [{ op: 'createGroup', groupId: 'g1', name: '第一組' }, { op: 'createGroup', groupId: 'g2', name: '第二組' }];
  for (const instrument of IDS) list.push({ op: 'add', groupId: 'g1', instrument });
  for (const instrument of symbols(3, 11).map((s) => `SIM:${s}`)) list.push({ op: 'add', groupId: 'g2', instrument });
  assert.ok((await commands(desk.page, list)).every((r) => r.ok));
  await desk.page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A006"]', { timeout: 15_000 });
  phone = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block' });
  await phone.page.routeWebSocket('**/ws', (ws) => {
    const upstream = ws.connectToServer();
    upstream.onMessage((m) => {
      if (typeof m === 'string' && ((m.includes('"watchlist.change"') && !phoneHears) || (m.includes('"watchlist.result"') && phoneHoldsResults))) { held.push(m); return; }
      ws.send(m);
    });
    ws.onMessage((m) => upstream.send(m));
    release = () => { for (const m of held.splice(0)) ws.send(m); };
    closeWs = () => { void ws.close(); };
  });
  await phone.page.route('**/api/watchlist', async (route) => {
    if (!holdList) { await route.continue(); return; }
    holdList = false;
    const response = await route.fetch();
    heldRequest = route.request();
    heldList = true;
    await new Promise<void>((resolve) => { releaseList = resolve; });
    await route.fulfill({ response });
  });
  await phone.page.reload();
  await phone.page.waitForSelector('.phone-list [data-panel="watchlist"] tr[data-instrument="SIM:A006"]', { timeout: 15_000 });
});
after(async () => {
  await phone?.context.close();
  await desk?.context.close();
  await browser?.close();
  await server?.dispose();
});

const pwl = () => phone.page.locator('.phone-list [data-panel="watchlist"]');
const dwl = () => desk.page.locator('[data-panel="watchlist"][data-link="A"]');
const phoneMark = (id: string) => pwl().locator(`tr[data-instrument="${id}"] .wl-note-mark`);
const markLabel = async (id: string) => ((await phoneMark(id).isHidden()) ? '' : (await phoneMark(id).getAttribute('aria-label')) ?? '');

test('WL-4-1 電腦用右鍵寫備註：手機那一列股名旁邊出現小記號（全文在標籤裡）；從群組移除再加回來，記號還在', async () => {
  const editor = desk.page.locator('dialog.wl-note-editor[open]');
  await dwl().locator('tr[data-instrument="SIM:A002"] td.wl-name').click({ button: 'right' });
  await desk.page.locator('.wl-menu .wl-menu-note').click();
  await editor.waitFor({ state: 'visible' });
  assert.match((await editor.locator('.wl-picker-title').textContent()) ?? '', /A002 的備註$/);
  assert.equal(await editor.locator('.wl-note-count').textContent(), '0 / 100');
  await editor.locator('textarea').fill(NOTE);
  assert.equal(await editor.locator('.wl-note-count').textContent(), `${NOTE.length} / 100`);
  await editor.locator('.wl-note-save').click();
  await editor.waitFor({ state: 'hidden' });
  // 電腦自己那一列也有記號
  await until(() => dwl().locator('tr[data-instrument="SIM:A002"] .wl-note-mark').getAttribute('title'), (v) => v === `備註：${NOTE}`, '電腦那一列的記號');
  // 手機：只有 A002 有記號
  await until(() => markLabel('SIM:A002'), (v) => v === `備註：${NOTE}`, '手機那一列的記號');
  for (const id of IDS.filter((x) => x !== 'SIM:A002')) assert.equal(await phoneMark(id).isHidden(), true, id);
  // 從群組移除再加回來（另一條連線送）：備註跟著股票走
  assert.ok((await commands(desk.page, [{ op: 'remove', groupId: 'g1', instrument: 'SIM:A002' }]))[0]!.ok);
  await pwl().locator('tr[data-instrument="SIM:A002"]').waitFor({ state: 'detached' });
  assert.ok((await commands(desk.page, [{ op: 'add', groupId: 'g1', instrument: 'SIM:A002' }]))[0]!.ok);
  await until(() => markLabel('SIM:A002'), (v) => v === `備註：${NOTE}`, '加回來之後的記號');
  // 再打開編輯框：是同一句
  await dwl().locator('tr[data-instrument="SIM:A002"] td.wl-name').click({ button: 'right' });
  await desk.page.locator('.wl-menu .wl-menu-note').click();
  assert.equal(await editor.locator('textarea').inputValue(), NOTE);
  await editor.locator('.wl-note-cancel').click();
  await editor.waitFor({ state: 'hidden' });
});

test('WL-4-1 個股頁的價格框右邊寫著完整的一句（手機，草稿 P09）；沒寫過的不出現，按標題列的備註按鈕寫；點了打開編輯框，改了那一行跟著變；電腦的報價面板也有', async () => {
  const p = phone.page;
  const line = p.locator('.phone-stock [data-panel="quote"] .wl-note-line');
  await pwl().locator('tr[data-instrument="SIM:A002"] .wl-c-name').tap();
  await p.waitForFunction(() => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === 'A002');
  await p.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
  await until(() => line.textContent(), (v) => v === NOTE, '個股頁價格右邊的全文');
  // 在價格框的右邊、上下和價格框對齊（一樣高）
  const box = (await line.boundingBox())!;
  const price = (await p.locator('.phone-stock .qt-last').boundingBox())!;
  assert.ok(box.x >= price.x + price.width && Math.abs(box.y - price.y) <= 1 && Math.abs(box.height - price.height) <= 1, `位置：${JSON.stringify({ box, price })}`);
  // 點了打開編輯框，改一句
  await line.tap();
  const editor = p.locator('dialog.wl-note-editor[open]');
  await editor.waitFor({ state: 'visible' });
  assert.equal(await editor.locator('textarea').inputValue(), NOTE);
  await editor.locator('textarea').fill('個股頁改的');
  await editor.locator('.wl-note-save').tap();
  await editor.waitFor({ state: 'hidden' });
  await until(() => line.textContent(), (v) => v === '個股頁改的', '改了之後那一行');
  // 電腦：報價面板換到 A002 也看得到（換股票用點自選股那一列）
  await dwl().locator('tr[data-instrument="SIM:A002"] td.wl-name').click();
  const deskLine = desk.page.locator('[data-panel="quote"] .wl-note-line');
  await until(() => deskLine.first().textContent(), (v) => v === '個股頁改的', '電腦報價面板的那一行');
  // 有備註時，標題列的按鈕是開關：收起來有小圓點，再點一下打開
  const memo = p.locator('.phone-stock .wl-nt').first();
  assert.equal(await memo.evaluate((e) => getComputedStyle(e).backgroundColor), 'rgba(0, 0, 0, 0)', '不加底色');
  await memo.tap();
  await line.waitFor({ state: 'hidden' });
  assert.equal(await memo.locator('.wl-nt-dot').isVisible(), true);
  await memo.tap();
  await line.waitFor();
  // 換到沒寫過的一檔：不出現，按鈕打開編輯框；備註收著時寫了新的也會打開來
  await memo.tap();
  await line.waitFor({ state: 'hidden' });
  await p.locator('.phone-back').tap();
  await pwl().locator('tr[data-instrument="SIM:A001"] .wl-c-name').tap();
  await p.waitForFunction(() => document.querySelector('.phone-stock [data-panel="quote"] .qt-symbol')?.textContent === 'A001');
  await line.waitFor({ state: 'hidden' });
  assert.deepEqual([await memo.getAttribute('aria-label'), await memo.getAttribute('aria-pressed')], ['寫備註', null]);
  await memo.tap();
  await editor.waitFor({ state: 'visible' });
  await editor.locator('textarea').fill('按鈕寫的');
  await editor.locator('.wl-note-save').tap();
  await until(() => line.textContent(), (v) => v === '按鈕寫的', '寫好就出現在價格右邊');
  await line.waitFor();
  assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A001', note: '' }]))[0]!.ok);
  await line.waitFor({ state: 'hidden' });
  // 放回原來那一句，後面的測試照舊
  assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A002', note: NOTE }]))[0]!.ok);
  await p.locator('.phone-back').tap();
  await p.waitForFunction(() => document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
  assert.deepEqual([...desk.errors, ...phone.errors], []);
});

test('WL-4-2 手機長按寫備註：101 個字「完成」按不下去、寫出原因；改回 100 個字存得進去；清空再按完成就刪掉；伺服器的輸出沒有備註的字', async () => {
  const p = phone.page;
  const row = pwl().locator('tr[data-instrument="SIM:A003"]');
  const box = (await row.boundingBox())!;
  const pos = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  // 手指按住 0.6 秒（iPhone 的長按不送 contextmenu）
  await row.evaluate((tr, at) => {
    tr.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 9, button: 0, clientX: at.x, clientY: at.y, isPrimary: true }));
  }, pos);
  await p.waitForTimeout(600);
  await p.locator('.wl-menu').waitFor({ state: 'visible' });
  await row.evaluate((tr, at) => {
    tr.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 9, button: 0, clientX: at.x, clientY: at.y, isPrimary: true }));
  }, pos);
  await p.locator('.wl-menu .wl-menu-note').tap();
  const editor = p.locator('dialog.wl-note-editor[open]');
  await editor.waitFor({ state: 'visible' });
  const over = '長'.repeat(101);
  await editor.locator('textarea').fill(over);
  assert.equal(await editor.locator('.wl-note-count').textContent(), '101 / 100');
  assert.equal(await editor.locator('.wl-note-count').evaluate((el) => el.classList.contains('over')), true);
  assert.equal(await editor.locator('.wl-note-save').isDisabled(), true, '「完成」按不下去');
  assert.equal(await editor.locator('.wl-note-status').textContent(), '最多 100 個字，多了 1 個字');
  // Enter 也不會送出
  await editor.locator('textarea').press('Enter');
  assert.equal(await editor.isVisible(), true);
  await editor.locator('textarea').fill('長'.repeat(100));
  assert.equal(await editor.locator('.wl-note-save').isDisabled(), false);
  await editor.locator('.wl-note-save').tap();
  await editor.waitFor({ state: 'hidden' });
  await until(() => markLabel('SIM:A003'), (v) => v === `備註：${'長'.repeat(100)}`, '100 個字的備註');
  // 伺服器也擋：直接送 101 個字
  assert.deepEqual((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A003', note: over }]))[0], { ok: false, code: 'noteTooLong' });
  // 清空再按完成：刪掉
  await row.evaluate((tr, at) => {
    tr.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 10, button: 0, clientX: at.x, clientY: at.y, isPrimary: true }));
  }, pos);
  await p.waitForTimeout(600);
  await row.evaluate((tr, at) => {
    tr.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 10, button: 0, clientX: at.x, clientY: at.y, isPrimary: true }));
  }, pos);
  await p.locator('.wl-menu .wl-menu-note').tap();
  await editor.locator('textarea').fill('');
  assert.equal(await editor.locator('.wl-note-status').textContent(), '按完成會刪掉這則備註');
  await editor.locator('.wl-note-save').tap();
  await editor.waitFor({ state: 'hidden' });
  await until(() => markLabel('SIM:A003'), (v) => v === '', '刪掉之後沒有記號');
  assert.equal(await phoneMark('SIM:A003').isHidden(), true);
  // 伺服器的輸出（標準輸出就是 log 的每一行）沒有備註的字
  const output = server.output();
  assert.ok(output.includes('"watchlist.rejected"'), '被擋的有記（只記代碼）');
  assert.ok(!output.includes(NOTE) && !output.includes('長長長'), '伺服器的輸出沒有備註的字');
  assert.deepEqual([...desk.errors, ...phone.errors], []);
});

/** 手機長按一列（0.6 秒）打開選單，點「備註…」。 */
async function phoneNoteEditor(id: string): Promise<void> {
  const p = phone.page;
  const row = pwl().locator(`tr[data-instrument="${id}"]`);
  const box = (await row.boundingBox())!;
  const pos = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await row.evaluate((tr, at) => {
    tr.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 21, button: 0, clientX: at.x, clientY: at.y, isPrimary: true }));
  }, pos);
  await p.waitForTimeout(600);
  await p.locator('.wl-menu').waitFor({ state: 'visible' });
  await row.evaluate((tr, at) => {
    tr.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 21, button: 0, clientX: at.x, clientY: at.y, isPrimary: true }));
  }, pos);
  await p.locator('.wl-menu .wl-menu-note').tap();
  await p.locator('dialog.wl-note-editor[open]').waitFor({ state: 'visible' });
}

const serverNote = (page: Page, id: string) => page.evaluate(async (x) => {
  const res = await fetch('/api/watchlist', { cache: 'no-store' });
  return ((await res.json()) as { notes?: Record<string, string> }).notes?.[x];
}, id);

test('手上的備註是舊的（另一台剛改、推播還沒到）時按完成：照樣送到伺服器，存的是這台確認的那一句（獨立查核第 1 輪 1）', async () => {
  assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A004', note: '甲' }]))[0]!.ok);
  await until(() => markLabel('SIM:A004'), (v) => v === '備註：甲', '手機收到「甲」');
  phoneHears = false;
  try {
    assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A004', note: '乙' }]))[0]!.ok);
    await phoneNoteEditor('SIM:A004');
    const editor = phone.page.locator('dialog.wl-note-editor[open]');
    assert.equal(await editor.locator('textarea').inputValue(), '甲', '手機手上還是舊的');
    await editor.locator('.wl-note-save').tap();
    await editor.waitFor({ state: 'hidden' });
    assert.equal(await serverNote(desk.page, 'SIM:A004'), '甲', '伺服器存的是手機確認的那一句');
  } finally {
    phoneHears = true;
    release?.();
  }
  await until(() => markLabel('SIM:A004'), (v) => v === '備註：甲', '手機最後也是「甲」');
});

test('按完成後等回覆的期間：輸入框不能再打字、寫「儲存中…」；回覆到了才關（獨立查核第 1 輪 6）', async () => {
  phoneHoldsResults = true;
  const editor = phone.page.locator('dialog.wl-note-editor[open]');
  try {
    await phoneNoteEditor('SIM:A005');
    await editor.locator('textarea').fill('慢慢存');
    await editor.locator('.wl-note-save').tap();
    await until(() => editor.locator('.wl-note-status').textContent(), (v) => v === '儲存中…', '儲存中');
    assert.equal(await editor.locator('textarea').evaluate((el) => (el as HTMLTextAreaElement).readOnly), true);
    assert.equal(await editor.isVisible(), true, '回覆還沒到：還開著');
  } finally {
    phoneHoldsResults = false;
    release?.();
  }
  await editor.waitFor({ state: 'hidden' });
  await until(() => markLabel('SIM:A005'), (v) => v === '備註：慢慢存', '存好了');
});

test('打開時就是空的編輯框直接按完成：什麼都不送，另一台剛寫、還沒推到的備註不會被刪掉（獨立查核第 2 輪 1）', async () => {
  phoneHears = false;
  try {
    assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A006', note: '電腦剛寫的' }]))[0]!.ok);
    await phoneNoteEditor('SIM:A006');
    const editor = phone.page.locator('dialog.wl-note-editor[open]');
    assert.equal(await editor.locator('textarea').inputValue(), '', '手機手上還沒有');
    await editor.locator('.wl-note-save').tap();
    await editor.waitFor({ state: 'hidden' });
    await phone.page.waitForTimeout(500);
    assert.equal(await serverNote(desk.page, 'SIM:A006'), '電腦剛寫的', '伺服器上的還在');
  } finally {
    phoneHears = true;
    release?.();
  }
  await until(() => markLabel('SIM:A006'), (v) => v === '備註：電腦剛寫的', '推到之後手機也有');
});

test('打開時是空的、開著的期間另一台的備註推到了：打字再清空不提示「會刪掉」，按完成也不送（獨立查核第 3 輪 2）', async () => {
  // 前面的測試在 A005 存過備註：先刪掉，手機上沒有記號了再打開
  assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A005', note: '' }]))[0]!.ok);
  await until(() => markLabel('SIM:A005'), (v) => v === '', '手機上的記號拿掉了');
  await phoneNoteEditor('SIM:A005');
  const editor = phone.page.locator('dialog.wl-note-editor[open]');
  const textarea = editor.locator('textarea');
  assert.equal(await textarea.inputValue(), '');
  assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A005', note: '開著時推到的' }]))[0]!.ok);
  await until(() => markLabel('SIM:A005'), (v) => v === '備註：開著時推到的', '推播到了');
  await textarea.fill('x');
  await textarea.fill('');
  assert.equal(await editor.locator('.wl-note-status').textContent(), '', '提示和按完成看的是同一件事');
  await editor.locator('.wl-note-save').tap();
  await editor.waitFor({ state: 'hidden' });
  await phone.page.waitForTimeout(300);
  assert.equal(await serverNote(desk.page, 'SIM:A005'), '開著時推到的');
});

test('斷線前送出的清單請求晚到：重新連上拿到的新備註不會被它蓋回舊的（獨立查核第 2 輪 2）', async () => {
  assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A001', note: '甲' }]))[0]!.ok);
  await until(() => markLabel('SIM:A001'), (v) => v === '備註：甲', '手機收到「甲」');
  phoneHears = false;
  try {
    // 第一次重新連上：拿清單的回應（裡面是甲）扣住
    holdList = true;
    heldList = false;
    closeWs?.();
    await until(async () => heldList, (v) => v, '第一個清單請求送出', 8_000);
    assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A001', note: '乙' }]))[0]!.ok);
    // 第二次重新連上：拿到乙
    closeWs?.();
    await until(() => markLabel('SIM:A001'), (v) => v === '備註：乙', '重新連上之後是「乙」', 8_000);
    // 第一個回應這時才到：不蓋回甲。等它真的交到頁面、頁面讀完再看（獨立查核第 3 輪 4）
    const finished = phone.page.waitForEvent('requestfinished', (r) => r === heldRequest);
    releaseList?.();
    await finished;
    await phone.page.evaluate(() => new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 100)); }));
    assert.equal(await markLabel('SIM:A001'), '備註：乙');
  } finally {
    holdList = false;
    releaseList?.();
    phoneHears = true;
    release?.();
  }
});

/** 群組清單裡某一組的摘要那一行。 */
const sheetSummary = (name: string) => phone.page.locator('dialog.wl-sheet button[role=option]', { hasText: name }).locator('.wl-sheet-summary');

/** 手機目前那一組每一列的幅度（文字與顏色），在同一個畫面讀。 */
const rowPcts = () => pwl().locator('tbody td.wl-c-pct').evaluateAll((tds) => tds.map((td) => ({
  text: td.textContent ?? '', dir: td.classList.contains('up') ? 'up' : td.classList.contains('down') ? 'down' : 'flat',
})));

/** 照每一列的幅度算出摘要應該寫的字（和 summary.ts 的寫法一樣，數字由畫面上的列來，不是同一份程式）。 */
function expectedSummary(rows: { text: string; dir: string }[]): { counts: string; avg: number | undefined } {
  const priced = rows.filter((r) => r.text !== '—');
  const n = (d: string) => priced.filter((r) => r.dir === d).length;
  const avg = priced.length ? priced.reduce((sum, r) => sum + Number(r.text.replace('%', '')), 0) / priced.length : undefined;
  return { counts: `漲 ${n('up')}・跌 ${n('down')}・平 ${n('flat')}`, avg };
}

test('WL-4-4 群組列的群組清單每組一行摘要：漲跌平的檔數和列上的一樣，平均幅度差不到 0.01%；行情走了跟著更新', async () => {
  const p = phone.page;
  // 停住行情：列與摘要讀的是同一份價格
  await server.pause();
  await p.waitForTimeout(500);
  await p.locator('.wl-grow-name').tap();
  const sheet = p.locator('dialog.wl-sheet');
  await sheet.waitFor({ state: 'visible' });
  const rows = await rowPcts();
  assert.equal(rows.length, 6);
  const want = expectedSummary(rows);
  const text = (await sheetSummary('第一組').textContent()) ?? '';
  assert.ok(text.startsWith(want.counts), `${text}／${want.counts}`);
  const avg = /平均 ([+-]?\d+\.\d\d)%/.exec(text);
  if (want.avg === undefined) assert.equal(avg, null, text);
  else assert.ok(avg && Math.abs(Number(avg[1]) - want.avg) <= 0.01 + 1e-9, `${text}／${want.avg}`);
  // 第二組也有一行（沒在看的組用快照的價格）
  assert.match((await sheetSummary('第二組').textContent()) ?? '', /^漲 \d+・跌 \d+・平 \d+/);
  // 行情走了：清單開著時摘要跟著更新
  const before = text;
  await server.resume();
  await until(() => sheetSummary('第一組').textContent(), (v) => v !== before, '摘要跟著成交更新', 30_000);
  // 清單開著時另一台加了一檔：檔數與摘要照新的成分（獨立查核第 1 輪 5）
  assert.ok((await commands(desk.page, [{ op: 'add', groupId: 'g1', instrument: 'SIM:A007' }]))[0]!.ok);
  const count = sheet.locator('button[role=option]', { hasText: '第一組' }).locator('.wl-sheet-count');
  await until(() => count.textContent(), (v) => v === '7', '清單開著時檔數跟著變');
  assert.equal(await sheet.isVisible(), true, '清單沒有被關掉');
  await sheet.locator('button[role=option]', { hasText: '第一組' }).tap();
  await sheet.waitFor({ state: 'hidden' });
  assert.deepEqual([...desk.errors, ...phone.errors], []);
});

test('群組清單開著、捲到下面、焦點在別組時另一台改了備註：重畫後焦點和捲動的位置都留著（獨立查核第 2 輪 3、第 3 輪 3、5）', async () => {
  const p = phone.page;
  const list: Record<string, unknown>[] = [];
  for (let i = 3; i <= 14; i++) list.push({ op: 'createGroup', groupId: `s${i}`, name: `捲動測試 ${i}` });
  assert.ok((await commands(desk.page, list)).every((r) => r.ok));
  await p.locator('.wl-grow-name').tap();
  const sheet = p.locator('dialog.wl-sheet');
  await sheet.waitFor({ state: 'visible' });
  await until(() => sheet.locator('button[role=option]:not(.wl-sheet-auto)').count(), (n) => n === 14, '14 組都在清單裡');
  const target = sheet.locator('button[data-group="s11"]');
  await target.focus();
  // 捲到最下面（會捲的是有高度上限的那一層，哪一層都捲）
  const top = await sheet.evaluate((d) => {
    const list = d.querySelector('.wl-sheet-list')!;
    for (const el of [d, list]) el.scrollTop = el.scrollHeight;
    return { outer: d.scrollTop, inner: list.scrollTop };
  });
  assert.ok(top.outer + top.inner > 0, `清單捲得動（${JSON.stringify(top)}）`);
  await target.evaluate((b) => { (b as HTMLElement & { old?: true }).old = true; });
  assert.ok((await commands(desk.page, [{ op: 'setNote', instrument: 'SIM:A003', note: '重畫用' }]))[0]!.ok);
  await until(() => sheet.locator('button[data-group="s11"]').evaluate((b) => (b as HTMLElement & { old?: true }).old === true), (v) => !v, '清單照新資料重畫');
  const after = await sheet.evaluate((d) => ({
    outer: d.scrollTop, inner: d.querySelector('.wl-sheet-list')!.scrollTop,
    focus: (document.activeElement as HTMLElement | null)?.dataset.group,
  }));
  assert.deepEqual(after, { ...top, focus: 's11' });
  // 焦點那一組被另一台刪掉：焦點回到目前的群組，捲動的位置不動（獨立查核第 4 輪 5）
  await sheet.locator('button[data-group="s12"]').focus();
  const revision = await desk.page.evaluate(async () => {
    const res = await fetch('/api/watchlist', { cache: 'no-store' });
    return ((await res.json()) as { groups: { id: string; revision: number }[] }).groups.find((g) => g.id === 's12')!.revision;
  });
  assert.ok((await commands(desk.page, [{ op: 'deleteGroup', groupId: 's12', revision }]))[0]!.ok);
  await until(() => sheet.locator('button[data-group="s12"]').count(), (n) => n === 0, '清單裡沒有 s12');
  const gone = await sheet.evaluate((d) => ({
    outer: d.scrollTop, inner: d.querySelector('.wl-sheet-list')!.scrollTop,
    focus: (document.activeElement as HTMLElement | null)?.dataset.group,
  }));
  assert.equal(gone.focus, 'g1', '焦點回到目前的群組');
  assert.ok(gone.outer > 0 && Math.abs(gone.outer - top.outer) <= 70, `捲動的位置沒有跳回頂端（${JSON.stringify({ top, gone })}）`);
  await p.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });
  assert.deepEqual([...desk.errors, ...phone.errors], []);
});
