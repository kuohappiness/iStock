// 網頁 App 的端對端測試：自選股第 2 段即時名額（docs/tasks/watchlist-editing.md）的 WL-2-1、WL-2-3、WL-2-4、群組設定的畫面，
// 與獨立查核第 1 輪的 R2（正在看的個股也照伺服器的 mode）、R3（面板藏起來就不算在看）、R6（另一台改了即時設定）。
// 模擬行情把名額設成 20；三組各 10 檔（模擬行情的代號 A001⋯，虛構）。電腦的 WebSocket 經過 Playwright 轉一手，
// 記下裝置送出去與收到的訊息。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

let server: E2EServer;
let browser: Browser;
let desk: { context: BrowserContext; page: Page; errors: string[] };
/** 裝置送出去的與收到的訊息（解成 JSON），照時間順序。 */
const sent: Record<string, unknown>[] = [];
const received: Record<string, unknown>[] = [];
/**
 * 裝置送的下一個 setLive 怎麼處理（R6）：fail 不轉給伺服器、直接回失敗；saved 先回失敗（像逾時），1 秒後才轉給伺服器（存了）、伺服器的結果丟掉；
 * hold 不轉給伺服器，失敗的結果等 held 裡的函式叫了才回。用掉一次就回到 normal。
 */
let setLiveMode: 'normal' | 'fail' | 'saved' | 'hold' = 'normal';
const held: (() => void)[] = [];
const dropResults = new Set<unknown>();

const GROUPS = [['g1', '第一組', 1], ['g2', '第二組', 11], ['g3', '第三組', 21]] as const;
const ids = (from: number) => symbols(10, from).map((s) => `SIM:${s}`);

/** 用頁面自己的連線（帶配對的 cookie）另外開一條 WebSocket 送自選股的指令。 */
async function commands(page: Page, list: Record<string, unknown>[]): Promise<void> {
  const results = await page.evaluate(async (cmds) => {
    const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const out: boolean[] = [];
    for (const [i, command] of cmds.entries()) {
      const opId = `e2e-${Date.now()}-${i}`;
      const done = new Promise<boolean>((resolve) => {
        ws.addEventListener('message', function on(e) {
          const m = JSON.parse(String(e.data)) as { type: string; opId?: string; result?: { ok: boolean } };
          if (m.type === 'watchlist.result' && m.opId === opId) { ws.removeEventListener('message', on); resolve(!!m.result?.ok); }
        });
      });
      ws.send(JSON.stringify({ type: 'watchlist.command', opId, command }));
      out.push(await done);
    }
    ws.close();
    return out;
  }, list);
  assert.ok(results.every(Boolean), JSON.stringify(results));
}

before(async () => {
  server = await startServer({ instruments: 60, startAt: '10:00', extraArgs: ['--subscription-limit', '20'] });
  browser = await launchBrowser();
  desk = await pairedPage(browser, server, DESKTOP);
  const list: Record<string, unknown>[] = [];
  for (const [groupId, name, from] of GROUPS) {
    list.push({ op: 'createGroup', groupId, name });
    for (const instrument of ids(from)) list.push({ op: 'add', groupId, instrument });
  }
  await commands(desk.page, list);
  await desk.page.routeWebSocket('**/ws', (ws) => {
    const upstream = ws.connectToServer();
    upstream.onMessage((m) => {
      if (typeof m === 'string') {
        const message = JSON.parse(m) as Record<string, unknown>;
        received.push(message);
        if (message.type === 'watchlist.result' && dropResults.delete(message.opId)) return;
      }
      ws.send(m);
    });
    ws.onMessage((m) => {
      if (typeof m === 'string') {
        const message = JSON.parse(m) as Record<string, unknown>;
        sent.push(message);
        if (setLiveMode !== 'normal' && message.type === 'watchlist.command' && (message.command as { op?: string }).op === 'setLive') {
          const mode = setLiveMode;
          setLiveMode = 'normal';
          const fail = () => ws.send(JSON.stringify({ type: 'watchlist.result', opId: message.opId, result: { ok: false, code: 'badCommand' } }));
          if (mode === 'hold') { held.push(fail); return; }
          fail();
          if (mode === 'fail') return;
          dropResults.add(message.opId);
          setTimeout(() => upstream.send(m), 1000);
          return;
        }
      }
      upstream.send(m);
    });
  });
  await desk.page.reload();
  await desk.page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A010"]', { timeout: 15_000 });
});
after(async () => {
  await desk?.context.close();
  await browser?.close();
  await server?.dispose();
});

