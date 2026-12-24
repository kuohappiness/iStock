// 畫線的觸控（畫線第 6 段，docs/tasks/drawing.md 的 DR-6-1、DR-6-3，與 backlog 給第 6 段的「手指與筆的拖動門檻」）：
// 測試頁只放 K 線面板＋真的畫線模組（drawing/page.ts，假資料、虛構代號，假伺服器在頁面裡）。
// 手指用 CDP 的 Input.dispatchTouchEvent，觸控筆用 Input.dispatchMouseEvent 的 pointerType pen（〈平台事實〉：Playwright 的滑鼠只送 mouse）。
// iPad 是電腦版的版面（layout desktop）開觸控、1180×820；手機是 layout phone。DR-6-2（真的 App 的手機個股頁）與 DR-6-3 的另一台同步在 drawing-app.e2e.ts。
// 用法：node --test apps/web/e2e/drawing-touch.e2e.ts（自己打包測試頁，不用 pnpm build:web、不用伺服器）
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright';
import type { Browser, CDPSession, Page } from 'playwright';
import type { Drawing } from '@istock/sdk';
import { buildSurfacePage, openSurfacePage } from './surface/build.ts';
import type { SurfaceBuild } from './surface/build.ts';
import type { DrawingPageConfig } from './drawing/page.ts';

const ROOT = new URL('./drawing/', import.meta.url).pathname;
let built: SurfaceBuild;
let browser: Browser;
before(async () => {
  built = await buildSurfacePage({ root: ROOT });
  browser = await chromium.launch({ args: ['--force-device-scale-factor=1.5'] });
});
after(async () => {
  await browser?.close();
  built?.dispose();
});

const { deviceScaleFactor: _ipadScale, viewport: _ipadView, ...IPAD_BASE } = devices['iPad Pro 11 landscape'];
/** iPad 橫放（P11-O 的 1180 寬）：觸控、主要的指標是手指。 */
const IPAD = { ...IPAD_BASE, viewport: { width: 1180, height: 820 } };
const PHONE = { viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true };
const style = { color: 'c1', width: 1, dash: 'solid' };
const base = { type: 'annotation', v: 0, instrument: 'SIM:9101', style, intervals: 'all', locked: false, hidden: false, revision: 1, updatedAt: 1 };

/** 第 i、j 根 K 棒開始的時間（假資料每次一樣，先開一頁讀）。 */
let starts: number[] = [];
async function barStarts(): Promise<number[]> {
  if (starts.length) return starts;
  const probe = await openSurfacePage(browser, built, { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }] } as never);
  starts = await probe.page.evaluate(() => window.D.surfaces.k1!.data()!.bars.map((b) => b.start));
  await probe.close();
  return starts;
}
/** 一條原始價格的趨勢線（第 i 根到第 j 根）。 */
const trend = (id: string, i: number, j: number, p0 = 10000, p1 = 10600, extra: Partial<Drawing> = {}): Drawing =>
  ({ ...base, id: id.repeat(32).slice(0, 32), kind: 'trend', basis: 'raw', points: [{ t: starts[i]!, p: p0 }, { t: starts[j]!, p: p1 }], ...extra }) as unknown as Drawing;
const fixedLine = (id: string, p: number, extra: Partial<Drawing> = {}): Drawing =>
  ({ ...base, id: id.repeat(32).slice(0, 32), kind: 'hline', basis: 'raw', points: [{ p }], ...extra }) as unknown as Drawing;

const open = (config: DrawingPageConfig, context: object) => openSurfacePage(browser, built, config as never, context);
const nextFrame = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const panel = (page: Page, key = 'k1') => page.locator(`.surface-panel[data-key="${key}"]`);
const inspect = async (page: Page, key = 'k1') => {
  const r = await page.evaluate((k) => window.D.layers[k]!.inspect(), key);
  assert.ok(r.loaded, '畫線的程式載入了');
  return r;
};
const loaded = (page: Page, n: number, key = 'k1') =>
  page.waitForFunction(([k, count]) => { const r = window.D.layers[k as string]!.inspect(); return r.loaded && r.items.length >= (count as number); }, [key, n] as const, { timeout: 10_000 });
