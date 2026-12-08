// 網頁 App 的端對端測試：第一批第 1 段（docs/tasks/first-release-batch1.md，分 K 快速切換、查詢紀律）的 B1-1-1～B1-1-6、B1-1-8。
// 週期的選單與自訂、快捷鍵、切換不重拿、兩個面板共用請求、晚到的舊回應、每個面板各記各的週期。
// 測試照順序跑，後面的用前面的狀態。跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Locator, Page, Request, Route } from 'playwright';
import { addToWatchlist, at, chooseMode, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';
import type { E2EServer } from './harness.ts';

const HISTORY = symbols(7);
let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  server = await startServer({
    instruments: 20, startAt: '10:00',
    history: { ids: HISTORY.map((s) => `SIM:${s}`), from: '2026-08-01', to: '2026-11-30', minuteDays: 25 },
  });
  browser = await launchBrowser();
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  await addToWatchlist(page, HISTORY);
  await row('A001').click();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
});

const KL = '[data-panel="kline"][data-link="A"]';
const klines = () => page.locator(KL);
const kline = () => klines().first();
const row = (symbol: string) => page.locator(`[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:${symbol}"]`);
const LABEL: Record<string, string> = {
  '1d': '日', '1d+adj': '還原日（還原權息）', '1w': '週', '1w+adj': '還原週（還原權息）', '1mo': '月', '1mo+adj': '還原月（還原權息）',
};
const labelOf = (mode: string) => LABEL[mode] ?? `${Number.parseInt(mode, 10)}分`;

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await page.waitForTimeout(100);
  }
}

/** 等這個面板畫好那一檔的那個週期（無障礙標籤寫出週期與根數），回傳根數。 */
async function waitChart(panel: Locator, mode: string, instrument?: string): Promise<number> {
  const label = await until(async () => await panel.locator('.kl-chart').getAttribute('aria-label') ?? '',
    (l) => l.endsWith(` 根`) && l.includes(`，${labelOf(mode)}，`) && (!instrument || l.includes(instrument)), `${instrument ?? ''} ${mode} 的圖`);
  return Number(/，(\d+) 根$/.exec(label)![1]);
}