const wl = () => desk.page.locator('[data-panel="watchlist"][data-link="A"]');
const tab = (name: string) => wl().locator('.wl-tabs [role=tab]', { hasText: name });
/** 畫面上每一列：有沒有即時（true、false，空字串是還不知道）與成交價的標示（空字串是沒有標）。 */
const rowsLive = () => wl().locator('tbody tr').evaluateAll((trs) => trs.map((tr) => ({
  realtime: (tr as HTMLElement).dataset.realtime ?? '',
  snap: (tr.querySelector('td.wl-last') as HTMLElement | null)?.dataset.snap ?? '',
})));
/** 每一列都即時、都沒有標示。 */
const allLive = async () => { const rows = await rowsLive(); return rows.length > 0 && rows.every((r) => r.realtime === 'true' && r.snap === ''); };
/** 這台自己訂了逐筆的（正在看的個股、最近看過、預先載入）：那一檔一定是即時的。 */
const ownLive = () => new Set(sent.filter((m) => (m.type === 'subscribe' || m.type === 'resume') && m.purpose !== 'watchlist').flatMap((m) => m.instruments as string[]));
const rowIds = () => wl().locator('tbody tr').evaluateAll((trs) => trs.map((tr) => (tr as HTMLElement).dataset.instrument));

async function waitFor(cond: () => Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail(`${what}：等了 ${ms / 1000} 秒`);
}

test('WL-2-4 裝置只訂正在看的群組：開 App 時只訂第一組；換到第三組時退掉第一組，之後第一組不再推過來', async () => {
  const watchSubs = () => sent.filter((m) => m.type === 'subscribe' && m.purpose === 'watchlist').flatMap((m) => m.instruments as string[]);
  await waitFor(async () => watchSubs().length >= 10, '訂了第一組');
  assert.deepEqual([...new Set(watchSubs())].sort(), ids(1), '只訂第一組（沒有把每一組都訂下來）');
  assert.deepEqual(sent.find((m) => m.type === 'watchlist.viewing'), { type: 'watchlist.viewing', groups: ['g1'] });

  await tab('第三組').click();
  await waitFor(async () => JSON.stringify(await rowIds()) === JSON.stringify(ids(21)), '畫面換到第三組');
  await waitFor(async () => sent.some((m) => m.type === 'unsubscribe' && m.purpose === 'watchlist'), '退掉第一組');
  const unsub = sent.filter((m) => m.type === 'unsubscribe' && m.purpose === 'watchlist').flatMap((m) => m.instruments as string[]);
  assert.deepEqual([...unsub].sort(), ids(1));
  assert.deepEqual(sent.filter((m) => m.type === 'watchlist.viewing').at(-1), { type: 'watchlist.viewing', groups: ['g3'] });
  // 退訂送出去之後，第一組的快照資料流不再推過來（模擬行情一直有成交；等 3 秒）
  const mark = received.length;
  await new Promise((r) => setTimeout(r, 3000));
  const first = new Set(ids(1).map((id) => `snapshot|${id}|regular`));
  const third = new Set(ids(21).map((id) => `snapshot|${id}|regular`));
  // 正在看的個股（K 線、報價面板）自己訂了那一檔：照樣推過來，不算
  const own = new Set([...ownLive()].map((id) => `snapshot|${id}|regular`));
  const later = received.slice(mark).filter((m) => m.type === 'data' && !own.has(m.stream as string));
  assert.deepEqual([...new Set(later.filter((m) => first.has(m.stream as string)).map((m) => m.stream))], [], '第一組不再推過來');
  assert.ok(later.some((m) => third.has(m.stream as string)), '第三組有推過來');
});