const lines = (page: Page) => page.evaluate(() => window.D.server.lines());
const sentCount = (page: Page) => page.evaluate(() => window.D.server.sent.length);
const edges = (page: Page, key = 'k1') => panel(page, key).locator('.kl-chart').evaluate((e) => `${(e as HTMLElement).dataset.leftEdge}|${(e as HTMLElement).dataset.rightEdge}`);
/** 一條線兩個端點與中間（頁面上的座標）。 */
async function endpoints(page: Page, id: string, key = 'k1') {
  const r = await inspect(page, key);
  const box = await page.evaluate((k) => window.D.paneBox(k), key);
  const it = r.items.find((x) => x.id === id)!;
  const [a, b] = it.anchors.map((p) => ({ x: box.x + p!.x, y: box.y + p!.y }));
  return { a: a!, b: b!, mid: { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }, box };
}
/** 水平線在頁面上的縱座標。 */
const hlineY = async (page: Page, price: number, key = 'k1') => {
  const box = await page.evaluate((k) => window.D.paneBox(k), key);
  return box.y + await page.evaluate(([k, p]) => window.D.surfaces[k as string]!.view()!.yOf(p as number)!, [key, price] as const);
};

/** 手指（CDP 的觸控事件）：每個點可以給 id（兩根手指）。 */
function fingers(cdp: CDPSession) {
  type P = { x: number; y: number; id?: number };
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: P[]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: p.id ?? 1 })) });
  return {
    send,
    async tap(p: P) { await send('touchStart', [p]); await send('touchEnd', []); },
    async drag(from: P, to: P, steps = 8, hold = 0) {
      await send('touchStart', [from]);
      if (hold) await new Promise((r) => setTimeout(r, hold));
      for (let i = 1; i <= steps; i++) await send('touchMove', [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps, ...(from.id === undefined ? {} : { id: from.id }) }]);
      await send('touchEnd', []);
    },
    async long(p: P, ms = 700) { await send('touchStart', [p]); await new Promise((r) => setTimeout(r, ms)); await send('touchEnd', []); },
  };
}
/** 觸控筆（CDP 的滑鼠事件帶 pointerType pen）。 */
function pen(cdp: CDPSession) {
  const ev = (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number, y: number, buttons: number) =>
    cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'pen' });
  return {
    async tap(x: number, y: number, wobble = 0, hold = 0) {
      await ev('mousePressed', x, y, 1);
      if (wobble) await ev('mouseMoved', x + wobble, y, 1);
      if (hold) await new Promise((r) => setTimeout(r, hold));
      await ev('mouseReleased', x + wobble, y, 0);
    },
    async drag(from: { x: number; y: number }, to: { x: number; y: number }, steps = 8) {
      await ev('mousePressed', from.x, from.y, 1);
      for (let i = 1; i <= steps; i++) await ev('mouseMoved', from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, 1);
      await ev('mouseReleased', to.x, to.y, 0);
    },
  };
}
/** 線的文字與代號不進 log（規格 3.2：每一級的 console 都收，見 surface/build.ts 的 logs；線的文字是 NOTE）。 */
const NOTE = '自編備註甲';
const noSecrets = (logs: string[]) => { for (const e of logs) assert.doesNotMatch(e, new RegExp(`9101|9102|SIM:|${NOTE}`), `log 出現代號或線的文字：${e}`); };