/** 模擬分頁進背景、回前景（在背景時斷線不重連）。 */
async function setHidden(hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

/** 記下送出去的 1 分 K 請求（分 K 都從 1 分 K 合）。 */
function minuteRequests(): { list: URL[]; stop(): void } {
  const list: URL[] = [];
  const on = (r: Request) => {
    const u = new URL(r.url());
    if (u.pathname === '/api/bars' && u.searchParams.get('interval') === '1m') list.push(u);
  };
  page.on('request', on);
  return { list, stop: () => page.off('request', on) };
}

/** 扣住某一檔的 1 分 K 回應：伺服器已經回了，放行之前頁面拿不到。 */
async function holdMinute(instrument: string): Promise<{ held: () => number; ready: () => number; release: () => Promise<void> }> {
  let held = 0;
  let ready = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const handler = async (route: Route) => {
    const u = new URL(route.request().url());
    if (u.searchParams.get('interval') === '1m' && u.searchParams.get('instrument') === instrument) {
      held++;
      // 伺服器那邊斷掉的（例如 sim.drop 時正在拿）就讓頁面也拿不到
      const response = await route.fetch().catch(() => undefined);
      if (response) ready++;
      await gate;
      await (response ? route.fulfill({ response }) : route.abort()).catch(() => undefined);
      return;
    }
    await route.continue();
  };
  await page.route('**/api/bars*', handler);
  return { held: () => held, ready: () => ready, release: async () => { open(); await page.waitForTimeout(500); await page.unroute('**/api/bars*', handler); } };
}

test('B1-1-1、B1-1-2 週期選單有 1～60 分與自訂；自訂 0、241、2.5、空白不接受並寫出原因，7 合出 7 分 K', async () => {
  await waitChart(kline(), '1d', 'SIM:A001');
  await kline().locator('.kl-more-toggle').click();
  const modes = await kline().locator('[data-more-mode]').evaluateAll((bs) => bs.map((b) => b.getAttribute('data-more-mode')));
  for (const n of [1, 2, 3, 5, 10, 15, 30, 60]) assert.ok(modes.includes(`${n}m`), `選單有 ${n} 分`);
  const input = kline().locator('.kl-custom input');
  const error = kline().locator('.kl-custom-error');
  for (const bad of ['0', '241', '2.5', '', '  ']) {
    await input.fill(bad);
    await kline().locator('.kl-custom button[type=submit]').click();
    assert.equal(await error.textContent(), '要 1～240 的整數分鐘', `「${bad}」不接受`);
    assert.ok(await kline().locator('.kl-more').isVisible(), '選單還開著');
  }
  assert.match(await kline().locator('.kl-chart').getAttribute('aria-label') ?? '', /，日，\d+ 根$/, '不接受的沒有切');
  await input.fill('7');
  await input.press('Enter');
  const bars = await waitChart(kline(), '7m', 'SIM:A001');
  assert.ok(bars > 0, `7 分 K 有 ${bars} 根`);
  assert.equal(await kline().locator('.kl-chart').getAttribute('data-interval'), '7m');
  assert.ok(!(await kline().locator('.kl-more').isVisible()), '選了之後選單收起來');
  assert.equal(await kline().locator('.kl-bar > button[data-mode="7m"][aria-pressed="true"]').count(), 1, '沒釘選的自訂週期暫時露在工具列上');
});

test('B1-1-3 快捷鍵切到對的週期；焦點在輸入框時按數字鍵不切', async () => {
  await kline().locator('.kl-chart').focus();
  const keys: [string, string][] = [
    ['2', '2m'], ['3', '3m'], ['5', '5m'], ['0', '60m'], ['1', '1m'],
    ['d', '1d'], ['a', '1d+adj'], ['w', '1w+adj'], ['m', '1mo+adj'], ['a', '1mo'], ['W', '1w'], ['D', '1d'], ['1', '1m'],
  ];
  for (const [key, mode] of keys) {
    await page.keyboard.press(key);
    await waitChart(kline(), mode, 'SIM:A001');
  }
  // 分 K 沒有還原：A 不切
  await page.keyboard.press('a');
  await page.waitForTimeout(500);
  assert.equal(await kline().locator('.kl-chart').getAttribute('data-interval'), '1m');
  assert.equal(await kline().locator('.kl-chart').getAttribute('data-adjusted'), 'false');
  // 自訂輸入與均線的根數（都在這個面板裡）：數字鍵是打字，不切週期
  await kline().locator('.kl-more-toggle').click();
  await kline().locator('.kl-custom input').fill('');
  await kline().locator('.kl-custom input').focus();
  await page.keyboard.press('2');
  await page.keyboard.press('0');
  assert.equal(await kline().locator('.kl-custom input').inputValue(), '20');
  await kline().locator('.kl-custom input').press('Escape');
  assert.ok(!(await kline().locator('.kl-more').isVisible()), 'Esc 收起選單');
  await kline().locator('.kl-lines-toggle').click();
  const firstParam = kline().locator('.kl-line-param').first();
  const before = await firstParam.inputValue();
  await firstParam.focus();
  await page.keyboard.press('End');
  await page.keyboard.press('5');
  await page.waitForTimeout(500);
  assert.equal(await kline().locator('.kl-chart').getAttribute('data-interval'), '1m', '焦點在均線的根數時沒切');
  await firstParam.fill(before);
  await firstParam.press('Escape');
  assert.ok(!(await kline().locator('.kl-lines').isVisible()), 'Esc 收起均線');
  // 用滑鼠點工具列或「更多」裡的週期之後（按鈕重建了），焦點還在面板裡，快捷鍵照樣有用
  await kline().locator('.kl-bar > button[data-mode="5m"]').click();
  await waitChart(kline(), '5m', 'SIM:A001');
  await page.keyboard.press('2');
  await waitChart(kline(), '2m', 'SIM:A001');
  await chooseMode(kline(), '10m');
  await waitChart(kline(), '10m', 'SIM:A001');
  await page.keyboard.press('1');
  await waitChart(kline(), '1m', 'SIM:A001');
  // 「更多」裡點正在看的那個（不重建、選單收起來）、點一下「均線」（焦點在按鈕）之後也一樣
  await kline().locator('.kl-more-toggle').click();
  await kline().locator('[data-more-mode="1m"]').click();
  assert.ok(!(await kline().locator('.kl-more').isVisible()));
  await page.keyboard.press('2');
  await waitChart(kline(), '2m', 'SIM:A001');
  await kline().locator('.kl-lines-toggle').click();
  await kline().locator('.kl-lines-toggle').click();
  await page.keyboard.press('3');
  await waitChart(kline(), '3m', 'SIM:A001');
  await kline().locator('.kl-lines-toggle').click();
  await kline().locator('.kl-lines-toggle').click();
  await page.keyboard.press('1');
  await waitChart(kline(), '1m', 'SIM:A001');
});

test('B1-1-4 在 8 種分 K、日、還原日之間切 30 次還是同一個 canvas；同一級之間切、從 20 天切到 5 天的都不發新的請求', async () => {
  await chooseMode(kline(), '1d');
  await waitChart(kline(), '1d', 'SIM:A001');
  await row('A002').click();
  await waitChart(kline(), '1d', 'SIM:A002');
  await page.evaluate((sel) => { (document.querySelector(`${sel} canvas`) as HTMLCanvasElement & { __e2e?: number }).__e2e = 1; }, KL);
  const requests = minuteRequests();
  try {
    await chooseMode(kline(), '1m');
    await waitChart(kline(), '1m', 'SIM:A002');
    assert.equal(requests.list.length, 1, '1 分 K 拿一次');
    assert.equal(requests.list[0]!.searchParams.get('to'), null);
    for (const mode of ['2m', '3m']) { await chooseMode(kline(), mode); await waitChart(kline(), mode, 'SIM:A002'); }
    assert.equal(requests.list.length, 1, '1、2、3 分之間切不發新的請求');
    await chooseMode(kline(), '5m');
    await waitChart(kline(), '5m', 'SIM:A002');
    assert.equal(requests.list.length, 2, '5 分要 20 天，補拿一次');
    assert.equal(requests.list[1]!.searchParams.get('to'), requests.list[0]!.searchParams.get('from'), '只拿多出來的那段（到手上的起點為止）');
    for (const mode of ['10m', '15m', '30m', '1m', '2m', '3m']) { await chooseMode(kline(), mode); await waitChart(kline(), mode, 'SIM:A002'); }
    assert.equal(requests.list.length, 2, '5、10、15、30 分之間切，與從 20 天切到 5 天的都不發新的請求');
    const cycle = ['1m', '2m', '3m', '5m', '10m', '15m', '30m', '60m', '1d', '1d+adj'];
    for (let i = 0; i < 30; i++) {
      const mode = cycle[(i + 4) % cycle.length]!;
      await chooseMode(kline(), mode);
      await waitChart(kline(), mode, 'SIM:A002');
    }
    assert.ok(requests.list.slice(1).every((u) => u.searchParams.get('to') !== null), '後來的都只拿缺的那段');
    assert.ok(await page.evaluate((sel) => (document.querySelector(`${sel} canvas`) as HTMLCanvasElement & { __e2e?: number }).__e2e === 1, KL), '30 次切換後還是同一個 canvas');
  } finally {
    requests.stop();
  }
});

test('B1-1-6 晚到的舊回應不畫上去：換到別檔、同一檔從 2 分切到 15 分都一樣', async () => {
  await chooseMode(kline(), '2m');
  await waitChart(kline(), '2m', 'SIM:A002');
  await server.pause();
  try {
    // A 檔（A003）的分 K 回應扣住，馬上切到 B 檔（A002，記憶體裡有）
    const hold = await holdMinute('SIM:A003');
    await row('A003').click();
    await until(async () => hold.held(), (n) => n === 1, 'A003 的請求');
    await row('A002').click();
    const direct = await waitChart(kline(), '2m', 'SIM:A002');
    await hold.release();
    await page.waitForTimeout(1500);
    assert.equal(await kline().locator('.kl-chart').getAttribute('data-instrument'), 'SIM:A002', 'A003 的回應到了之後圖上還是 A002');
    assert.equal(await waitChart(kline(), '2m', 'SIM:A002'), direct, '根數和直接開 A002 一樣');

    // 同一檔：A004 的 2 分 K 回應扣住，切到 15 分；2 分的回應到了也不畫
    const hold2 = await holdMinute('SIM:A004');
    await row('A004').click();
    await until(async () => hold2.held(), (n) => n === 1, 'A004 的請求');
    await page.evaluate((sel) => {
      const h = document.querySelector(`${sel} .kl-chart`) as HTMLElement & { __seen?: string[] };
      h.__seen = [];
      new MutationObserver(() => h.__seen!.push(`${h.dataset.instrument}|${h.dataset.interval}`)).observe(h, { attributes: true, attributeFilter: ['data-instrument', 'data-interval', 'data-bars'] });
    }, KL);
    await chooseMode(kline(), '15m');
    await hold2.release();
    const bars = await waitChart(kline(), '15m', 'SIM:A004');
    await page.waitForTimeout(1500);
    const seen = await page.evaluate((sel) => (document.querySelector(`${sel} .kl-chart`) as HTMLElement & { __seen?: string[] }).__seen ?? [], KL);
    assert.ok(!seen.includes('SIM:A004|2m'), `2 分的舊回應沒有畫上去（${seen.join('、')}）`);
    assert.equal(await kline().locator('.kl-chart').getAttribute('data-interval'), '15m');
    await chooseMode(kline(), '1d');
    await waitChart(kline(), '1d', 'SIM:A004');
    await chooseMode(kline(), '15m');
    assert.equal(await waitChart(kline(), '15m', 'SIM:A004'), bars, '根數和直接開 15 分一樣');
  } finally {
    await server.resume();
  }
});

test('重新連上只補最後一根之後的（往前 5 分鐘）；重新整理時連上之後那一次也只拿尾巴', async () => {
  await chooseMode(kline(), '1m');
  await waitChart(kline(), '1m', 'SIM:A004');
  await page.waitForTimeout(1000);
  const reconnect = minuteRequests();
  try {
    await server.admin('sim.drop');
    await until(async () => reconnect.list.length, (n) => n >= 1, '連上之後的分 K 請求');
    await page.waitForSelector('.status[data-device="open"]', { timeout: 15_000 });
    await page.waitForTimeout(1500);
  } finally {
    reconnect.stop();
  }
  const today = at('09:00:00');
  assert.ok(reconnect.list.every((u) => Number(u.searchParams.get('from')) >= today), `連上之後只拿今天的尾巴（${reconnect.list.map((u) => u.searchParams.get('from')).join('、')}）`);
  const reload = minuteRequests();
  try {
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await waitChart(kline(), '1m', 'SIM:A004');
    await page.waitForTimeout(2000);
  } finally {
    reload.stop();
  }
  // 整份的是從 5 個交易日前拿的那一個；連上之後那一次從手上最後一根往前 5 分鐘拿（手上的可能只到昨天收盤，那就從昨天的尾巴拿）
  const earliest = Math.min(...reload.list.map((u) => Number(u.searchParams.get('from'))));
  const whole = reload.list.filter((u) => Number(u.searchParams.get('from')) === earliest);
  assert.ok(reload.list.length <= 2, `重新整理最多兩個分 K 請求（${reload.list.length}）`);
  assert.equal(whole.length, 1, `重新整理只整份拿一次（${reload.list.map((u) => u.searchParams.get('from')).join('、')}）`);
});

test('拿 K 線的請求剛好失敗（iPhone 剛打開、私人網路還在接）時自己再試，不停在「拿不到 K 線」', async () => {
  await chooseMode(kline(), '1w+adj');
  await waitChart(kline(), '1w+adj');
  await addToWatchlist(page, ['A012']);
  let failing = true;
  let aborted = 0;
  const handler = async (route: Route) => {
    if (failing) { aborted++; await route.abort('internetdisconnected'); } else await route.continue();
  };
  await page.route('**/api/actions?instrument=SIM%3AA012', handler);
  try {
    await row('A012').click();
    await until(async () => aborted, (n) => n > 0, '第一個請求被擋下');
    const retried = page.waitForResponse((r) => r.url().includes('/api/actions?instrument=SIM%3AA012') && r.ok(), { timeout: 10_000 });
    setTimeout(() => { failing = false; }, 200);
    await retried;
    await waitChart(kline(), '1w+adj', 'SIM:A012');
    await page.waitForTimeout(300);
    assert.ok(!(await kline().locator('.kl-status').textContent())?.includes('拿不到'), '沒有留下「拿不到 K 線」');
  } finally {
    await page.unroute('**/api/actions?instrument=SIM%3AA012', handler);
  }
  await row('A001').click();
  await waitChart(kline(), '1w+adj', 'SIM:A001');
  // 後面新開的面板用這台裝置最後選的週期：放回 1 分
  await chooseMode(kline(), '1m');
  await waitChart(kline(), '1m', 'SIM:A001');
});

test('B1-1-5、B1-1-8 兩個 K 線面板一起換檔：同一級只發一個請求、跨級只補多的那段；重新整理後各自還是原本的週期', async () => {
  // 先點左下的報價 B，讓新的面板加在那一組（不蓋住原本的 K 線圖）
  await page.locator('[data-panel="quote"][data-link="B"]').click();
  await page.selectOption('select[aria-label="新增面板"]', 'kline');
  await page.selectOption('select[aria-label="連動群組"]', 'A');
  await page.click('.add-panel button:has-text("加入")');
  await until(async () => klines().count(), (n) => n === 2, '兩個 K 線面板');
  await waitChart(klines().nth(1), '1m');

  /** 兩個面板先選好週期，再一起換到還沒拿過分 K 的那一檔：記下那一檔的分 K 請求。 */
  const switchCounting = async (a: string, b: string, symbol: string) => {
    await chooseMode(klines().nth(0), a);
    await waitChart(klines().nth(0), a);
    await chooseMode(klines().nth(1), b);
    await waitChart(klines().nth(1), b);
    const requests = minuteRequests();
    try {
      await row(symbol).click();
      await waitChart(klines().nth(0), a, `SIM:${symbol}`);
      await waitChart(klines().nth(1), b, `SIM:${symbol}`);
      await page.waitForTimeout(1000);
      return requests.list.filter((u) => u.searchParams.get('instrument') === `SIM:${symbol}`);
    } finally {
      requests.stop();
    }
  };
  // 同一級（2 分與 3 分）
  const same = await switchCounting('2m', '3m', 'A006');
  assert.equal(same.length, 1, `同一級只發一個分 K 請求（${same.length}）`);
  // 跨級（1 分與 15 分）：第二個只拿多出來的那段。畫面上排第二的面板先拿（版面的順序），所以 1 分放在那一個；
  // 順序反過來時 15 分先拿 20 天、1 分直接用，只有一個請求，這裡會失敗而不是靜靜地空過。
  const cross = await switchCounting('15m', '1m', 'A007');
  assert.equal(cross.length, 2, `跨級兩個請求（${cross.length}）`);
  assert.equal(cross.filter((u) => u.searchParams.get('to') === null).length, 1, '從頭拿的只有一個');
  const [whole, extra] = cross[0]!.searchParams.get('to') === null ? cross : [cross[1]!, cross[0]!];
  assert.equal(extra!.searchParams.get('to'), whole!.searchParams.get('from'), '另一個只拿到第一個的起點為止');
  assert.ok(Number(extra!.searchParams.get('from')) < Number(whole!.searchParams.get('from')));

  // B1-1-8 重新整理後各自還是原本的週期
  await page.reload();
  await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
  await until(async () => klines().count(), (n) => n === 2, '兩個 K 線面板');
  await waitChart(klines().nth(0), '15m');
  await waitChart(klines().nth(1), '1m');

  // 一個面板釘選、另一個面板之後切週期：釘選不被蓋回去
  await klines().nth(0).locator('.kl-more-toggle').click();
  await klines().nth(0).locator('[data-pin="30m"]').click();
  assert.equal(await klines().nth(0).locator('.kl-bar > button[data-mode="30m"]').count(), 1, '釘選之後露在工具列上');
  await klines().nth(0).locator('.kl-more-toggle').click();
  await chooseMode(klines().nth(1), '2m');
  await waitChart(klines().nth(1), '2m');
  const pinned = await page.evaluate(() => (JSON.parse(localStorage.getItem('istock.kline') ?? '{}') as { pinned?: string[] }).pinned ?? []);
  assert.ok(pinned.includes('30m'), `另一個面板切週期之後釘選還在（${pinned.join('、')}）`);
});

test('兩個面板 1 分與 15 分疊著拿、拿到一半斷線又連上、行情往前走了：1 分 K 和重新整理後的一樣', async () => {
  const [one, fifteen] = [klines().nth(1), klines().nth(0)];
  await chooseMode(fifteen, '1d');
  await waitChart(fifteen, '1d');
  await chooseMode(one, '1d');
  await waitChart(one, '1d');
  await row('A005').click();
  await waitChart(one, '1d', 'SIM:A005');
  // A005 還沒拿過分 K：先切 1 分（整份 5 天的請求扣住），再切 15 分（要多的那幾天，等 1 分那一份）
  const hold = await holdMinute('SIM:A005');
  try {
    await chooseMode(one, '1m');
    await until(async () => hold.ready(), (n) => n === 1, 'A005 的 1 分 K 從伺服器拿到');
    await chooseMode(fifteen, '15m');
    await page.waitForTimeout(300);
    assert.equal(hold.held(), 1, '15 分在等 1 分那一份，還沒發請求');
    // 斷線（在背景不重連），斷線期間行情走了 20 分鐘。這條沒能重現「推來的中間有缺、疊上去蓋掉完整那份」：把修法改回去也會過（backlog 技術債）
    await setHidden(true);
    await server.admin('sim.drop');
    await page.waitForSelector('.status:not([data-device="open"])', { timeout: 15_000 });
    const now = await server.pause();
    await server.admin('sim.clock', { action: 'jump', ts: now + 20 * 60_000_000 });
    await server.resume();
    await setHidden(false);
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    // 等連上之後推來幾筆，再放行（在 5 秒內：連上之後要的那一次還在等扣住的這份）
    await page.waitForTimeout(1500);
  } finally {
    await hold.release();
  }
  await waitChart(one, '1m', 'SIM:A005');
  await waitChart(fifteen, '15m', 'SIM:A005');
  await page.waitForTimeout(2000);
  const read = () => one.locator('.kl-chart').evaluate((h: HTMLElement) => ({ bars: h.dataset.bars, first: h.dataset.firstStart, last: h.dataset.lastStart }));
  await server.pause();
  try {
    await page.waitForTimeout(1500);
    const open = await read();
    await page.reload();
    await page.waitForSelector('.status[data-device="open"]', { timeout: 30_000 });
    await waitChart(one, '1m', 'SIM:A005');
    await page.waitForTimeout(1500);
    assert.deepEqual(open, await read(), '開著的 1 分 K 和重新整理後的一樣（中間沒缺）');
  } finally {
    await server.resume();
  }
});

test('B1-1-8 新開的 K 線面板用舊的 istock.kline 存的週期當預設', async () => {
  await page.evaluate(() => {
    const old = JSON.parse(localStorage.getItem('istock.kline') ?? '{}') as Record<string, unknown>;
    localStorage.setItem('istock.kline', JSON.stringify({ ...old, chosen: '30m' }));
  });
  await page.locator('[data-panel="quote"][data-link="A"]').click();
  await page.selectOption('select[aria-label="新增面板"]', 'kline');
  await page.selectOption('select[aria-label="連動群組"]', 'A');
  await page.click('.add-panel button:has-text("加入")');
  await until(async () => (await klines().locator('.kl-chart').evaluateAll((hs) => hs.map((h) => h.getAttribute('data-interval')))),
    (all) => all.includes('30m'), '新的面板是 30 分');
  assert.deepEqual(errors, []);
});

test('K 線往左拖（看更新的）拖到最新一根就停住，右邊不留未來的空位；可以在「更多」關掉，所有 K 線面板一起換（使用者 2026-12-09）', async () => {
  // 要兩個 K 線面板（前面的測試已經加過；單獨跑這一條時這裡加）
  if ((await klines().count()) < 2) {
    await page.locator('[data-panel="quote"][data-link="B"]').click();
    await page.selectOption('select[aria-label="新增面板"]', 'kline');
    await page.selectOption('select[aria-label="連動群組"]', 'A');
    await page.click('.add-panel button:has-text("加入")');
    await until(async () => klines().count(), (n) => n >= 2, '兩個 K 線面板');
  }
  const [one, other] = [kline(), klines().nth(1)];
  /** 圖上最右邊的位置（K 棒的序號，可以有小數）與最後一根的序號；還沒畫好時是 NaN。 */
  const edgeOf = (panel: Locator) => async () => {
    const holder = panel.locator('.kl-chart');
    const [right, bars] = [await holder.getAttribute('data-right-edge'), await holder.getAttribute('data-bars')];
    return { right: right ? Number(right) : Number.NaN, last: bars ? Number(bars) - 1 : Number.NaN };
  };
  const ready = (e: { right: number; last: number }) => Number.isFinite(e.right) && e.last > 10;
  for (const panel of [one, other]) await until(edgeOf(panel), ready, '圖上有 K 棒');
  /** 在面板上拖三次：newer 往左拖（看更新的），older 往右拖（看更舊的）。 */
  const drag = async (panel: Locator, to: 'newer' | 'older') => {
    const holder = panel.locator('.kl-chart');
    await holder.scrollIntoViewIfNeeded();
    const box = (await holder.boundingBox())!;
    const y = box.y + box.height * 0.4;
    const [startX, endX] = to === 'newer' ? [0.7, 0.1] : [0.1, 0.7];
    for (let i = 0; i < 3; i++) {
      await page.mouse.move(box.x + box.width * startX, y);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * endX, y, { steps: 10 });
      await page.mouse.up();
    }
    await page.waitForTimeout(100);
    return edgeOf(panel)();
  };
  const stops = (e: { right: number; last: number }, what: string) => {
    assert.ok(e.right <= e.last + 0.5, `${what}：最右邊停在最後一根（看到 ${e.right}，最後一根 ${e.last}）`);
    assert.ok(e.right >= e.last - 0.5, `${what}：還看得到最後一根`);
  };
  const lock = async (on: boolean) => {
    await one.locator('.kl-more-toggle').click();
    const box = one.getByTestId('kline-lock-right');
    if ((await box.isChecked()) !== on) await box.click();
    await one.locator('.kl-more-toggle').click();
  };
  /** 兩個面板都在看舊的 K 棒時切換：兩個面板都留在原處，不跳回最新一根。 */
  const toggleKeepsPlace = async (on: boolean) => {
    const before = [await drag(one, 'older'), await drag(other, 'older')];
    for (const e of before) assert.ok(e.right < e.last - 3, `先拖到舊的 K 棒（看到 ${e.right}，最後一根 ${e.last}）`);
    await lock(on);
    await page.waitForTimeout(200);
    const after = [await edgeOf(one)(), await edgeOf(other)()];
    for (let i = 0; i < 2; i++) assert.ok(Math.abs(after[i]!.right - before[i]!.right) < 0.05, `切換後第 ${i + 1} 個面板留在原處（${before[i]!.right} → ${after[i]!.right}）`);
  };

  // 預設停住：兩個面板都拖不過最新一根
  stops(await drag(one, 'newer'), '這個面板');
  stops(await drag(other, 'newer'), '另一個面板');
  // 關掉：兩個面板都拖得過去
  await toggleKeepsPlace(false);
  for (const [panel, what] of [[one, '這個面板'], [other, '另一個面板']] as const) {
    await drag(panel, 'newer'); // 先從舊的 K 棒拖回最新一根附近
    const free = await drag(panel, 'newer');
    assert.ok(free.right > free.last + 10, `${what}：不停住時拖得過去（看到 ${free.right}，最後一根 ${free.last}）`);
  }
  // 重新整理之後還是關的
  await page.reload();
  for (const panel of [one, other]) await until(edgeOf(panel), ready, '重新整理後圖上有 K 棒');
  await one.locator('.kl-more-toggle').click();
  assert.equal(await one.getByTestId('kline-lock-right').isChecked(), false, '存在裝置上');
  await one.locator('.kl-more-toggle').click();
  // 再打開又停住
  await toggleKeepsPlace(true);
  stops(await drag(one, 'newer'), '再打開後這個面板');
  stops(await drag(other, 'newer'), '再打開後另一個面板');
  assert.deepEqual(errors, []);
});