test('WL-2-1 名額 20、三組各 10 檔：看第三組時第三組全部即時；回到第一組後第一組全部即時', async () => {
  await waitFor(allLive, '第三組全部即時（沒有「快照」的標示）');
  assert.equal((await rowsLive()).length, 10);
  await tab('第一組').click();
  await waitFor(async () => JSON.stringify(await rowIds()) === JSON.stringify(ids(1)), '畫面換到第一組');
  await waitFor(allLive, '第一組全部即時');
});

test('WL-2-3 不是即時的列有標示（「快照 10:xx」）；改成即時後標示消失。群組設定改即時設定、寫出狀態與超過名額幾檔', async () => {
  await wl().locator('.wl-edit').click();
  const row = (g: string) => wl().locator(`.wl-group[data-group="${g}"]`);
  await waitFor(async () => (await row('g1').locator('.wl-group-status').textContent()) === '現在都即時', '第一組的狀態寫「現在都即時」');
  // 第一組設成只要快照：正在看也不佔名額，每一列標「快照」
  await row('g1').locator('select.wl-group-live').selectOption('snapshot');
  // 這台自己訂了逐筆的那一檔（選著的個股）照樣是即時的；其他每一列標「快照」
  const marked = async () => {
    const own = ownLive();
    const ids = await rowIds();
    const rows = await rowsLive();
    return rows.every((r, i) => (own.has(ids[i]!) ? r.realtime === 'true' && r.snap === '' : r.realtime === 'false' && /^快照( \d\d:\d\d)?$/.test(r.snap)))
      && rows.filter((r) => r.snap).length >= 8;
  };
  await waitFor(marked, `沒有即時的每一列標出「快照 10:xx」（${JSON.stringify(await rowsLive())}）`);
  assert.equal(await row('g1').locator('.wl-group-status').textContent(), '不佔即時名額');
  // 伺服器存了（重新整理之後還是只要快照）
  const stored = await desk.page.evaluate(async () => ((await (await fetch('/api/watchlist', { cache: 'no-store' })).json()) as { groups: { id: string; live: string }[] }).groups.map((g) => [g.id, g.live]));
  assert.deepEqual(stored, [['g1', 'snapshot'], ['g2', 'auto'], ['g3', 'auto']]);
  // 改回自動：正在看的又排在最前面，標示消失
  await row('g1').locator('select.wl-group-live').selectOption('auto');
  await waitFor(allLive, '改成即時後標示消失');
  // 三組都設成一直即時（30 檔 > 名額 20）：清單上方寫超過幾檔
  for (const g of ['g1', 'g2', 'g3']) await row(g).locator('select.wl-group-live').selectOption('always');
  const over = wl().locator('.wl-live-over');
  await waitFor(async () => /^一直即時的群組共 30 檔，超過即時名額 1\d 檔/.test((await over.textContent()) ?? ''), `寫出超過幾檔（${await over.textContent()}）`);
  for (const g of ['g1', 'g2', 'g3']) await row(g).locator('select.wl-group-live').selectOption('auto');
  await waitFor(async () => await over.isHidden(), '沒超過就不寫');
  await wl().locator('.wl-edit').click();
  assert.deepEqual(desk.errors, []);
});