test('DR-6-1 iPad（手指）：沒選工具時拖是拖圖（按在線上也是）、長按是十字線、點一下線才選取；選了才拖得動，手晃不到 10 點不改線；端點可點範圍 44 點', async () => {
  await barStarts();
  const { page, errors, logs, close } = await open({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], lines: [trend('a', 70, 100, 10000, 10600, { text: NOTE } as Partial<Drawing>)] }, IPAD);
  const cdp = await page.context().newCDPSession(page);
  const f = fingers(cdp);
  try {
    await loaded(page, 1);
    await nextFrame(page);
    const id = 'a'.repeat(32);
    let e = await endpoints(page, id);
    const info = page.getByTestId('kline-info');
    // 沒選工具、按在線上拖：拖的是圖，線沒動、沒送任何指令
    const before = await edges(page);
    const sent0 = await sentCount(page);
    await f.drag(e.mid, { x: e.mid.x + 80, y: e.mid.y }, 8);
    await nextFrame(page);
    assert.notEqual(await edges(page), before, '按在線上拖：拖的是圖');
    assert.equal(await sentCount(page), sent0, '沒送修改');
    assert.equal((await inspect(page)).selected, undefined, '拖圖不選取');
    // 長按：十字線（不選取）
    e = await endpoints(page, id);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: e.mid.x, y: e.mid.y + 60, id: 1 }] });
    await page.waitForTimeout(700);
    await page.waitForFunction(() => document.querySelector('[data-testid="kline-info"]')?.getAttribute('data-pointed') === 'true', undefined, { timeout: 3_000 });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    assert.equal(await info.getAttribute('data-pointed'), 'true', '長按出現十字線');
    assert.equal((await inspect(page)).selected, undefined, '長按不選取');
    // 點一下線：選取（電腦版的選取列出現）
    e = await endpoints(page, id);
    await f.tap({ x: e.mid.x, y: e.mid.y + 6 });
    await page.waitForFunction((x) => window.D.layers.k1!.inspect().loaded && (window.D.layers.k1!.inspect() as { selected?: string }).selected === x, id);
    assert.equal(await panel(page).locator('.dr-bar').isVisible(), true, '選取列出現');
    assert.equal((await inspect(page)).input, 'touch');
    // 點一下時手晃 8 點（滑鼠會算拖，手指 10 點以內不算）：不改線
    const sent1 = await sentCount(page);
    await f.send('touchStart', [e.mid]);
    await f.send('touchMove', [{ x: e.mid.x + 5, y: e.mid.y + 3 }]);
    await f.send('touchMove', [{ x: e.mid.x + 7, y: e.mid.y + 4 }]);
    await f.send('touchEnd', []);
    await page.waitForTimeout(200);
    assert.equal(await sentCount(page), sent1, '手晃不到 10 點：沒送修改（backlog 第 4 段留給第 6 段）');
    // 選了之後按在線上拖：拖線，圖不動
    const still = await edges(page);
    await f.drag(e.mid, { x: e.mid.x, y: e.mid.y + 40 }, 8);
    await page.waitForFunction((n) => window.D.server.sent.length > n, sent1);
    assert.equal(await edges(page), still, '拖線時圖不動');
    const moved = (await lines(page)).find((d) => d.id === id)!;
    assert.ok(moved.points[0]!.p < 10000 && moved.points[1]!.p < 10600, `整條往下（價格變低）：${JSON.stringify(moved.points.map((p) => p.p))}`);
    // 端點：離端點 18 點按下去（滑鼠要 6 點以內）拖的是那一個端點
    e = await endpoints(page, id);
    const sent2 = await sentCount(page);
    await f.drag({ x: e.b.x + 12, y: e.b.y - 13 }, { x: e.b.x + 12, y: e.b.y - 73 }, 8);
    await page.waitForFunction((n) => window.D.server.sent.length > n, sent2);
    const after = await endpoints(page, id);
    assert.ok(Math.abs(after.a.y - e.a.y) < 1 && Math.abs(after.a.x - e.a.x) < 1, '另一端沒動');
    assert.ok(after.b.y < e.b.y - 40, `拖的端點往上了：${e.b.y} → ${after.b.y}`);
    // 點旁邊的空白：取消選取
    await f.tap({ x: e.box.x + 40, y: e.box.y + e.box.height - 30 });
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { selected?: string }).selected === undefined);
    noSecrets(logs);
    assert.deepEqual(errors, []);
  } finally { await cdp.detach(); await close(); }
});

