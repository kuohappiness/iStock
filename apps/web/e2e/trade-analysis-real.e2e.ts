// 網頁 App 的端對端測試：交易分析接真的伺服器程式（docs/tasks/trade-analysis.md）：帳務是虛構的，存進資料庫、算、送、存設定都是正式的那一套（live-books.ts）。
// 每一張圖畫得對不對在另外三份（假的伺服器，樣子比較多），這裡看兩邊接不接得上：六種查詢、三種設定，和換新的一份、放掉再算、排隊、壞掉時的樣子。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContextOptions, Locator, Page } from 'playwright';
import type { AnalysisReport, AnalysisReply, AnalysisState, ServerMessage } from '@istock/sdk';
import { launchBrowser, pairedPage, startServer } from './harness.ts';
import type { E2EServer } from './harness.ts';
import { button, down, enter, go, IPAD, leave, outside, PHONE, quiet, ready, scroll, SECTIONS, signed, tap, total, walk } from './analysis-page.ts';
import { HOLDINGS_SERVER } from './holdings-kit.ts';
import { until } from './scan.ts';

/** 抱過除息日的那一檔（live-books.ts 的 PAID）。 */
const PAID = '虛構9105';
const DESK = { viewport: { width: 1400, height: 850 } };
interface Real { page: Page; errors: string[]; printed: string[]; state(): AnalysisState; /** 送出去問的。 */ asked: { id: number; kind: string }[]; replies: Map<number, AnalysisReply>; report(): AnalysisReport['report']; close(): Promise<void> }