test('伺服器整則拒絕訂閱（error 的 tooMany）：沒訂上的那幾列標成快照；App 切到背景時告訴伺服器沒在看，切回來再告訴它', async () => {
  // 第二台：它用 watchlist 的用途訂的那一則不轉給伺服器，回一則 tooMany（做出「被整則拒絕」）
  const other = await pairedPage(browser, server, DESKTOP);
  const otherSent: Record<string, unknown>[] = [];
  let injectTo: ((text: string) => void) | undefined;
  await other.page.routeWebSocket('**/ws', (ws) => {
    const upstream = ws.connectToServer();
    injectTo = (text) => ws.send(text);
    upstream.onMessage((m) => ws.send(m));
    ws.onMessage((m) => {
      if (typeof m === 'string') {
        const message = JSON.parse(m) as Record<string, unknown>;
        otherSent.push(message);
        if (message.type === 'subscribe' && message.purpose === 'watchlist') {
          ws.send(JSON.stringify({ type: 'error', code: 'tooMany', message: '一種用途最多 1000 檔' }));
          return;
        }
      }
      upstream.send(m);
    });
  });
  await other.page.reload();
  const list = other.page.locator('[data-panel="watchlist"][data-link="A"]');
  await other.page.waitForSelector('[data-panel="watchlist"] tr[data-instrument="SIM:A010"]', { timeout: 15_000 });
  const own = () => new Set(otherSent.filter((m) => (m.type === 'subscribe' || m.type === 'resume') && m.purpose !== 'watchlist').flatMap((m) => m.instruments as string[]));
  const state = () => list.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => ({
    id: (tr as HTMLElement).dataset.instrument ?? '', realtime: (tr as HTMLElement).dataset.realtime ?? '',
    snap: (tr.querySelector('td.wl-last') as HTMLElement | null)?.dataset.snap ?? '',
  })));
  await waitFor(async () => {
    const rows = await state();
    const mine = own();
    return rows.length === 10 && rows.every((r) => (mine.has(r.id) ? r.realtime === 'true' : r.realtime === 'false' && r.snap.startsWith('快照')));
  }, '沒訂上的每一列標成快照');

  // 審查 R2：這台自己訂了逐筆的那一檔，伺服器說沒有即時名額（mode 是 snapshot）時一樣標快照；伺服器說有了就拿掉
  const mineId = [...own()].find((id) => id.startsWith('SIM:A0'))!;
  assert.ok(mineId, '有一檔是自己訂了逐筆的');
  const rowOf = async (id: string) => (await state()).find((r) => r.id === id);
  const inject = (mode: string) => injectTo!(JSON.stringify({ type: 'mode', instrument: mineId, mode }));
  inject('snapshot');
  await waitFor(async () => { const r = await rowOf(mineId); return r?.realtime === 'false' && r.snap.startsWith('快照'); }, '自己訂了逐筆、伺服器沒有名額：標快照');
  inject('realtime');
  await waitFor(async () => { const r = await rowOf(mineId); return r?.realtime === 'true' && r.snap === ''; }, '伺服器有名額了：標示拿掉');

  const viewing = () => otherSent.filter((m) => m.type === 'watchlist.viewing').at(-1);
  assert.deepEqual(viewing(), { type: 'watchlist.viewing', groups: ['g1'] });
  const setVisibility = (state: 'hidden' | 'visible') => other.page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
    Object.defineProperty(document, 'hidden', { value: s === 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await setVisibility('hidden');
  await waitFor(async () => JSON.stringify(viewing()) === JSON.stringify({ type: 'watchlist.viewing', groups: [] }), '切到背景時送空的');
  await setVisibility('visible');
  await waitFor(async () => JSON.stringify(viewing()) === JSON.stringify({ type: 'watchlist.viewing', groups: ['g1'] }), '切回來再送');
  assert.deepEqual(other.errors, []);
  await other.context.close();
});