test('iPad 用手指畫：工具列按鈕 36 點；按下去就畫、圖不動；「取消」「完成」兩顆；捏合（第二根手指）丟掉畫到一半的、工具還在；滑鼠選工具不出現那兩顆', async () => {
  await barStarts();
  const { page, errors, logs, close } = await open({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }] }, IPAD);
  const cdp = await page.context().newCDPSession(page);
  const f = fingers(cdp);
  try {
    const btn = panel(page).locator('.dr-tool[data-tool="trend"]');
    assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'iPad 模擬：主要的指標是手指');
    const size = (await btn.boundingBox())!;
    assert.ok(Math.abs(size.width - 36) < 0.5 && Math.abs(size.height - 36) < 0.5, `工具列按鈕 36 點：${size.width}×${size.height}`);
    // 手指點工具：亮起來、出現「取消」「完成」
    const b = await btn.boundingBox();
    await f.tap({ x: b!.x + 18, y: b!.y + 18 });
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.tool === 'trend'; });
    const done = panel(page).locator('.dr-done');
    await done.waitFor({ state: 'visible' });
    assert.deepEqual(await done.locator('button').allTextContents(), ['取消', '完成']);
    assert.ok(((await done.locator('button').first().boundingBox())!.height) >= 44, '44 點高');
    // 按下去拖過去就畫：圖不動，放開存一條、工具放掉、兩顆收起來
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const before = await edges(page);
    await f.drag({ x: box.x + 400, y: box.y + 300 }, { x: box.x + 600, y: box.y + 200 }, 10);
    await page.waitForFunction(() => window.D.server.lines().length === 1);
    assert.equal(await edges(page), before, '畫線時圖不動');
    assert.equal((await inspect(page)).tool, undefined);
    await done.waitFor({ state: 'hidden' });
    // 點兩下畫（點一下起點、再點一下終點）
    await f.tap({ x: b!.x + 18, y: b!.y + 18 });
    await done.waitFor({ state: 'visible' });
    await f.tap({ x: box.x + 300, y: box.y + 350 });
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { creating?: boolean }).creating === true);
    await f.tap({ x: box.x + 500, y: box.y + 260 });
    await page.waitForFunction(() => window.D.server.lines().length === 2);
    // 捏合：選工具、一根手指按著拖一段，第二根手指放上去 → 畫到一半的丟掉、工具還在，沒有多一條
    await f.tap({ x: b!.x + 18, y: b!.y + 18 });
    await done.waitFor({ state: 'visible' });
    const p0 = { x: box.x + 350, y: box.y + 250, id: 1 };
    await f.send('touchStart', [p0]);
    await f.send('touchMove', [{ ...p0, x: p0.x + 40 }]);
    await f.send('touchMove', [{ ...p0, x: p0.x + 80 }]);
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { creating?: boolean }).creating === true);
    await f.send('touchStart', [{ ...p0, x: p0.x + 80 }, { x: p0.x - 120, y: p0.y + 40, id: 2 }]);
    await f.send('touchMove', [{ ...p0, x: p0.x + 110 }, { x: p0.x - 150, y: p0.y + 40, id: 2 }]);
    await f.send('touchEnd', []);
    await nextFrame(page);
    let r = await inspect(page);
    assert.equal(r.creating, false, '捏合：畫到一半的丟掉');
    assert.equal(r.tool, 'trend', '工具還在');
    assert.equal((await lines(page)).length, 2, '沒有多一條');
    // 點了起點（還沒點終點）時捏合：一樣丟掉畫到一半的、工具還在
    await f.tap({ x: box.x + 300, y: box.y + 300 });
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { creating?: boolean }).creating === true);
    await f.send('touchStart', [{ x: box.x + 420, y: box.y + 260, id: 1 }]);
    await f.send('touchStart', [{ x: box.x + 420, y: box.y + 260, id: 1 }, { x: box.x + 220, y: box.y + 300, id: 2 }]);
    await f.send('touchMove', [{ x: box.x + 440, y: box.y + 260, id: 1 }, { x: box.x + 200, y: box.y + 300, id: 2 }]);
    await f.send('touchEnd', []);
    await nextFrame(page);
    r = await inspect(page);
    assert.equal(r.creating, false, '點了起點之後捏合：畫到一半的丟掉');
    assert.equal(r.tool, 'trend', '工具還在');
    assert.equal((await lines(page)).length, 2, '沒有多一條');
    // 「取消」：放掉工具（沒有畫到一半的）
    await done.locator('button', { hasText: '取消' }).tap();
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { tool?: string }).tool === undefined);
    await done.waitFor({ state: 'hidden' });
    // 點了起點再按「取消」：只丟畫到一半的、工具還在；「完成」：只有一點存不了，放掉工具
    await f.tap({ x: b!.x + 18, y: b!.y + 18 });
    await f.tap({ x: box.x + 300, y: box.y + 300 });
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { creating?: boolean }).creating === true);
    await done.locator('button', { hasText: '取消' }).tap();
    r = await inspect(page);
    assert.equal(r.creating, false);
    assert.equal(r.tool, 'trend', '取消第一次：工具還在');
    // 點起點時手晃了 9 點（10 點以內，算點一下）：放開的位置不算第二點（查核必修 2：之前會存出一條很短的線）
    await f.send('touchStart', [{ x: box.x + 300, y: box.y + 300 }]);
    await f.send('touchMove', [{ x: box.x + 306, y: box.y + 300 }]);
    await f.send('touchMove', [{ x: box.x + 309, y: box.y + 300 }]);
    await f.send('touchEnd', []);
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { creating?: boolean }).creating === true);
    await done.locator('button', { hasText: '完成' }).tap();
    r = await inspect(page);
    assert.equal(r.tool, undefined, '完成：放掉工具');
    assert.equal((await lines(page)).length, 2, '只有一點：不存');
    // 連點兩下鎖住的工具（連續畫）：畫兩條之後按「完成」結束
    await btn.dblclick();
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { tool?: string }).tool === 'trend');
    assert.equal(await done.isVisible(), false, '滑鼠選的工具：不出現「取消」「完成」（電腦有鍵盤）');
    // 接著用手指點起點：那兩顆出現（看的是上一下）；「完成」連鎖住的工具也放掉
    await f.tap({ x: box.x + 300, y: box.y + 300 });
    await done.waitFor({ state: 'visible' });
    assert.equal((await inspect(page)).input, 'touch');
    await done.locator('button', { hasText: '完成' }).tap();
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { tool?: string }).tool === undefined);
    assert.equal((await lines(page)).length, 2, '只有一點：不存');
    noSecrets(logs);
    assert.deepEqual(errors, []);
  } finally { await cdp.detach(); await close(); }
});

