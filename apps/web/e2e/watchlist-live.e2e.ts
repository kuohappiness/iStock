// 網頁 App 的端對端測試：自選股第 2 段即時名額（docs/tasks/watchlist-editing.md）的 WL-2-1、WL-2-3、WL-2-4、群組設定的畫面，
// 與獨立查核第 1 輪的 R2（正在看的個股也照伺服器的 mode）、R3（面板藏起來就不算在看）、R6（另一台改了即時設定）。
// 模擬行情把名額設成 20；三組各 10 檔（模擬行情的代號 A001⋯，虛構）。電腦的 WebSocket 經過 Playwright 轉一手，
// 記下裝置送出去與收到的訊息。測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { addDesktopPanel, deskDone, deskEdit, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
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

/** 展開一組的即時設定（平常收起來，只有一個寫著現在設定的小按鈕）；已經展開的不動。 */
async function openLive(page: Page, groupId: string): Promise<void> {
  const toggle = page.locator(`[data-panel="watchlist"] .wl-group[data-group="${groupId}"] .wl-group-live-toggle`);
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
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
/** 這台自己訂了逐筆的（正在看的個股、最近看過）：那一檔一定是即時的。預先載入的不算（見 preloaded）。 */
const ownLive = () => new Set(sent.filter((m) => (m.type === 'subscribe' || m.type === 'resume') && m.purpose !== 'watchlist' && m.purpose !== 'preload').flatMap((m) => m.instruments as string[]));
/**
 * 滑鼠停在某一列上預先拿的（preload）：排在名額的最後面，即時或快照看名額，兩種都對。
 * 電腦版編輯時群組管理會加寬、改高，點完按鈕滑鼠可能剛好停在列上（電腦版第 3 段）。
 */
const preloaded = () => new Set(sent.filter((m) => (m.type === 'subscribe' || m.type === 'resume') && m.purpose === 'preload').flatMap((m) => m.instruments as string[]));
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

  const clicked = received.length;
  await tab('第三組').click();
  await waitFor(async () => JSON.stringify(await rowIds()) === JSON.stringify(ids(21)), '畫面換到第三組');
  await waitFor(async () => sent.some((m) => m.type === 'unsubscribe' && m.purpose === 'watchlist'), '退掉第一組');
  const unsub = sent.filter((m) => m.type === 'unsubscribe' && m.purpose === 'watchlist').flatMap((m) => m.instruments as string[]);
  assert.deepEqual([...unsub].sort(), ids(1));
  assert.deepEqual(sent.filter((m) => m.type === 'watchlist.viewing').at(-1), { type: 'watchlist.viewing', groups: ['g3'] });
  // 伺服器處理完退訂之後，第一組的快照資料流不再推過來（模擬行情一直有成交；等 3 秒）。退訂剛送出去時，伺服器還沒收到、
  // 已經在路上的那一筆照樣會到，不算。裝置先退再訂，所以等伺服器回第三組都訂好了，前面的退訂一定處理完了
  await waitFor(async () => {
    const acked = new Set(received.slice(clicked).filter((m) => m.type === 'subscribed').flatMap((m) => (m.streams as { stream: string }[]).map((x) => x.stream)));
    return ids(21).every((id) => acked.has(`snapshot|${id}|regular`));
  }, '伺服器回第三組訂好了');
  const mark = received.length;
  await new Promise((r) => setTimeout(r, 3000));
  const first = new Set(ids(1).map((id) => `snapshot|${id}|regular`));
  const third = new Set(ids(21).map((id) => `snapshot|${id}|regular`));
  // 正在看的個股（K 線、報價面板）自己訂了那一檔：照樣推過來，不算
  const own = new Set([...ownLive(), ...preloaded()].map((id) => `snapshot|${id}|regular`));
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
  await deskEdit(desk.page, wl());
  const row = (g: string) => wl().locator(`.wl-group[data-group="${g}"]`);
  await waitFor(async () => (await row('g1').locator('.wl-group-status').textContent()) === '現在都即時', '第一組的狀態寫「現在都即時」');
  // 平常收起來：只看得到寫著現在設定的小按鈕
  assert.equal(await row('g1').locator('.wl-group-live').isVisible(), false);
  assert.equal(await row('g1').locator('.wl-group-live-toggle').textContent(), '自動 ▾');
  for (const g of ['g1', 'g2', 'g3']) await openLive(desk.page, g);
  // 第一組設成只要快照：正在看也不佔名額，每一列標「快照」
  await row('g1').locator('.wl-group-live button[data-live="snapshot"]').click();
  await waitFor(async () => (await row('g1').locator('.wl-group-live-toggle').textContent()) === '只要快照 ▾', '收起來的小按鈕跟著改');
  // 這台自己訂了逐筆的那一檔（選著的個股）照樣是即時的；其他每一列標「快照」
  const marked = async () => {
    const own = ownLive();
    const pre = preloaded();
    const ids = await rowIds();
    const rows = await rowsLive();
    return rows.every((r, i) => {
      const live = r.realtime === 'true' && r.snap === '';
      const snap = r.realtime === 'false' && /^快照( \d\d:\d\d)?$/.test(r.snap);
      return own.has(ids[i]!) ? live : pre.has(ids[i]!) ? live || snap : snap;
    })
      && rows.filter((r) => r.snap).length >= 8;
  };
  await waitFor(marked, `沒有即時的每一列標出「快照 10:xx」（${JSON.stringify(await rowsLive())}）`);
  assert.equal(await row('g1').locator('.wl-group-status').textContent(), '不佔即時名額');
  // 伺服器存了（重新整理之後還是只要快照）
  const stored = await desk.page.evaluate(async () => ((await (await fetch('/api/watchlist', { cache: 'no-store' })).json()) as { groups: { id: string; live: string }[] }).groups.map((g) => [g.id, g.live]));
  assert.deepEqual(stored, [['g1', 'snapshot'], ['g2', 'auto'], ['g3', 'auto']]);
  // 改回自動：正在看的又排在最前面，標示消失
  await row('g1').locator('.wl-group-live button[data-live="auto"]').click();
  await waitFor(allLive, '改成即時後標示消失');
  // 三組都設成一直即時（30 檔 > 名額 20）：清單上方寫超過幾檔
  for (const g of ['g1', 'g2', 'g3']) await row(g).locator('.wl-group-live button[data-live="always"]').click();
  const over = wl().locator('.wl-live-over');
  await waitFor(async () => /^一直即時的群組共 30 檔，超過即時名額 1\d 檔/.test((await over.textContent()) ?? ''), `寫出超過幾檔（${await over.textContent()}）`);
  for (const g of ['g1', 'g2', 'g3']) await row(g).locator('.wl-group-live button[data-live="auto"]').click();
  await waitFor(async () => await over.isHidden(), '沒超過就不寫');
  await deskDone(wl());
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

test('審查 R6：即時設定的按鈕跟著伺服器（另一台改的、逾時之後才到的都跟上）；送出去到結果回來之前鎖住；存不起來回到伺服器的值', async () => {
  await deskEdit(desk.page, wl());
  // 收起來的時候另一台改了：小按鈕的字與報讀名稱跟上（查核第 6 輪）
  const toggle = wl().locator('.wl-group[data-group="g2"] .wl-group-live-toggle');
  if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click();
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'always' }]);
  await waitFor(async () => (await toggle.textContent()) === '一直即時 ▾', '收起來的小按鈕跟上');
  assert.equal(await toggle.getAttribute('aria-label'), '「第二組」的即時設定：一直即時');
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'auto' }]);
  await waitFor(async () => (await toggle.textContent()) === '自動 ▾', '改回來也跟上');
  await openLive(desk.page, 'g2');
  const group = wl().locator('.wl-group[data-group="g2"] .wl-group-live');
  const button = (live: string) => group.locator(`button[data-live="${live}"]`);
  const shown = () => group.locator('button[aria-pressed="true"]').getAttribute('data-live');
  const stored = async () => (await desk.page.evaluate(async () => ((await (await fetch('/api/watchlist', { cache: 'no-store' })).json()) as { groups: { id: string; live: string }[] }).groups.find((g) => g.id === 'g2')?.live));
  const setLives = () => sent.filter((m) => m.type === 'watchlist.command' && (m.command as { op?: string }).op === 'setLive').length;
  assert.equal(await group.getAttribute('aria-label'), '「第二組」的即時設定');
  assert.equal(await shown(), 'auto');
  // 另一條連線（等於另一台）改成只要快照：有焦點也跟上
  await button('auto').focus();
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'snapshot' }]);
  await waitFor(async () => (await shown()) === 'snapshot', '另一台改的跟上');
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'auto' }]);
  await waitFor(async () => (await shown()) === 'auto', '另一台改回來也跟上');
  // 按跟伺服器一樣的不送：接著按另一個，同一條連線上下一個送到的就是它（不用固定的等待；第 2 段留下的技術債）
  const before = setLives();
  const lastLive = () => (sent.filter((m) => m.type === 'watchlist.command' && (m.command as { op?: string }).op === 'setLive').at(-1)?.command as { live?: string } | undefined)?.live;
  await button('auto').click();
  // 存不起來（斷線、逾時）：回到伺服器的值，寫出原因（帶群組名稱）
  setLiveMode = 'fail';
  await button('always').click();
  await waitFor(async () => setLiveMode === 'normal', '送出去的 setLive 被攔下');
  assert.equal(setLives(), before + 1, '一樣的不送');
  assert.equal(lastLive(), 'always');
  await waitFor(async () => (await shown()) === 'auto', '失敗後回到伺服器的值');
  const failNote = (await wl().locator('.wl-note').textContent()) ?? '';
  assert.match(failNote, /^「第二組」的即時設定沒改成：/, '寫出是哪一組、原因');
  // 伺服器存了、結果卻是失敗（像逾時）：先回到原本的值，之後推過來的變動照樣跟上
  setLiveMode = 'saved';
  await button('always').click();
  await waitFor(async () => (await shown()) === 'auto', '先回到伺服器的值');
  assert.equal(await stored(), 'auto', '伺服器還沒存');
  await waitFor(async () => (await stored()) === 'always', '伺服器存了');
  await waitFor(async () => (await shown()) === 'always', '逾時之後到的變動跟上');
  // 送出去還在等：顯示按的那個、三個都鎖住，再按別的不送；這時另一台改了也不打斷，結果回來後照伺服器的（第 5 輪）
  setLiveMode = 'hold';
  await button('snapshot').click();
  await waitFor(async () => held.length === 1, '攔著');
  assert.equal(await shown(), 'snapshot');
  assert.equal(await button('auto').getAttribute('aria-disabled'), 'true', '鎖住');
  const during = setLives();
  // Playwright 的 click 會等 aria-disabled 解除：直接送 click 事件；鍵盤按 Enter、空白鍵也一樣不送
  // 鍵盤按的是和伺服器現在（一直即時）不一樣的「自動」：繞過鎖的話會送出去（第 5 輪查核）
  await button('auto').dispatchEvent('click');
  await button('auto').focus();
  await desk.page.keyboard.press('Enter');
  await desk.page.keyboard.press(' ');
  assert.equal(await shown(), 'snapshot');
  // 另一台改了：同一批再寫一則畫面上看得到的備註，等這一頁的列出現記號，就是這一頁已經照順序套用了前面那筆即時設定（不用固定的等待；第 5 輪查核）
  const firstRow = (await wl().locator('tbody tr').first().getAttribute('data-instrument'))!;
  await commands(desk.page, [{ op: 'setLive', groupId: 'g2', live: 'auto' }, { op: 'setNote', instrument: firstRow, note: '等推播用' }]);
  await wl().locator(`tbody tr[data-instrument="${firstRow}"] .wl-note-mark`).waitFor({ state: 'visible' });
  await desk.page.evaluate(() => new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 0)); }));
  // 另一台的那一筆也是從這一頁另外開的連線送的，一樣記在 sent 裡：多 1 筆是它
  assert.equal(setLives(), during + 1, '等的時候再按（點、Enter、空白鍵）不送');
  assert.equal(await shown(), 'snapshot', '等的時候不被打斷');
  await commands(desk.page, [{ op: 'setNote', instrument: firstRow, note: '' }]);
  // 等的時候刪除再復原：重畫出來的那一列還是鎖著，再按也不送（鎖在主程式，不在畫面上；第 2 段留下的技術債）
  await wl().locator('.wl-group[data-group="g2"] .wl-group-delete').click();
  await wl().locator('.wl-banner').getByRole('button', { name: '刪除' }).click();
  const viewingTab = await wl().locator('.wl-tabs [role=tab][aria-selected="true"]').textContent();
  await wl().locator('.wl-banner').getByRole('button', { name: '復原' }).click();
  // 復原會切到那一組：切回原本看的那一組（後面的測試看的是它）
  await tab(viewingTab ?? '').click();
  await openLive(desk.page, 'g2');
  assert.equal(await button('auto').getAttribute('aria-disabled'), 'true', '復原後的那一列還鎖著');
  assert.equal(await shown(), 'snapshot', '復原後的那一列顯示送出去的值');
  await button('always').dispatchEvent('click');
  assert.equal(setLives(), during + 1, '復原後再按也不送');
  held.shift()!();
  await waitFor(async () => (await shown()) === 'auto', '結果回來後照伺服器的');
  assert.equal(await button('auto').getAttribute('aria-disabled'), 'false', '解鎖');
  assert.equal(await stored(), 'auto');
  // 這一次是 hold 回的失敗（攔下的沒轉給伺服器），寫的是新的一句；再按一次成功，清掉的只有自己這一組寫的那一句
  const heldNote = (await wl().locator('.wl-note').textContent()) ?? '';
  assert.match(heldNote, /^「第二組」的即時設定沒改成：/);
  await button('always').press('Enter');
  await waitFor(async () => (await stored()) === 'always', '用鍵盤（Enter）改成一直即時');
  assert.equal(setLives(), during + 2, '鎖著的時候按的一筆都沒送（同一條連線上，下一筆送到的就是這一次）');
  await waitFor(async () => (await wl().locator('.wl-note').textContent()) === '', '成功了，這一組自己寫的那一句清掉');
  await button('auto').press(' ');
  await waitFor(async () => (await stored()) === 'auto', '用鍵盤（空白鍵）改回自動');
  // 成功不清提示列（可能是別的群組的提示：第 5 輪）
  await wl().locator('.wl-note').evaluate((el) => { el.textContent = '別的群組的提示'; });
  await button('snapshot').click();
  await waitFor(async () => (await stored()) === 'snapshot', '存了');
  await waitFor(async () => (await button('auto').getAttribute('aria-disabled')) === 'false', '結果回來');
  assert.equal(await wl().locator('.wl-note').textContent(), '別的群組的提示');
  await button('auto').click();
  await waitFor(async () => (await stored()) === 'auto', '收尾：改回自動');
  // 同一組開在兩個面板：一邊在等結果，另一邊也鎖著、按了不送（第 2 段留下的技術債）
  await addDesktopPanel(desk.page, 'watchlist', 'B');
  const wlB = desk.page.locator('[data-panel="watchlist"][data-link="B"]');
  await wlB.waitFor();
  await deskEdit(desk.page, wlB);
  await wlB.locator('.wl-group[data-group="g2"] .wl-group-live-toggle').click();
  const buttonB = (live: string) => wlB.locator(`.wl-group[data-group="g2"] .wl-group-live button[data-live="${live}"]`);
  const two = setLives();
  setLiveMode = 'hold';
  await button('snapshot').click();
  await waitFor(async () => held.length === 1, '攔著');
  await waitFor(async () => (await buttonB('auto').getAttribute('aria-disabled')) === 'true', '另一個面板也鎖著');
  assert.equal(await wlB.locator('.wl-group[data-group="g2"] .wl-group-live button[aria-pressed="true"]').getAttribute('data-live'), 'snapshot', '另一個面板也顯示送出去的值');
  await buttonB('always').dispatchEvent('click');
  held.shift()!();
  await waitFor(async () => (await buttonB('auto').getAttribute('aria-disabled')) === 'false', '另一個面板也解鎖');
  await buttonB('snapshot').click();
  await waitFor(async () => setLives() === two + 2, '另一個面板按的送到');
  assert.equal(lastLive(), 'snapshot', '鎖著時另一個面板按的（一直即時）沒送，下一筆就是解鎖後按的');
  await waitFor(async () => (await stored()) === 'snapshot', '存了');
  // 面板 A 改失敗、面板 B 再改成功：A 上方那一句也清掉（第 5 輪查核）
  const noteA = async () => (await wl().locator('.wl-note').textContent()) ?? '';
  setLiveMode = 'fail';
  await button('always').click();
  await waitFor(async () => setLiveMode === 'normal', '攔下');
  await waitFor(async () => /^「第二組」的即時設定沒改成：/.test(await noteA()), 'A 寫出沒改成');
  await buttonB('always').click();
  await waitFor(async () => (await stored()) === 'always', 'B 改成了');
  await waitFor(async () => (await noteA()) === '', 'A 那一句也清掉');
  // 兩組同名、同一個原因都沒改成：改成其中一組，另一組的那一句留著（第 5 輪查核）
  const groupRevision = (id: string) => desk.page.evaluate(async (g) => ((await (await fetch('/api/watchlist', { cache: 'no-store' })).json()) as { groups: { id: string; revision: number }[] }).groups.find((x) => x.id === g)!.revision, id);
  await commands(desk.page, [{ op: 'renameGroup', groupId: 'g3', revision: await groupRevision('g3'), name: '第二組' }]);
  const g3 = wl().locator('.wl-group[data-group="g3"]');
  await waitFor(async () => (await g3.locator('.wl-group-live').getAttribute('aria-label')) === '「第二組」的即時設定', '改名推到');
  if ((await g3.locator('.wl-group-live-toggle').getAttribute('aria-expanded')) !== 'true') await g3.locator('.wl-group-live-toggle').click();
  const g3Now = await g3.locator('.wl-group-live button[aria-pressed="true"]').getAttribute('data-live');
  const g3Other = g3Now === 'snapshot' ? 'auto' : 'snapshot';
  setLiveMode = 'fail';
  await button('auto').click();
  await waitFor(async () => setLiveMode === 'normal', '第二組被攔下');
  const sameText = await (async () => { await waitFor(async () => /沒改成/.test(await noteA()), '寫出沒改成'); return noteA(); })();
  setLiveMode = 'fail';
  await g3.locator(`.wl-group-live button[data-live="${g3Other}"]`).click();
  await waitFor(async () => setLiveMode === 'normal', '同名的另一組被攔下');
  await waitFor(async () => (await g3.locator('.wl-group-live button[data-live="auto"]').getAttribute('aria-disabled')) === 'false', '同名的另一組等完');
  assert.equal(await noteA(), sameText, '兩組同名，寫的是同一句');
  await button('auto').click();
  await waitFor(async () => (await stored()) === 'auto', '第二組改成了');
  await waitFor(async () => (await button('auto').getAttribute('aria-disabled')) === 'false', '等完');
  assert.equal(await noteA(), sameText, '另一組（同名）的那一句留著');
  await commands(desk.page, [{ op: 'renameGroup', groupId: 'g3', revision: await groupRevision('g3'), name: '第三組' }]);
  await waitFor(async () => (await g3.locator('.wl-group-live').getAttribute('aria-label')) === '「第三組」的即時設定', '改回原本的名字');
  // 關掉加的那個面板、原本的離開編輯，後面的測試照舊
  const groupB = wlB.locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " dv-groupview ")][1]');
  await desk.page.locator('.layout-lock').click();
  await groupB.locator('.dv-tab.dv-active-tab .dv-default-tab-action').click();
  await desk.page.locator('.layout-lock').click();
  await waitFor(async () => (await desk.page.locator('[data-panel="watchlist"]').count()) === 1, '關掉加的面板');
  await deskDone(wl());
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