test('審查 R6：選單有焦點時另一台改了即時設定也跟上；存不起來時回到伺服器的值；連改兩次只看最後一次', async () => {
  await wl().locator('.wl-edit').click();
  const select = wl().locator('.wl-group[data-group="g2"] select.wl-group-live');
  await select.focus();
  // 另一條連線（等於另一台）把第二組改成只要快照
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'snapshot' }]);
  await waitFor(async () => (await select.inputValue()) === 'snapshot', '有焦點時也顯示另一台改的');
  await wl().locator('.wl-group[data-group="g1"] .wl-group-count').click();
  // 沒有焦點時，另一台再改回來也跟上
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'auto' }]);
  await waitFor(async () => (await select.inputValue()) === 'auto', '沒焦點時跟上另一台改的');
  // 存不起來（斷線、逾時）：選單還有焦點也馬上回到伺服器的值（第 2 輪 R6 修正引入）
  // 用鍵盤選的情況：焦點留在選單上（Playwright 的 selectOption 會讓選單失焦，這裡直接改值、送 change）
  // 每一次都是新的操作（先離開再回來：選單記下這時看到的那一版）
  const pick = (value: string) => select.evaluate((el: HTMLSelectElement, v) => { el.blur(); el.focus(); el.value = v; el.dispatchEvent(new Event('change')); }, value);
  const stored = async () => (await desk.page.evaluate(async () => ((await (await fetch('/api/watchlist', { cache: 'no-store' })).json()) as { groups: { id: string; live: string }[] }).groups.find((g) => g.id === 'g2')?.live));
  setLiveMode = 'fail';
  await pick('always');
  await waitFor(async () => setLiveMode === 'normal', '送出去的 setLive 被攔下');
  await waitFor(async () => (await select.inputValue()) === 'auto', '失敗後回到伺服器的值');
  assert.equal(await select.evaluate((el) => document.activeElement === el), true, '焦點還在選單上');
  // 伺服器存了、結果卻是失敗（像逾時）：之後推過來的變動照樣跟上（第 3 輪 R6）
  setLiveMode = 'saved';
  await pick('always');
  await waitFor(async () => (await select.inputValue()) === 'auto', '先回到伺服器的值');
  assert.equal(await stored(), 'auto', '伺服器還沒存');
  await waitFor(async () => (await stored()) === 'always', '伺服器存了');
  await waitFor(async () => (await select.inputValue()) === 'always', '逾時之後到的變動跟上');
  // 連改兩次、兩筆都還沒回：前一筆先失敗，不蓋掉還在等的後一筆；後一筆也失敗才回到伺服器的值（第 3 輪 R6）
  setLiveMode = 'hold';
  await pick('snapshot');
  await waitFor(async () => held.length === 1, '前一筆攔著');
  setLiveMode = 'hold';
  await pick('auto');
  await waitFor(async () => held.length === 2, '後一筆攔著');
  await wl().locator('.wl-note').evaluate((el) => { el.textContent = ''; });
  held.shift()!();
  await desk.page.waitForTimeout(500);
  assert.equal(await select.inputValue(), 'auto', '前一筆的失敗不蓋掉還在等的後一筆');
  assert.equal(await wl().locator('.wl-note').textContent(), '', '前一筆的失敗也不寫提示（第 4 輪）');
  // 伺服器存的是上面的「一直即時」，和兩筆選的都不一樣
  held.shift()!();
  await waitFor(async () => (await select.inputValue()) === 'always', '兩筆都失敗：回到伺服器的值');
  // 選單開著時另一台改了，瀏覽器展開的選單還是舊的，按 Tab 把舊值當成新選的送出 change：不送，改成伺服器的值、寫出來（第 4 輪 R6）
  await select.evaluate((el: HTMLSelectElement) => { el.blur(); el.focus(); });
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'snapshot' }]);
  await waitFor(async () => (await select.inputValue()) === 'snapshot', '另一台改的跟上');
  const setLives = () => sent.filter((m) => m.type === 'watchlist.command' && (m.command as { op?: string }).op === 'setLive').length;
  const before = setLives();
  await select.evaluate((el: HTMLSelectElement) => { el.value = 'always'; el.dispatchEvent(new Event('change')); });
  await desk.page.waitForTimeout(500);
  assert.equal(setLives(), before, '不送');
  assert.equal(await select.inputValue(), 'snapshot');
  assert.equal(await stored(), 'snapshot');
  assert.match((await wl().locator('.wl-note').textContent()) ?? '', /「第二組」的即時設定剛變成「只要快照」/);
  // 再選一次就送
  await select.evaluate((el: HTMLSelectElement) => { el.value = 'auto'; el.dispatchEvent(new Event('change')); });
  await waitFor(async () => (await stored()) === 'auto', '再選一次就存了');
  // 自己送的還在等時打開選單，這時另一台改了；結果回來之後從那個舊的選單送出：一樣不送（第 5 輪）
  setLiveMode = 'hold';
  await pick('always');
  await waitFor(async () => held.length === 1, '自己送的攔著');
  await select.dispatchEvent('pointerdown');
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'snapshot' }]);
  held.shift()!();
  await waitFor(async () => (await select.inputValue()) === 'snapshot', '結果回來後顯示伺服器的');
  const before2 = setLives();
  await select.evaluate((el: HTMLSelectElement) => { el.value = 'always'; el.dispatchEvent(new Event('change')); });
  await desk.page.waitForTimeout(500);
  assert.equal(setLives(), before2, '從舊的選單送出的不送');
  assert.equal(await stored(), 'snapshot');
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'auto' }]);
  await waitFor(async () => (await select.inputValue()) === 'auto', '收尾：改回自動');
  await wl().locator('.wl-edit').click();
  assert.deepEqual(desk.errors, []);
});