test('觸控筆：照手指算點一下（晃 8 點也算、太久不算）；選取中的線，筆晃一點不改線、拖過 10 點才拖；手指按著時筆按在線上不問畫線；懸空移去按「完成」不存', async () => {
  await barStarts();
  const { page, errors, logs, close } = await open({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], lines: [fixedLine('b', 10500, { text: NOTE } as Partial<Drawing>)] }, IPAD);
  const cdp = await page.context().newCDPSession(page);
  const p = pen(cdp);
  const f = fingers(cdp);
  try {
    await loaded(page, 1);
    await nextFrame(page);
    const id = 'b'.repeat(32);
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const x = box.x + box.width / 2;
    let y = await hlineY(page, 105);
    // 筆按著太久（0.4 秒）：不算點一下
    await p.tap(x, y, 0, 400);
    await nextFrame(page);
    assert.equal((await inspect(page)).selected, undefined, '筆按太久不算點一下');
    // 筆點一下、晃了 8 點（滑鼠只容許 4 點）：照樣選取
    await p.tap(x, y, 8);
    await page.waitForFunction((v) => (window.D.layers.k1!.inspect() as { selected?: string }).selected === v, id);
    assert.equal((await inspect(page)).input, 'pen');
    // 選取中：筆晃 7 點放開，不改線
    const sent0 = await sentCount(page);
    y = await hlineY(page, 105);
    await p.tap(x, y, 7);
    await page.waitForTimeout(200);
    assert.equal(await sentCount(page), sent0, '筆晃不到 10 點：沒送修改');
    // 拖 40 點：拖線
    await p.drag({ x, y }, { x, y: y + 40 });
    await page.waitForFunction((n) => window.D.server.sent.length > n, sent0);
    assert.ok((await lines(page))[0]!.points[0]!.p < 10500, '拖下去了');
    // 手指先按著（拖圖），筆再按在線上：不問畫線（線不動、不送）
    const sent1 = await sentCount(page);
    y = await hlineY(page, (await lines(page))[0]!.points[0]!.p / 100);
    // 手指按在圖的左下（不在工具列、選取列上）
    await f.send('touchStart', [{ x: box.x + 200, y: box.y + box.height - 40, id: 3 }]);
    await f.send('touchMove', [{ x: box.x + 230, y: box.y + box.height - 40, id: 3 }]);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen' });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: y + 30, button: 'left', buttons: 1, pointerType: 'pen' });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: y + 30, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen' });
    await f.send('touchEnd', []);
    await page.waitForTimeout(200);
    assert.equal(await sentCount(page), sent1, '手指按著時筆按在線上：不拖線');
    // 筆懸空（Apple Pencil 的懸停）：點工具、點起點（晃 9 點）、懸空一路移到「完成」再用筆按：
    // 懸空的路上不是終點，不存（查核第 2 輪必修 1：之前存出一條拉到按鈕邊的線），工具放掉
    const n = (await lines(page)).length;
    const tb = (await panel(page).locator('.dr-tool[data-tool="trend"]').boundingBox())!;
    const hover = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
      for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8, button: 'none', buttons: 0, pointerType: 'pen' });
    };
    await p.tap(tb.x + 18, tb.y + 18);
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { tool?: string }).tool === 'trend');
    const done = panel(page).locator('.dr-done');
    await done.waitFor({ state: 'visible' });
    await p.tap(box.x + 300, box.y + 400, 9);
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { creating?: boolean }).creating === true);
    const ok = (await done.locator('button', { hasText: '完成' }).boundingBox())!;
    const okAt = { x: ok.x + ok.width / 2, y: ok.y + ok.height / 2 };
    await hover({ x: box.x + 309, y: box.y + 400 }, okAt);
    await p.tap(okAt.x, okAt.y);
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { tool?: string }).tool === undefined);
    await page.waitForTimeout(200);
    assert.equal((await lines(page)).length, n, '懸空移去按「完成」：不存');
    // 點起點、懸空移到終點（看得到預覽）、再點一下：存這一條
    await p.tap(tb.x + 18, tb.y + 18);
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { tool?: string }).tool === 'trend');
    await p.tap(box.x + 300, box.y + 400);
    await hover({ x: box.x + 300, y: box.y + 400 }, { x: box.x + 520, y: box.y + 300 });
    await p.tap(box.x + 520, box.y + 300);
    await page.waitForFunction((count) => window.D.server.lines().length === count + 1, n);
    assert.equal((await inspect(page)).tool, undefined, '畫好：放掉工具');
    noSecrets(logs);
    assert.deepEqual(errors, []);
  } finally { await cdp.detach(); await close(); }
});