let browser: Browser;
const servers: E2EServer[] = [];
const start = async (idleMs: number): Promise<E2EServer> => {
  const server = await startServer({ instruments: 20, startAt: '10:00', main: HOLDINGS_SERVER, extraArgs: ['--analysis-idle-ms', String(idleMs)] });
  servers.push(server);
  return server;
};
/** 帳務那邊發生什麼事：live-books.ts 的 BooksStep。 */
const step = (server: E2EServer, name: string) => server.admin('test.books', { step: name });
/** 開一台裝置，直接打開交易分析；伺服器送來什麼從 WebSocket 看。 */
async function open(server: E2EServer, screen: BrowserContextOptions = DESK): Promise<Real> {
  const { context, page, errors } = await pairedPage(browser, server, { colorScheme: 'dark', serviceWorkers: 'block', ...screen });
  const [printed, asked, replies]: [string[], Real['asked'], Real['replies']] = [[], [], new Map()];
  let state: AnalysisState | null = null;
  let last: AnalysisReport | undefined;
  page.on('console', (m) => { printed.push(m.text()); });
  page.on('websocket', (ws) => {
    // 重新整理之後編號從頭數
    asked.length = 0;
    replies.clear();
    ws.on('framesent', ({ payload }) => { const m = JSON.parse(String(payload)) as { type: string; id: number; query: { kind: string } }; if (m.type === 'analysis.query') asked.push({ id: m.id, kind: m.query.kind }); });
    ws.on('framereceived', ({ payload }) => {
      const m = JSON.parse(String(payload)) as ServerMessage;
      if (m.type === 'analysis') state = m.state;
      if (m.type !== 'analysis.reply') return;
      replies.set(m.id, m.reply);
      if (m.reply.ok && asked.find((q) => q.id === m.id)?.kind === 'report') { const r = m.reply.value as AnalysisReport; if (r.report.to === state?.through && r.report.from?.endsWith('-01-01')) last = r; }
    });
  });
  await page.reload();
  await page.waitForSelector('[data-panel="watchlist"]', { state: 'attached' });
  await enter(page);
  await page.locator('.ta').waitFor();
  return { page, errors, printed, asked, replies, state: () => state!, report: () => last!.report, close: () => context.close() };
}
const text = (page: Page) => page.locator('.ta').innerText();
const says = (page: Page, what: string | RegExp) => until(() => text(page), (t) => (typeof what === 'string' ? t.includes(what) : what.test(t)), `「${what}」`);
/** 畫面上不能有的：算壞的數字、程式的字、沒拿到的。 */
const clean = async (page: Page, name: string) => assert.doesNotMatch(await text(page), /NaN|undefined|null|Infinity|\[object|伺服器正在忙|出錯|出了問題|看不懂|沒有更新成功/, name);
const kinds = (real: Real) => [...new Set(real.asked.filter((q) => real.replies.get(q.id)?.ok).map((q) => q.kind))].sort();
/** 沒拿到的。伺服器還沒有人問過的，第一則是叫它算，算好了回 stale 請它重問：那一則不算。 */
const refused = (real: Real) => [...real.replies].filter(([id, r]) => !r.ok && !(r.code === 'stale' && id === real.asked[0]?.id)).map(([, r]) => r);
const SIX = ['afterPaths', 'episode', 'paths', 'priceChart', 'report', 'stopLoss'];

let main: E2EServer;
before(async () => { browser = await launchBrowser(); main = await start(600_000); });
after(async () => { await browser?.close(); for (const s of servers) await s.dispose(); });

test('電腦：每一頁、每一張圖、每一種期間都拿得到，數字和伺服器送的一樣，六種查詢都問過', async () => {
  const real = await open(main);
  const { page } = real;
  await ready(page);
  assert.equal(await total(page), signed(real.report().totals.pnl));
  assert.match(await text(page), /資料到 12\/30 收盤/);
  for (const period of await page.locator('.ta-period option').evaluateAll((l) => l.map((o) => (o as HTMLOptionElement).value))) {
    await page.locator('.ta-period').selectOption(period);
    for (const scope of ['全部', '交易']) {
      await button(page, scope).click();
      for (const tab of Object.keys(SECTIONS)) {
        await go(page, tab);
        for (const view of await page.getByRole('group', { name: '圖' }).locator('button').allInnerTexts()) {
          await go(page, tab, view);
          const name = `${period}，${scope}，${view}`;
          await clean(page, name);
          assert.deepEqual(await outside(page), [], name);
          assert.ok(await page.locator('.ta-view > *').count() > 0, name);
        }
      }
    }
  }
  await button(page, '全部').click();
  await go(page, '獲利', '交易明細');
  await page.locator('.ta-trade').first().click();
  await page.locator('.ta-detail .ta-two').waitFor();
  await clean(page, '一段的明細');
  assert.deepEqual(kinds(real), SIX);
  assert.deepEqual(refused(real), []);
  assert.deepEqual([real.errors, real.printed.filter((x) => /交易分析|TWSE|TPEX|sample/.test(x))], [[], []]);
  await real.close();
});

for (const [name, screen] of [['手機', PHONE], ['iPad 直放', IPAD]] as const) {
  test(`${name}：五頁與長期持有從頭捲到底，數字和伺服器送的一樣，六種查詢都問過`, async () => {
    const real = await open(main, screen);
    const { page } = real;
    await ready(page);
    assert.equal(await total(page), signed(real.report().totals.pnl));
    await walk(page, async (tab) => { await clean(page, tab); assert.deepEqual(await outside(page), [], tab); });
    await tap(page, '獲利');
    await until(() => page.locator('.ta-section').count(), (n) => n === SECTIONS.獲利, '換到獲利');
    await down(page);
    await page.locator('.ta-trade, .ta-deal').first().tap();
    await quiet(page);
    await until(async () => kinds(real), (k) => k.length === SIX.length, '六種都問過');
    await clean(page, '一段的明細');
    assert.deepEqual(refused(real), []);
    assert.deepEqual(real.errors, []);
    await real.close();
  });
}

for (const [name, screen, other] of [['電腦', DESK, PHONE], ['手機', PHONE, IPAD], ['iPad 直放', IPAD, DESK]] as const) {
  test(`${name}：長期持有、實收的股利、手續費折扣都存進資料庫，馬上照新的算；重新整理、別的裝置也看得到，改回來和原本一樣`, async () => {
    const one = await open(main, screen);
    const two = await open(main, other);
    const { page } = one;
    const phone = screen === PHONE;
    const press = async (x: Locator) => { await (screen === DESK ? x.click() : x.tap()); };
    const by = (text: string) => page.locator('.ta-body').getByRole('button', { name: text, exact: true });
    const pick = async (text: string) => { await scroll(page, 0); await press(by(text).first()); await quiet(page); };
    await ready(page);
    const first = await total(page);

    // 長期持有
    const revision = one.state().revision;
    await pick('長期持有');
    const row = page.locator('.ta-marks li').filter({ hasText: PAID });
    await press(row.getByRole('button', { name: '標成長期持有' }));
    await until(() => by('改算交易').count(), (n) => n === 1, '搬到長期持有');
    assert.notEqual(one.state().revision, revision);
    await quiet(page);
    await clean(page, '長期持有');
    assert.ok(kinds(one).includes('priceChart'), '價格與平均成本');
    assert.match(await page.locator('.ta-hero').innerText(), /同期投入大盤\s*—\s*大盤只到 12\/29，先不比/);
    await scroll(two.page, 0);
    await button(two.page, '長期持有').click();
    await until(() => text(two.page), (t) => t.includes('平均成本') && t.includes(PAID), '另一台也看得到');
    await pick('全部');
    assert.equal(await total(page), first, '標了只是換一邊算，合計不變');

    // 實收的股利
    const paid = () => one.report().totals.dividends;
    const guess = paid();
    assert.ok(guess > 0);
    await pick('獲利');
    if (phone || screen === IPAD) await down(page);
    else await go(page, '獲利', '交易明細');
    await press(page.locator('.ta-trade, .ta-deal').filter({ hasText: PAID }).filter({ hasNotText: '先賣後買' }).filter({ hasText: '持有中' }).first());
    await press(by('改成實收金額'));
    await page.locator('.ta-input').fill(String(guess - 210));
    await press(by('存'));
    await by('回到估算').waitFor();
    assert.match(await text(page), /12\/24[\s\S]*實收/);
    if (phone) await press(page.getByRole('button', { name: '回到交易明細' }));
    await scroll(page, 0);
    await until(() => total(page), (v) => v !== first, '照實收的算');
    assert.equal(paid(), guess - 210);
    assert.equal(await total(page), signed(one.report().totals.pnl));

    // 手續費折扣
    await pick('手續費折扣');
    assert.match(await page.locator('.ta-account').innerText(), /永豐[\s\S]*沒填，照券商的數字算/);
    await press(by('填折扣'));
    await page.locator('#ta-discount').fill('6');
    await page.locator('#ta-minFee').fill('1');
    assert.equal(await page.locator('#ta-from').inputValue(), one.state().since);
    await press(by('還沒打折'));
    const costs = one.report().costs.total;
    await press(by('存'));
    // 手機存好就回到原來的地方
    if (!phone) { await until(() => page.locator('.ta-account li').count(), (n) => n === 1, '多一份折扣'); await pick('← 回到交易分析'); }
    await says(page, '照你填的手續費折扣算');
    await ready(page);
    await until(async () => one.report().costs.total, (n) => n < costs, '重算好');
    const now = await until(() => total(page), (v) => v === signed(one.report().totals.pnl), '照折扣算');

    // 重新整理還在，改回來
    await page.reload();
    await page.locator('.ta-hero').waitFor();
    await ready(page);
    assert.equal(await total(page), now);
    await pick('手續費折扣');
    assert.match(await page.locator('.ta-account li').innerText(), /6 折，最低 1 元/);
    await press(by('拿掉'));
    await until(() => page.locator('.ta-account li').count(), (n) => n === 0, '拿掉了');
    await pick('← 回到交易分析');
    if (screen === DESK) await go(page, '獲利', '交易明細'); else await down(page);
    await press(page.locator('.ta-trade, .ta-deal').filter({ hasText: PAID }).filter({ hasNotText: '先賣後買' }).filter({ hasText: '持有中' }).first());
    await press(by('回到估算'));
    await by('改成實收金額').waitFor();
    if (phone) await press(page.getByRole('button', { name: '回到交易明細' }));
    await pick('長期持有');
    await press(by('改算交易'));
    await until(() => by('改算交易').count(), (n) => n === 0, '改回來');
    await pick('全部');
    await until(() => total(page), (v) => v === first, '和原本一樣');
    assert.deepEqual([one.errors, two.errors], [[], []]);
    await one.close();
    await two.close();
  });
}

test('大盤比日 K 晚一天：線畫到有的那天，要比的寫大盤到哪天；過完的那一年照比', async () => {
  const real = await open(main);
  const { page } = real;
  await go(page, '獲利', '累計報酬率');
  const { market, days } = real.report().curve;
  assert.deepEqual([days.at(-1), market.at(-1), market.at(-2) !== null], ['2025-12-30', null, true]);
  assert.match(await page.locator('.ta-facts').innerText(), /超額報酬\s*—\s*大盤只到 12\/29，先不比/);
  assert.match((await page.locator('.ta-chart').textContent())!, /大盤 [+-]\d/);
  await go(page, '獲利', '每月損益');
  assert.match(await page.locator('.ta-view').innerText(), /大盤\s*—\s*大盤只到 12\/29/);
  await go(page, '風險');
  assert.match(await page.locator('.ta-facts').innerText(), /Beta\s*—\s*大盤只到 12\/29/);
  await page.locator('.ta-period').selectOption('2024');
  await go(page, '獲利', '累計報酬率');
  assert.match(await page.locator('.ta-facts').innerText(), /超額報酬\s*[+-]\d+\.\d%\s*和大盤同期相比/);
  await real.close();
});

for (const [kind, screen] of [['電腦', DESK], ['手機', PHONE]] as const) test(`${kind}：晚上收集時存設定，要排隊，寫存檔中、久了寫為什麼；可以先看別的，用完就存好`, async () => {
  const real = await open(main, screen);
  const { page } = real;
  await ready(page);
  await button(page, '長期持有').click();
  await step(main, 'hold');
  const row = page.locator('.ta-marks li').first();
  const name = await row.locator('span').first().innerText();
  await row.getByRole('button', { name: '標成長期持有' }).click();
  await says(page, '存檔中…');
  await says(page, '可能正在收集帳務');
  // 等很久的那一句不擠到旁邊的股名
  const label = await row.locator('span').first().boundingBox();
  assert.ok(label!.width > 80 && label!.height < 40, JSON.stringify(label));
  assert.equal(await page.locator('.ta-marks button:enabled').count(), 0, '一次存一件');
  await go(page, '風險');
  await clean(page, '等的時候看別的');
  await step(main, 'release');
  await scroll(page, 0);
  await button(page, '長期持有').click();
  const back = page.locator('.ta-long').getByRole('button', { name: '改算交易' });
  await until(() => back.count(), (n) => n === 1, '存好了');
  assert.ok((await page.locator('.ta-long').innerText()).includes(name));
  await back.click();
  await until(() => back.count(), (n) => n === 0, '改回來');
  assert.doesNotMatch(await text(page), /存檔中|沒有存/);
  await real.close();
});

test('收集到新的一天：畫面自己換成新的，正在看的分頁、展開的那一段都還在', async () => {
  const server = await start(600_000);
  const desk = await open(server);
  const phone = await open(server, PHONE);
  const { page } = desk;
  await go(page, '獲利', '交易明細');
  await page.locator('.ta-trade').first().click();
  await page.locator('.ta-detail .ta-two').waitFor();
  const opened = await page.locator('.ta-detail h2, .ta-detail').first().innerText();
  await ready(phone.page);
  const [old, before] = [await total(page), desk.state()];
  await step(server, 'collect');
  await says(page, '資料到 12/31 收盤');
  await says(phone.page, '資料到 12/31 收盤');
  await ready(page);
  assert.notEqual(desk.state().revision, before.revision);
  const now = await until(() => total(page), (v) => v !== old, '新的總損益');
  assert.equal(now, signed(desk.report().totals.pnl));
  await until(() => total(phone.page), (v) => v === now, '手機也是');
  await page.locator('.ta-detail .ta-two').waitFor();
  assert.equal((await page.locator('.ta-detail h2, .ta-detail').first().innerText()).slice(0, 8), opened.slice(0, 8));
  await clean(page, '換成新的');
  assert.deepEqual([desk.errors, phone.errors], [[], []]);
  await desk.close();
  await phone.close();
});

test('一陣子沒人看，伺服器放掉算好的：再打開等一下就有，數字一樣，不用重新整理', async () => {
  const server = await start(300);
  const threads = async () => ((await server.admin('test.threads')) as { threads: number }).threads;
  const real = await open(server);
  const { page } = real;
  await ready(page);
  const old = await total(page);
  const revision = real.state().revision;
  for (const [tab, view] of [['勝率', '停損試算'], ['習慣', '賣出後走勢']] as const) {
    await new Promise((done) => setTimeout(done, 1000));
    const before = await threads();
    await go(page, tab, view);
    assert.ok(await threads() > before, '放掉了，真的再算一次');
    await clean(page, view);
  }
  await leave(page);
  await new Promise((done) => setTimeout(done, 1000));
  const asked = real.asked.length;
  await enter(page);
  await ready(page);
  assert.ok(real.asked.length > asked, '離開就丟掉，回來重問');
  assert.deepEqual([await total(page), real.state().revision, refused(real)], [old, revision, []]);
  await real.close();
});

test('算不出來、帳務檔打不開、帳務刪掉：各寫什麼，好了自己回來', async () => {
  const server = await start(600_000);
  const real = await open(server);
  const { page } = real;
  await ready(page);
  const old = await total(page);
  await step(server, 'broken');
  await says(page, '帳務資料庫打不開，看到的是上一次算好的');
  assert.equal(await total(page), old);
  await step(server, 'mended');
  await until(() => text(page), (t) => !t.includes('打不開'), '修好了');
  await step(server, 'spoil');
  await says(page, '上一次沒有重算成功，看到的是再上一次的');
  assert.equal(await total(page), old);
  await go(page, '風險', '回撤');
  await step(server, 'mended');
  await until(() => text(page), (t) => !t.includes('沒有重算成功') && !t.includes('正在重算'), '算好了');
  await ready(page);
  // 算完了、沒有可以看的：不能一直寫「正在算」
  await step(server, 'empty');
  await says(page, '還沒有可以算的');
  assert.equal(real.state().computing, false);
  assert.ok(!(await text(page)).includes(old));
  await step(server, 'mended');
  await ready(page);
  await step(server, 'forget');
  await says(page, '還沒有交易分析');
  assert.ok(!(await text(page)).includes(old), '舊的數字不留在畫面上');
  await step(server, 'back');
  await ready(page);
  assert.equal(await total(page), old);
  assert.deepEqual(real.errors, []);
  await real.close();
});

test('還抱著的有一檔、或全部都沒有買進的明細：照樣看得到最新的，寫少了哪幾檔，不說成賣光或沒有買賣', async () => {
  const server = await start(600_000);
  const real = await open(server);
  const { page } = real;
  await ready(page);
  const through = real.state().through;
  /** 融券不算持股。 */
  const held = real.report().concentration.holdings.length;
  await button(page, '長期持有').click();
  await page.locator('.ta-marks li').filter({ hasText: PAID }).getByRole('button', { name: '標成長期持有' }).click();
  await until(() => page.locator('.ta-long').innerText(), (t) => t.includes(PAID), '標好了');
  await step(server, 'unlisted');
  await says(page, new RegExp(`${PAID}\\s*還抱著，買進的明細還對不上`));
  assert.match(await page.locator('.ta-hero').innerText(), /未實現損益\s*—\s*不含明細對不上的 1 檔/);
  await button(page, '全部').click();
  await says(page, /(\d+) 筆沒算進曲線與報酬率，其中 \1 筆還不知道賺賠，總損益也不含/);
  await go(page, '獲利');
  await says(page, `${held - 1} 檔，不含明細對不上的 1 檔`);
  await page.locator('.ta-period').selectOption('all');
  await says(page, /\d 筆沒算進曲線與報酬率(?!，其中)/);
  await go(page, '風險', '持股集中度');
  await says(page, '收盤，不含明細對不上的 1 檔');
  await clean(page, '少一檔');

  await step(server, 'bare');
  await until(() => text(page), (t) => t.includes(`不含明細對不上的 ${held} 檔`), '全部都沒有明細');
  assert.equal(real.state().through, through);
  for (const tab of Object.keys(SECTIONS)) { await go(page, tab); await clean(page, tab); }
  await step(server, 'mended');
  await until(() => text(page), (t) => !t.includes('明細對不上'), '明細補上了');
  assert.deepEqual(real.errors, []);
  await real.close();
});