test('審查 R3：自選股被藏起來（電腦切到設定頁、手機點進個股頁）時告訴伺服器沒在看，回來再說；訂閱照樣留著', async () => {
  const viewing = () => sent.filter((m) => m.type === 'watchlist.viewing').at(-1)?.groups;
  const current = viewing();
  assert.ok(Array.isArray(current) && current.length === 1, JSON.stringify(current));
  const unsubscribedBefore = sent.filter((m) => m.type === 'unsubscribe' && m.purpose === 'watchlist').length;
  await desk.page.evaluate(() => { location.hash = '#/settings'; });
  await waitFor(async () => JSON.stringify(viewing()) === '[]', '切到設定頁：送空的');
  await desk.page.evaluate(() => { location.hash = '#/'; });
  await waitFor(async () => JSON.stringify(viewing()) === JSON.stringify(current), '回到看盤：再送一次');
  assert.equal(sent.filter((m) => m.type === 'unsubscribe' && m.purpose === 'watchlist').length, unsubscribedBefore, '沒有退訂');
  // 直接開設定頁（重新整理）：一開始就不報在看（第 2 輪 R3）
  await desk.page.evaluate(() => { location.hash = '#/settings'; });
  await waitFor(async () => JSON.stringify(viewing()) === '[]', '切到設定頁：送空的');
  const from = sent.length;
  await desk.page.reload();
  await desk.page.waitForSelector('[data-panel="watchlist"] tr[data-instrument]', { state: 'attached', timeout: 15_000 });
  await desk.page.waitForTimeout(1500);
  const reported = sent.slice(from).filter((m) => m.type === 'watchlist.viewing').map((m) => m.groups);
  assert.ok(reported.every((g) => JSON.stringify(g) === '[]'), `重新整理後沒報在看：${JSON.stringify(reported)}`);
  await desk.page.evaluate(() => { location.hash = '#/'; });
  await waitFor(async () => JSON.stringify(viewing()) === JSON.stringify(current), '回到看盤：報在看');

  // 手機：點進個股頁、按下面的「自選股」回來
  const phone = await pairedPage(browser, server, { ...devices['iPhone 13'], serviceWorkers: 'block' });
  const phoneSent: Record<string, unknown>[] = [];
  await phone.page.routeWebSocket('**/ws', (ws) => {
    const upstream = ws.connectToServer();
    upstream.onMessage((m) => ws.send(m));
    ws.onMessage((m) => { if (typeof m === 'string') phoneSent.push(JSON.parse(m) as Record<string, unknown>); upstream.send(m); });
  });
  await phone.page.reload();
  await phone.page.waitForSelector('.phone-list tr[data-instrument="SIM:A002"]', { timeout: 15_000 });
  const phoneViewing = () => phoneSent.filter((m) => m.type === 'watchlist.viewing').at(-1)?.groups;
  await waitFor(async () => JSON.stringify(phoneViewing()) === JSON.stringify(['g1']), '手機在看第一組');
  await phone.page.locator('.phone-list tr[data-instrument="SIM:A002"] .wl-c-name').tap();
  await phone.page.waitForFunction(() => !document.querySelector<HTMLElement>('section.phone-stock')!.hidden);
  await waitFor(async () => JSON.stringify(phoneViewing()) === '[]', '點進個股頁：送空的');
  await phone.page.locator('.tabbar [data-tab="list"]').tap();
  await waitFor(async () => JSON.stringify(phoneViewing()) === JSON.stringify(['g1']), '回到自選股：再送一次');
  assert.deepEqual(phone.errors, []);
  await phone.context.close();
});