test('工具列下半在觸控螢幕 1180 寬以下、或 K 線那一格放不下時收成「⋯」：有藏起來的線時出現，點了展開「顯示 N」；寬的、滑鼠的電腦直接排在下面', async () => {
  await barStarts();
  const hidden = fixedLine('c', 10300, { hidden: true });
  // 最後一種：寬的滑鼠電腦但 K 線那一格矮（整排放不下）：也收起來（查核建議 6：只看寬度時 iPad Pro 11 吋 1194 寬不收、加了工具會被切掉）
  const cases = [[{ ...IPAD }, true], [{ ...IPAD, viewport: { width: 1366, height: 1024 } }, false], [{ viewport: { width: 1100, height: 900 } }, false], [{ viewport: { width: 1366, height: 200 } }, true]] as const;
  for (const [context, collapsed] of cases) {
    const width = `${context.viewport.width}×${context.viewport.height}`;
    const { page, errors, close } = await open({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], lines: [hidden] }, context);
    try {
      await page.waitForFunction(() => window.D.layers.k1!.inspect().loaded);
      const more = panel(page).locator('.dr-more');
      const unhide = panel(page).locator('.dr-unhide');
      await page.waitForFunction(() => document.querySelector('.dr-unhide')?.textContent === '顯示 1');
      if (collapsed) {
        assert.equal(await more.isVisible(), true, `${width}：「⋯」出現`);
        assert.equal(await unhide.isVisible(), false, '收起來');
        await more.click();
        assert.equal(await unhide.isVisible(), true, '點了展開');
        await unhide.click();
        await page.waitForFunction(() => window.D.server.lines()[0]?.hidden === false);
        // 下半還有吸附、鎖定全部等（第 5 段）：「⋯」留著，「顯示 N」不見
        await unhide.waitFor({ state: 'hidden' });
      } else {
        assert.equal(await more.isVisible(), false, `${width}：沒有「⋯」`);
        assert.equal(await unhide.isVisible(), true, '直接排在工具列下面');
      }
      assert.deepEqual(errors, []);
    } finally { await close(); }
  }
});

test('窄的 K 線（iPad 直放、兩張並排）：「取消」「完成」不蓋住選取列', async () => {
  await barStarts();
  // 測試頁沒有 viewport 的 meta（iPad 模擬會排成 980 寬）：直接把放圖的地方縮窄
  for (const width of [520, 400]) {
    const { page, errors, close } = await open({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], lines: [trend('a', 70, 100)] }, IPAD);
    const cdp = await page.context().newCDPSession(page);
    const f = fingers(cdp);
    try {
      await loaded(page, 1);
      await page.evaluate((w) => { document.getElementById('root')!.style.width = `${w}px`; }, width);
      await page.waitForFunction((w) => window.D.paneBox('k1').width < w, width);
      await nextFrame(page);
      // 手指連點兩下工具（鎖住、連續畫），畫一條：畫好的那條選取著（選取列）、工具還在（「取消」「完成」），兩列都在
      const tb = (await panel(page).locator('.dr-tool[data-tool="trend"]').boundingBox())!;
      await f.tap({ x: tb.x + 18, y: tb.y + 18 });
      await f.tap({ x: tb.x + 18, y: tb.y + 18 });
      await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { tool?: string }).tool === 'trend');
      const box = await page.evaluate(() => window.D.paneBox('k1'));
      await f.drag({ x: box.x + box.width * 0.3, y: box.y + 300 }, { x: box.x + box.width * 0.6, y: box.y + 220 }, 8);
      await page.waitForFunction(() => window.D.server.lines().length === 2);
      const bar = panel(page).locator('.dr-bar');
      const done = panel(page).locator('.dr-done');
      await bar.waitFor({ state: 'visible' });
      await done.waitFor({ state: 'visible' });
      const a = (await bar.boundingBox())!;
      const b = (await done.boundingBox())!;
      const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      assert.equal(overlap, false, `${width}：不重疊（選取列 ${a.x}～${a.x + a.width}、${a.y}～${a.y + a.height}；兩顆 ${b.x}～${b.x + b.width}、${b.y}～${b.y + b.height}）`);
      assert.deepEqual(errors, []);
    } finally { await cdp.detach(); await close(); }
  }
});

test('DR-6-3（測試頁）手機：點一下線選取、出現「隱藏／刪除」、其他線退成 60%；刪除送伺服器、「復原」救回；隱藏也能復原；鎖定的不能刪；拖線拖的是圖', async () => {
  await barStarts();
  const lock = fixedLine('e', 9600, { locked: true });
  // 用第 5 色（紫）：第 1 色（青）在淺色底和跌的 K 棒接近，線壓在 K 棒上時會把 K 棒也數進去（CI 上數到 21 → 14）
  const other = trend('f', 70, 100, 10000, 10600, { style: { color: 'c5', width: 1, dash: 'solid' } });
  const { page, errors, logs, close } = await open({ layout: 'phone', panels: [{ key: 'k1', instrument: 'SIM:9101' }], lines: [fixedLine('d', 10400, { text: NOTE } as Partial<Drawing>), other, lock] }, PHONE);
  const cdp = await page.context().newCDPSession(page);
  const f = fingers(cdp);
  try {
    await loaded(page, 3);
    await nextFrame(page);
    const id = 'd'.repeat(32);
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const x = box.x + 40;
    const bar = panel(page).locator('.dr-phone-bar');
    assert.equal(await panel(page).locator('.dr-tools').isVisible(), false, '手機沒有工具列');
    // 按在線上拖：拖的是圖，線不動
    const before = await edges(page);
    let y = await hlineY(page, 104);
    await f.drag({ x: x + 100, y }, { x: x + 220, y: y + 30 }, 8);
    await nextFrame(page);
    assert.notEqual(await edges(page), before, '手機按在線上拖：拖的是圖');
    assert.equal(await page.evaluate(() => window.D.server.sent.length), 0, '沒送任何指令');
    // 其他線（趨勢線）中間的顏色：選取前
    const t = await endpoints(page, 'f'.repeat(32));
    // 線的顏色（不透明、接近第 5 色）的點有幾個：退成 60% 之後和底色混在一起，就不算。
    // 沿著線取 9 個地方加起來（只看中間一點時，CI 上那一點剛好落在 K 棒附近，只數到 2 點，分不出來）
    const ink = () => page.evaluate(([ax, ay, bx2, by2, ox, oy]) => {
      let n = 0;
      for (let i = 1; i <= 9; i++) n += window.D.lineInk('k1', ax! + ((bx2! - ax!) * i) / 10 - ox!, ay! + ((by2! - ay!) * i) / 10 - oy!, 3, 'pane', '--draw-5');
      return n;
    }, [t.a.x, t.a.y, t.b.x, t.b.y, box.x, box.y] as const);
    const bright = await ink();
    assert.ok(bright >= 10, `趨勢線畫在畫布上：${bright}`);
    // 點一下線：選取、出現「隱藏／刪除」
    y = await hlineY(page, 104);
    await f.tap({ x, y: y + 8 });
    await page.waitForFunction((v) => (window.D.layers.k1!.inspect() as { selected?: string }).selected === v, id);
    await bar.waitFor({ state: 'visible' });
    assert.deepEqual(await bar.locator('button').allTextContents(), ['收起價格', '隱藏', '刪除']);
    // 右側的價格：這一條收起、再顯示（只有這台，不送伺服器）
    const prices = () => page.evaluate(() => (window.D.layers.k1!.inspect() as { priceLabels: unknown[] }).priceLabels.length);
    const shown = await prices();
    const sentBefore = await page.evaluate(() => window.D.server.sent.length);
    await bar.locator('.dr-phone-price').tap();
    assert.equal(await prices(), shown - 1);
    assert.equal(await bar.locator('.dr-phone-price').textContent(), '顯示價格');
    await bar.locator('.dr-phone-price').tap();
    assert.equal(await prices(), shown);
    assert.equal(await page.evaluate(() => window.D.server.sent.length), sentBefore, '不送伺服器');
    await nextFrame(page);
    const dim = await ink();
    assert.ok(dim * 2 < bright, `其他線退淡：${bright} → ${dim}`);
    // 選取中的線上拖：手機不能拖線，拖的還是圖
    const sent0 = await page.evaluate(() => window.D.server.sent.length);
    const before2 = await edges(page);
    await f.drag({ x: x + 100, y: y + 8 }, { x: x + 180, y: y + 40 }, 8);
    await nextFrame(page);
    assert.notEqual(await edges(page), before2, '選取中的線上拖：拖的是圖');
    assert.equal(await page.evaluate(() => window.D.server.sent.length), sent0, '線沒動');
    // 刪除：伺服器那一條刪掉，底部「已刪除 1 條　復原」
    await bar.locator('button', { hasText: '刪除' }).tap();
    await page.waitForFunction((v) => !window.D.server.lines().some((d) => d.id === v), id);
    const undo = panel(page).locator('.dr-undo');
    await undo.waitFor({ state: 'visible' });
    assert.match((await undo.textContent())!, /已刪除 1 條/);
    assert.equal(await bar.isVisible(), false);
    await undo.locator('button', { hasText: '復原' }).tap();
    assert.equal(await undo.isVisible(), false, '按了「復原」馬上收起來');
    await page.waitForFunction((v) => window.D.server.lines().some((d) => d.id === v && !d.hidden), id);
    // 隱藏：也能復原
    y = await hlineY(page, 104);
    await f.tap({ x, y });
    await bar.waitFor({ state: 'visible' });
    await bar.locator('button', { hasText: '隱藏' }).tap();
    await page.waitForFunction((v) => window.D.server.lines().find((d) => d.id === v)?.hidden === true, id);
    assert.match((await undo.textContent())!, /已隱藏 1 條/);
    await undo.locator('button', { hasText: '復原' }).tap();
    await page.waitForFunction((v) => window.D.server.lines().find((d) => d.id === v)?.hidden === false, id);
    // 刪了之後換股：「復原」收起來（上一步是每一檔各自的）
    y = await hlineY(page, 104);
    await f.tap({ x, y });
    await bar.waitFor({ state: 'visible' });
    await bar.locator('button', { hasText: '刪除' }).tap();
    await undo.waitFor({ state: 'visible' });
    // 「復原」還在時選另一條再刪（查核必修 1：之前「復原」蓋住「刪除」，按下去救回上一條）
    const fid = 'f'.repeat(32);
    await f.tap((await endpoints(page, fid)).mid);
    await bar.waitFor({ state: 'visible' });
    assert.equal(await undo.isVisible(), true, '復原留著');
    const del = (await bar.locator('button', { hasText: '刪除' }).boundingBox())!;
    assert.equal(await page.evaluate(([px, py]) => document.elementFromPoint(px!, py!)?.textContent, [del.x + del.width / 2, del.y + del.height / 2] as const), '刪除', '「刪除」上面沒有東西蓋住');
    await f.tap({ x: del.x + del.width / 2, y: del.y + del.height / 2 });
    await page.waitForFunction((v) => !window.D.server.lines().some((d) => d.id === v), fid);
    assert.equal((await lines(page)).some((d) => d.id === id), false, '上一條沒被救回來');
    await page.evaluate(() => window.D.setInstrument('k1', 'SIM:9102'));
    await page.waitForFunction(() => window.D.layers.k1!.inspect().loaded && (window.D.layers.k1!.inspect() as { instrument?: string }).instrument === 'SIM:9102');
    assert.equal(await undo.isVisible(), false, '換股：「復原」馬上收起來（不是等 10 秒）');
    await page.evaluate(() => window.D.setInstrument('k1', 'SIM:9101'));
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.instrument === 'SIM:9101' && r.items.length === 1; });
    await nextFrame(page);
    // 鎖定的線：刪除按不了
    y = await hlineY(page, 96);
    await f.tap({ x, y });
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { selected?: string }).selected === 'e'.repeat(32));
    assert.equal(await bar.locator('button', { hasText: '刪除' }).isDisabled(), true, '鎖定的不能刪');
    // 點空白：取消選取、列收起來
    await f.tap({ x: box.x + box.width / 2, y: box.y + 12 });
    await page.waitForFunction(() => (window.D.layers.k1!.inspect() as { selected?: string }).selected === undefined);
    await bar.waitFor({ state: 'hidden' });
    noSecrets(logs);
    assert.deepEqual(errors, []);
  } finally { await cdp.detach(); await close(); }
});
