// 圖面（畫線第 3 段，docs/tasks/drawing.md 的 DR-3-1～DR-3-4，與 backlog 第 1 段留給第 3 段的那一列）：
// 只放 K 線面板的測試頁（surface/page.ts，假資料、虛構代號），登記一個測試用的小圖層，讀畫布的像素。
// 像素比用 Chromium 的 --force-device-scale-factor=1.5（無頭模式下 Playwright 的 deviceScaleFactor 不改畫布的實際點數，〈平台事實〉）。
// 用法：node --test apps/web/e2e/surface.e2e.ts（自己打包測試頁，不用 pnpm build:web、不用伺服器）
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { buildSurfacePage, openSurfacePage } from './surface/build.ts';
import type { SurfaceBuild } from './surface/build.ts';
import type { LayerConfig, PageConfig } from './surface/page.ts';

let built: SurfaceBuild;
let browser: Browser;
before(async () => {
  built = await buildSurfacePage();
  browser = await chromium.launch({ args: ['--force-device-scale-factor=1.5'] });
});
after(async () => {
  await browser?.close();
  built?.dispose();
});

const ONE = (layers: LayerConfig[] = [], instrument = 'SIM:9101'): PageConfig => ({ layout: 'desktop', panels: [{ key: 'k1', instrument }], layers });
/** K 線那一格（CSS 像素）在頁面上的左上角。 */
const paneOrigin = (page: Page, key = 'k1') => page.evaluate((k) => {
  const r = window.T.canvases(k).pane.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}, key);
const holder = (page: Page, key = 'k1') => page.locator(`.surface-panel[data-key="${key}"] .kl-chart`);
const edges = async (page: Page, key = 'k1') => ({ left: await holder(page, key).getAttribute('data-left-edge'), right: await holder(page, key).getAttribute('data-right-edge') });
/** 沒有圖層時 K 線那一格的序列：K 棒 1、預先建好的均線 8、兩張同步時對齊用的 1（成交量在另一格；改之前就是這麼多）。 */
const BASE_SERIES = 10;
const nextFrame = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const log = (page: Page, key = 'k1', n = 0) => page.evaluate(([k, i]) => window.T.logs[k!]![Number(i)]!, [key, String(n)] as const);
/** 圖層算的水平線在第幾個 CSS 像素（縱座標）。 */
const hlineY = (page: Page, price: number, key = 'k1') => page.evaluate(([k, p]) => window.T.surfaces[k as string]!.view()!.yOf(p as number)!, [key, price] as const);
type Sample = { vx?: number; candle?: number; expectX: number; priceY?: number; timeX?: number; expectPriceY?: number; expectTimeX?: number; barSpacing: number };

test('DR-3-1 測試圖層畫的水平線在 150% 縮放下是一個實際的點寬（讀畫布的像素，上下沒有半透明的邊）', async () => {
  const { page, errors, close } = await openSurfacePage(browser, built, ONE([{ hline: 125, hlineFrom: 10, hlineTo: 60, topLine: 100 }]));
  try {
    const col = await page.evaluate(() => window.T.hlineColumn('k1', 30));
    assert.equal(col.ratio.x, 1.5, '畫布的像素比是 1.5');
    assert.deepEqual(col.rows, col.strong, '只有實心的那一列，沒有半透明的鄰列');
    assert.equal(col.rows.length, 1, `水平線佔 ${col.rows.length} 列：${JSON.stringify(col)}`);
    assert.equal(col.rows[0]! + 0.5, col.expect, '在圖層算的位置');
    // drawTop 畫在十字線那一張畫布，同樣一個實際的點寬；K 棒那一張沒有
    const yellow = await page.evaluate(() => {
      const rows = (c: HTMLCanvasElement) => {
        const d = c.getContext('2d')!.getImageData(45, 0, 1, c.height).data;
        const out: number[] = [];
        for (let y = 0; y < c.height; y++) if (d[y * 4]! > 200 && d[y * 4 + 1]! > 200 && d[y * 4 + 2]! < 60) out.push(y);
        return out;
      };
      const { pane, paneTop } = window.T.canvases('k1');
      const v = window.T.surfaces.k1!.view()!;
      return { main: rows(pane), top: rows(paneTop), expect: Math.round(v.yOf(100)! * 1.5) };
    });
    assert.deepEqual(yellow.main, [], 'drawTop 不畫在 K 棒那一張');
    assert.deepEqual(yellow.top, [yellow.expect], `drawTop 畫在十字線那一張、一個點寬：${JSON.stringify(yellow)}`);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('DR-3-2、DR-3-4 滾輪縮放、拖圖時，圖層的線、軸標籤和 K 棒在同一格更新（每一下之後的第一格就讀）', async () => {
  const K = 100;
  const { page, errors, close } = await openSurfacePage(browser, built, ONE([{ vline: K, vlineTo: 16, priceLabel: 100, timeLabel: K }]));
  try {
    const check = (s: Sample, what: string) => {
      assert.ok(s.vx !== undefined && s.candle !== undefined, `${what}：找得到垂直線與 K 棒 ${JSON.stringify(s)}`);
      assert.ok(Math.abs(s.vx - s.candle) <= 0.5, `${what}：垂直線和第 ${K} 根 K 棒的中心差 ${s.vx - s.candle} 點`);
      assert.ok(Math.abs(s.vx - s.expectX) <= 1, `${what}：垂直線在這一格的畫面算的位置`);
      assert.ok(s.timeX !== undefined && Math.abs(s.timeX - s.expectTimeX!) <= 1.5, `${what}：時間軸標籤在這一格的位置 ${s.timeX} / ${s.expectTimeX}`);
      assert.ok(s.priceY !== undefined && Math.abs(s.priceY - s.expectPriceY!) <= 1.5, `${what}：價格軸標籤在這一格的位置 ${s.priceY} / ${s.expectPriceY}`);
    };
    const xs: number[] = [];
    for (let i = 0; i < 8; i++) {
      const s = await page.evaluate(([d]) => window.T.wheelAndSample('k1', 100, d!, { x: 300, y: 250 }), [i % 2 ? -150 : 150]) as Sample;
      check(s, `第 ${i + 1} 下滾輪`);
      xs.push(s.vx!);
    }
    assert.ok(new Set(xs).size >= 4, `縮放真的讓第 ${K} 根移動了：${xs.join(',')}`);
    // 拖圖：價格區間跟著看到的 K 棒變，價格軸標籤也要同一格到新的位置（先放大，拖得動）
    // 放大到約 25 根，拖兩三根價格區間就會變
    for (let i = 0; i < 16; i++) await page.evaluate(() => window.T.wheelAndSample('k1', 100, -300, { x: 300, y: 250 }));
    const ys: number[] = [];
    const o = await page.evaluate(() => { const r = window.T.canvases('k1').pane.getBoundingClientRect(); return { x: r.left, y: r.top }; });
    for (let i = 0; i < 4; i++) {
      const dx = i % 2 ? -150 : 200;
      // 從離第 K 根 300 點的地方抓：被拖的那根跟著游標走，十字線的時間標籤不能蓋到測試的標籤
      const kx = await page.evaluate(([k]) => window.T.surfaces.k1!.view()!.xOf(k!), [K]);
      const from = kx > 350 ? kx - 300 : kx + 300;
      await page.mouse.move(o.x + from, o.y + 250);
      await page.mouse.down();
      for (let j = 1; j < 4; j++) await page.mouse.move(o.x + from + (dx * j) / 4, o.y + 250);
      await page.evaluate(() => window.T.sampleAfterNextMove('k1', 100));
      await page.mouse.move(o.x + from + dx, o.y + 250);
      const s = await page.evaluate(() => window.T.pending) as Sample;
      await page.mouse.up();
      check(s, `第 ${i + 1} 次拖圖`);
      ys.push(s.priceY!);
    }
    assert.ok(new Set(ys).size >= 2, `拖圖讓價格軸標籤移動了：${ys.join(',')}`);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('DR-3-3 圖層要走這一下時拖動不移動圖、不出十字線；沒要時照原本拖圖、出十字線；點一下與游標', async () => {
  const { page, errors, close } = await openSurfacePage(browser, built, ONE([{ hline: 125, claimNear: 6, cursor: 'grab' }]));
  try {
    const o = await paneOrigin(page);
    const y = o.y + await hlineY(page, 125);
    const info = page.getByTestId('kline-info');
    // 游標停在線上：十字線照樣出來（只是停著），游標換成圖層說的樣子
    await page.mouse.move(o.x + 300, y);
    await nextFrame(page);
    assert.equal(await info.getAttribute('data-pointed'), 'true', '游標停著時照樣有十字線');
    assert.equal(await page.evaluate(([x, yy]) => getComputedStyle(document.elementFromPoint(x!, yy!)!).cursor, [o.x + 300, y]), 'grab');
    const before = await edges(page);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) await page.mouse.move(o.x + 300 + i * 40, y + i * 3);
    await nextFrame(page);
    assert.equal(await info.getAttribute('data-pointed'), 'false', '拿走的這一下沒有十字線');
    await page.mouse.up();
    await nextFrame(page);
    assert.deepEqual(await edges(page), before, '圖沒有被拖');
    const l = await log(page);
    assert.equal(l.down.length, 1);
    assert.equal(l.down[0]!.kind, 'mouse');
    assert.ok(l.move.length >= 3, `移動交給圖層 ${l.move.length} 次`);
    assert.ok(Math.abs(l.move.at(-1)!.x - (300 + 240)) <= 1, '最後一次移動是最新的位置');
    assert.equal(l.up.length, 1);
    assert.equal(l.tap.length, 0, '拿走的那一下不算點一下');
    // 右鍵按在線上：不問圖層（照原本的）
    await page.mouse.move(o.x + 300, y);
    await page.mouse.down({ button: 'right' });
    await page.mouse.up({ button: 'right' });
    assert.equal((await log(page)).down.length, 1, '右鍵不問圖層');
    // 游標移出 K 線那一格（到價格軸）：告訴圖層 leave，移上去變亮的要收掉
    const leaves = (await log(page)).leave;
    await page.mouse.move(o.x + o.width + 20, y);
    assert.equal((await log(page)).leave, leaves + 1, '移出那一格叫一次 leave');
    await page.mouse.move(o.x + o.width + 30, y);
    assert.equal((await log(page)).leave, leaves + 1, '已經在外面不再叫');
    // 沒按在線上：照原本拖圖（先放大，拖得動）
    for (let i = 0; i < 4; i++) await page.evaluate(() => window.T.wheelAndSample('k1', 100, -300, { x: 300, y: 250 }));
    const zoomed = await edges(page);
    // 離線 60 點（圖層只要 10 點內的），還在圖裡
    await page.mouse.move(o.x + 300, y + 60);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) await page.mouse.move(o.x + 300 + i * 40, y + 60);
    await page.mouse.up();
    await nextFrame(page);
    assert.notDeepEqual(await edges(page), zoomed, '沒要的照樣拖圖');
    assert.equal((await log(page)).down.length, 1);
    // 點一下（沒怎麼動）：問圖層 tap，圖照樣收到
    await page.mouse.click(o.x + 200, o.y + 200);
    await nextFrame(page);
    const tapped = await log(page);
    assert.equal(tapped.tap.length, 1);
    assert.equal(tapped.tap[0]!.kind, 'mouse');
    assert.ok(Math.abs(tapped.tap[0]!.x - 200) <= 1 && Math.abs(tapped.tap[0]!.y - 200) <= 1, 'K 線那一格的座標');
    // 按在價格軸上不問圖層
    await page.mouse.click(o.x + o.width + 20, y);
    assert.equal((await log(page)).down.length, 1);
    // 左右鍵一起按、最後放開右鍵：不算點一下
    await page.mouse.move(o.x + 200, o.y + 200);
    await page.mouse.down();
    await page.mouse.down({ button: 'right' });
    await page.mouse.up();
    await page.mouse.up({ button: 'right' });
    assert.equal((await log(page)).tap.length, 1, '放開右鍵不算點一下');
    // 按下去被拿走：每一層收到 leave（移上去變亮的收掉）
    await page.mouse.move(o.x + 300, y);
    let before2 = await log(page);
    await page.mouse.down();
    assert.equal((await log(page)).leave, before2.leave + 1, '拿走時叫 leave');
    // 拿走中視窗失去焦點：取消，之後的移動不再給它
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.mouse.move(o.x + 340, y);
    await page.mouse.up();
    let after = await log(page);
    assert.equal(after.cancel, before2.cancel + 1, '失去焦點取消拿走的那一下');
    assert.equal(after.move.length, before2.move.length, '取消之後沒有移動');
    assert.equal(after.up.length, before2.up.length);
    // 拿走中收到「滑鼠沒按著」的移動（放開沒送到）：取消
    before2 = after;
    await page.mouse.move(o.x + 300, y);
    await page.mouse.down();
    await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, isPrimary: true })));
    after = await log(page);
    assert.equal(after.cancel, before2.cancel + 1, '滑鼠沒按著就取消');
    await page.mouse.up();
    assert.equal((await log(page)).up.length, before2.up.length, '取消之後的放開不給圖層');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('DR-3-3 手機（手指）：按在線上拖不動圖；沒按在線上照樣拖圖；很快點一下是 tap、長按不是；放上第二根手指取消', async () => {
  const config: PageConfig = { layout: 'phone', panels: [{ key: 'k1', instrument: 'SIM:9101' }], layers: [{ hline: 125, claimNear: 10 }] };
  const { page, errors, close } = await openSurfacePage(browser, built, config, { viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true });
  try {
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { x: number; y: number }[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id })) });
    const o = await paneOrigin(page);
    const y = o.y + await hlineY(page, 125);
    const x = o.x + o.width / 2;
    const before = await edges(page);
    await touch('touchStart', [{ x, y }]);
    for (let i = 1; i <= 5; i++) await touch('touchMove', [{ x: x + i * 30, y }]);
    await touch('touchEnd', []);
    await nextFrame(page);
    assert.deepEqual(await edges(page), before, '按在線上拖：圖沒有動');
    let l = await log(page);
    assert.equal(l.down.length, 1);
    assert.equal(l.down[0]!.kind, 'touch');
    assert.ok(l.move.length >= 3);
    assert.equal(l.up.length, 1);
    // 沒按在線上：照樣拖圖
    const free = o.y + o.height - 40;
    await touch('touchStart', [{ x, y: free }]);
    for (let i = 1; i <= 5; i++) await touch('touchMove', [{ x: x + i * 30, y: free }]);
    await touch('touchEnd', []);
    await nextFrame(page);
    assert.notDeepEqual(await edges(page), before, '沒按在線上：照樣拖圖');
    // 點一下
    await touch('touchStart', [{ x: x - 50, y: free }]);
    await touch('touchEnd', []);
    await nextFrame(page);
    l = await log(page);
    assert.equal(l.tap.length, 1);
    assert.equal(l.tap[0]!.kind, 'touch');
    // 長按不是點一下
    await touch('touchStart', [{ x: x - 50, y: free }]);
    await page.waitForTimeout(400);
    await touch('touchEnd', []);
    await nextFrame(page);
    assert.equal((await log(page)).tap.length, 1, '長按不算點一下');
    // 拿走中放上第二根手指：取消
    await touch('touchStart', [{ x, y }]);
    await touch('touchMove', [{ x: x + 20, y }]);
    await touch('touchStart', [{ x: x + 20, y }, { x: x - 80, y: free }]);
    await touch('touchEnd', []);
    await nextFrame(page);
    l = await log(page);
    assert.equal(l.down.length, 2);
    assert.equal(l.cancel, 1, '第二根手指取消了拿走的那一下');
    assert.equal(l.up.length, 1);
    // 第一根手指沒被拿走、正在拖圖，第二根落在線上：不問圖層（兩指縮放不會誤拖到線）
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { x: number; y: number; id: number }[]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    await send('touchStart', [{ x: x - 80, y: free, id: 5 }]);
    await send('touchMove', [{ x: x - 60, y: free, id: 5 }]);
    await send('touchStart', [{ x: x - 60, y: free, id: 5 }, { x, y, id: 6 }]);
    await send('touchMove', [{ x: x - 40, y: free, id: 5 }, { x: x + 20, y, id: 6 }]);
    await send('touchEnd', []);
    await nextFrame(page);
    assert.equal((await log(page)).down.length, 2, '第二根手指沒有被圖層拿走');
    // 之後換一個編號的手指單指拖圖：照樣拖得動（圖表收到了前面那兩根的放開）
    const settled = await edges(page);
    await send('touchStart', [{ x, y: free, id: 9 }]);
    for (let i = 1; i <= 5; i++) await send('touchMove', [{ x: x + i * 30, y: free, id: 9 }]);
    await send('touchEnd', []);
    await nextFrame(page);
    assert.notDeepEqual(await edges(page), settled, '下一次單指照樣拖圖');
    // 拿走的那一下沒移動就放開：圖表的元素收不到 click（擋了 touchend 的預設動作）
    const clicks = await page.evaluate(() => {
      const w = window as unknown as { chartClicks: number };
      w.chartClicks = 0;
      document.querySelector('.kl-chart')!.addEventListener('click', () => { w.chartClicks++; }, true);
      return 0;
    });
    await send('touchStart', [{ x, y, id: 11 }]);
    await send('touchEnd', []);
    await nextFrame(page);
    assert.equal((await log(page)).down.length, 3, '這一下被拿走');
    assert.equal(await page.evaluate(() => (window as unknown as { chartClicks: number }).chartClicks), clicks, '圖表沒收到 click');
    await page.waitForTimeout(350);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('觸控筆（畫線第 6 段補測）：照手指算點一下（晃 8 點也算、按太久不算）；拿走的那一下圖表收不到相容的滑鼠按下、放開；手指按著時筆或滑鼠按在線上不問圖層', async () => {
  const config: PageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], layers: [{ hline: 125, claimNear: 10 }] };
  const { page, errors, close } = await openSurfacePage(browser, built, config, { hasTouch: true });
  const cdp = await page.context().newCDPSession(page);
  const pen = (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number, y: number, buttons: number) =>
    cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'pen' });
  try {
    const o = await paneOrigin(page);
    const y = o.y + await hlineY(page, 125);
    const free = o.y + o.height - 40;
    const x = o.x + o.width / 2;
    // 點一下、晃 8 點（滑鼠只容許 4 點）：照樣是點一下，種類是 pen
    await pen('mousePressed', x, free, 1);
    await pen('mouseMoved', x + 8, free, 1);
    await pen('mouseReleased', x + 8, free, 0);
    await nextFrame(page);
    let l = await log(page);
    assert.equal(l.tap.length, 1, '筆晃 8 點也算點一下');
    assert.equal(l.tap[0]!.kind, 'pen');
    // 按 0.4 秒：不算
    await pen('mousePressed', x, free, 1);
    await page.waitForTimeout(400);
    await pen('mouseReleased', x, free, 0);
    await nextFrame(page);
    assert.equal((await log(page)).tap.length, 1, '筆按太久不算點一下');
    // 筆按在線上：拿走；放開後圖表收不到相容的 mousedown、mouseup、click
    await page.evaluate(() => {
      const w = window as unknown as { chartMouse: number };
      w.chartMouse = 0;
      // click 照樣會到（瀏覽器在 pointerup 之後送，取消 pointerdown 擋不掉；滑鼠拿走的那一下也一樣）：圖表與 K 線圖都不聽圖上的 click，只數按下、放開
      for (const t of ['mousedown', 'mouseup']) document.querySelector('.kl-chart')!.addEventListener(t, () => { w.chartMouse++; }, true);
    });
    const chartMouse = () => page.evaluate(() => (window as unknown as { chartMouse: number }).chartMouse);
    const m0 = await chartMouse();
    await pen('mousePressed', x, y, 1);
    await pen('mouseReleased', x, y, 0);
    await nextFrame(page);
    l = await log(page);
    assert.equal(l.down.length, 1);
    assert.equal(l.down[0]!.kind, 'pen');
    assert.equal(l.up.length, 1);
    assert.equal(await chartMouse(), m0, '拿走的那一下：圖表沒收到滑鼠事件');
    await page.waitForTimeout(350);
    // 手指先按著（拖圖），筆再按在線上：不問圖層
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x - 200, y: free, id: 4 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 170, y: free, id: 4 }] });
    await pen('mousePressed', x, y, 1);
    await pen('mouseMoved', x, y + 20, 1);
    await pen('mouseReleased', x, y + 20, 0);
    // 滑鼠也一樣
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await nextFrame(page);
    assert.equal((await log(page)).down.length, 1, '手指按著時筆、滑鼠按在線上：不問圖層');
    // 手指放開之後，筆按在線上照樣拿走
    await pen('mousePressed', x, y, 1);
    await pen('mouseReleased', x, y, 0);
    assert.equal((await log(page)).down.length, 2, '手指放開後照常');
    assert.deepEqual(errors, []);
  } finally { await cdp.detach(); await close(); }
});

test('軸標籤回的不是陣列（圖層寫錯，畫線第 6 段補測）：當成沒有，K 棒與別層照畫、不丟錯', async () => {
  const { page, errors, close } = await openSurfacePage(browser, built, ONE([{ vline: 100, badLabels: true }, { hline: 125, priceLabel: 125 }]));
  try {
    await nextFrame(page);
    const s = await page.evaluate(() => window.T.wheelAndSample('k1', 100, 100, { x: 300, y: 150 })) as Sample;
    assert.ok(s.vx !== undefined && s.candle !== undefined && Math.abs(s.vx - s.candle) <= 0.5, `第一層照畫：${JSON.stringify(s)}`);
    assert.ok(s.priceY !== undefined, '第二層的價格軸標籤照畫');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('兩張同步、換股後新資料還沒到（畫線第 6 段補測）：同步的空格照圖上還在畫的那一檔算，圖層的第幾根照樣落在 K 棒上；到了再換', async () => {
  const config: PageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }, { key: 'k2', instrument: 'SIM:9102' }], layers: [{ vline: 100, vlineTo: 4 }] };
  const { page, errors, close } = await openSurfacePage(browser, built, config);
  try {
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k2"] .kl-chart')?.getAttribute('data-slots') === '120');
    const check = async (what: string) => {
      const s = await page.evaluate(() => window.T.wheelAndSample('k2', 100, 0, { x: 300, y: 150 })) as Sample;
      assert.ok(s.vx !== undefined && s.candle !== undefined && Math.abs(s.vx - s.candle) <= 1.5, `${what}：${JSON.stringify(s)}`);
    };
    await check('換股前');
    // k2 換成 9101，但 9101 的 K 線先不給：圖上還是 9102 的 116 根
    await page.evaluate(() => { window.T.holdSeries(['SIM:9101']); window.T.setInstrument('k2', 'SIM:9101'); });
    await nextFrame(page);
    await page.waitForTimeout(200);
    assert.equal(await holder(page, 'k2').getAttribute('data-bars'), '116', '新的資料還沒到，圖上還是原本的');
    await check('新資料還沒到');
    assert.ok(await page.evaluate(() => window.T.releaseSeries()) >= 1, '有一個在等');
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k2"] .kl-chart')?.getAttribute('data-bars') === '120');
    await nextFrame(page);
    await check('到了之後');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('按鍵：圖層用掉的不當成 K 線的快捷鍵，沒用掉的照舊換週期', async () => {
  const { page, errors, close } = await openSurfacePage(browser, built, ONE([{ keys: ['Delete', 'w'] }]));
  try {
    await holder(page).focus();
    await page.keyboard.press('Delete');
    await page.keyboard.press('w');
    await nextFrame(page);
    assert.equal(await holder(page).getAttribute('data-interval'), '1d', 'w 被圖層用掉，沒有換成週 K');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('5');
    await page.waitForFunction(() => document.querySelector('.kl-chart')?.getAttribute('data-shown-mode') === '5m');
    assert.deepEqual((await log(page)).key.filter((k) => k !== 'Control'), ['Delete', 'w', 'z', '5'], 'Ctrl＋Z 也問圖層');
    assert.deepEqual((await log(page)).keyUp.filter((k) => k !== 'Control'), ['Delete', 'w', 'z', '5'], '放開也告訴圖層');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('資料變了、畫面變了分開送：換週期是整段換、跳動是後面幾根；縮放只叫 viewChanged', async () => {
  const { page, errors, close } = await openSurfacePage(browser, built, ONE([{ vline: 100 }]));
  try {
    let l = await log(page);
    assert.deepEqual(l.data, [{ kind: 'all', instrument: 'SIM:9101', interval: '1d', bars: 120 }]);
    const views = l.views;
    await page.evaluate(() => window.T.wheelAndSample('k1', 100, 120, { x: 300, y: 250 }));
    l = await log(page);
    assert.equal(l.data.length, 1, '縮放不叫 dataChanged');
    assert.ok(l.views > views, '縮放叫 viewChanged');
    // 沒變的格子不叫 viewChanged（重畫同一個畫面）
    const settled = l.views;
    await page.evaluate(() => { window.T.surfaces.k1!.requestDraw(); });
    await nextFrame(page);
    assert.equal((await log(page)).views, settled, '畫面沒變時不叫 viewChanged');
    // 跳動：圖表因為 K 棒變了重畫的那一格，圖層也畫了、垂直線照樣在第 100 根上
    for (const change of ['last', 'next'] as const) {
      const draws = (await log(page)).draws;
      const s = await page.evaluate(([c]) => {
        window.T.pushBar('SIM:9101', c as 'last' | 'next');
        return new Promise<unknown>((r) => requestAnimationFrame(() => r(window.T.sample('k1', 100))));
      }, [change]) as Sample;
      assert.ok((await log(page)).draws > draws, `跳動（${change}）之後圖層畫了`);
      assert.ok(s.vx !== undefined && s.candle !== undefined && Math.abs(s.vx - s.candle) <= 0.5, `跳動（${change}）同一格：${JSON.stringify(s)}`);
    }
    l = await log(page);
    assert.deepEqual(l.data.slice(1).map((d) => [d.kind, d.from, d.bars]), [['tail', 119, 120], ['tail', 120, 121]]);
    await holder(page).focus();
    // 換成 5 分 K（測試資料只有日 K 與分 K 是真的照週期做的）
    await page.keyboard.press('5');
    await page.waitForFunction(() => document.querySelector('.kl-chart')?.getAttribute('data-shown-mode') === '5m');
    assert.deepEqual((await log(page)).data.at(-1), { kind: 'all', instrument: 'SIM:9101', interval: '5m', bars: 54 });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('一層丟錯：K 棒與其他層照畫，錯誤只記一次、不寫內容；拿掉最後一層時圖面收起來', async () => {
  const bad: LayerConfig = { hline: 125, claimNear: 6, throwIn: ['dataChanged', 'viewChanged', 'draw', 'priceLabels', 'timeLabels', 'pointerDown', 'hover', 'tap', 'keyDown'] };
  const good: LayerConfig = { vline: 100, vlineTo: 16, z: 1 };
  const { page, errors, close } = await openSurfacePage(browser, built, ONE([bad, good]));
  try {
    const s = await page.evaluate(() => window.T.wheelAndSample('k1', 100, 120, { x: 300, y: 250 })) as Sample;
    // 第二層（青色）照樣畫：sample 找的是洋紅色，這裡另外讀
    const cyan = await page.evaluate(() => {
      const c = window.T.canvases('k1').pane;
      const d = c.getContext('2d')!.getImageData(0, 2, c.width, 1).data;
      for (let x = 0; x < c.width; x++) if (d[x * 4]! < 60 && d[x * 4 + 1]! > 200 && d[x * 4 + 2]! > 200) return x;
      return -1;
    });
    assert.ok(cyan >= 0, '另一層照樣畫');
    assert.ok(s.candle !== undefined, 'K 棒照樣畫');
    const o = await paneOrigin(page);
    await page.mouse.click(o.x + 200, o.y + await hlineY(page, 125));
    await holder(page).focus();
    await page.keyboard.press('Delete');
    await nextFrame(page);
    const surfaceErrors = errors.filter((e) => e.includes('圖層出錯'));
    assert.ok(surfaceErrors.length >= 5, surfaceErrors.join('\n'));
    assert.equal(new Set(surfaceErrors).size, surfaceErrors.length, '每個方法只記一次');
    assert.ok(errors.every((e) => !e.includes('故意丟錯')), '不寫錯誤的內容');
    assert.ok(errors.every((e) => e.includes('圖層出錯')), errors.join('\n'));
    // 拿掉兩層：掛外掛圖層的那一條序列也拿掉，疊在上面的那一塊藏起來
    assert.equal(await holder(page).getAttribute('data-series'), String(BASE_SERIES + 1), '有層時多一條掛外掛圖層的序列');
    const count = await page.evaluate(() => { for (const r of window.T.removers.k1!) r(); return document.querySelectorAll('.kl-surface:not([hidden])').length; });
    assert.equal(count, 0);
    assert.equal(await holder(page).getAttribute('data-series'), String(BASE_SERIES), '拿掉最後一層時那一條也拿掉');
  } finally { await close(); }
});

test('兩層都要同一下：上面那層（z 大的）拿走；拿走中拿掉那一層就取消；之後才登記的層先收到一次整段的資料', async () => {
  const lower: LayerConfig = { hline: 125, claimNear: 10 };
  const upper: LayerConfig = { hline: 125, claimNear: 10, z: 1 };
  const { page, errors, close } = await openSurfacePage(browser, built, ONE([upper, lower]));
  try {
    const o = await paneOrigin(page);
    const y = o.y + await hlineY(page, 125);
    await page.mouse.move(o.x + 300, y);
    await page.mouse.down();
    await page.mouse.move(o.x + 340, y);
    assert.equal((await log(page, 'k1', 0)).down.length, 1, 'z 大的那層拿走（雖然先登記的是它）');
    assert.equal((await log(page, 'k1', 1)).down.length, 0, '下面那層沒被問到');
    // 拿走中把那一層拿掉：它收到取消，之後的移動不再給它
    await page.evaluate(() => window.T.removers.k1![0]!());
    assert.equal((await log(page, 'k1', 0)).cancel, 1);
    await page.mouse.move(o.x + 380, y);
    await page.mouse.up();
    assert.equal((await log(page, 'k1', 0)).move.length, 1, '拿掉之後沒有再收到移動');
    // 之後才登記的層：登記時就拿到現在的資料
    await page.evaluate(() => window.T.addLayers('k1', [{ vline: 100 }]));
    assert.deepEqual((await log(page, 'k1', 2)).data, [{ kind: 'all', instrument: 'SIM:9101', interval: '1d', bars: 120 }]);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('兩張 K 線看同一檔：各自有圖面，圖層收到同一份資料、各自畫在自己那根 K 棒上', async () => {
  const config: PageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }, { key: 'k2', instrument: 'SIM:9101' }], layers: [{ vline: 100, vlineTo: 16 }] };
  const { page, errors, close } = await openSurfacePage(browser, built, config);
  try {
    const [a, b] = [await log(page, 'k1'), await log(page, 'k2')];
    assert.deepEqual(a.data[0], b.data[0]);
    assert.notEqual(await page.evaluate(() => window.T.surfaces.k1 === window.T.surfaces.k2), true);
    for (const key of ['k1', 'k2']) {
      const s = await page.evaluate(([k]) => window.T.wheelAndSample(k!, 100, 150, { x: 300, y: 150 }), [key]) as Sample;
      assert.ok(s.vx !== undefined && s.candle !== undefined && Math.abs(s.vx - s.candle) <= 0.5, `${key}：${JSON.stringify(s)}`);
    }
    // 游標從第一張的 K 線那一格直接跳到第二張：第一張的圖層收到 leave
    const [p1, p2] = [await paneOrigin(page, 'k1'), await paneOrigin(page, 'k2')];
    await page.mouse.move(p1.x + 100, p1.y + 100);
    const leaves = (await log(page, 'k1')).leave;
    await page.mouse.move(p2.x + 100, p2.y + 100);
    assert.equal((await log(page, 'k1')).leave, leaves + 1, '離開第一張叫 leave');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('backlog（第 1 段留給第 3 段）：slotView 的第幾根經過圖面，落在圖表真的畫 K 棒的地方；兩張同步、另一檔有空格時也一樣', async () => {
  // k2 那一檔少了第 100～102、110 個平日（暫停交易），和 k1 同步時圖上有那幾天的空格
  const config: PageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }, { key: 'k2', instrument: 'SIM:9102' }], layers: [{ vline: 0, vlineTo: 4 }] };
  const { page, errors, close } = await openSurfacePage(browser, built, config);
  try {
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k2"] .kl-chart')?.getAttribute('data-slots') === '120');
    assert.equal(await holder(page, 'k2').getAttribute('data-bars'), '116', '這一檔自己 116 根，圖上 120 格（有 4 格空的）');
    // 不留空格（第 3 段的決定）：只有同步對齊時才有空格；單獨一張時格數就是根數（下一個測試）
    const check = async (key: string, dayIndex: number, k: number) => {
      const r = await page.evaluate(([kk, d, kIdx]) => {
        const slot = window.T.slotOfDay(kk as string, window.T.dayAt(d as number))!;
        const s = window.T.sample(kk as string, kIdx as number)!;
        const view = window.T.surfaces[kk as string]!.view()!;
        return { slot, candle: s.candle, x: view.xOf(slot) * window.T.logs[kk as string]![0]!.last!.ratio.x };
      }, [key, dayIndex, k] as const);
      assert.ok(Math.abs(r.slot - k) < 0.02, `${key} 第 ${dayIndex} 個平日在 slotView 是第 ${r.slot} 根（要 ${k}）`);
      assert.ok(r.candle !== undefined && Math.abs(r.x - r.candle) <= 1.5, `${key} 第 ${k} 根：xOf ${r.x} / K 棒 ${r.candle}`);
    };
    // 每天盤中的正中間：在 slotView 是那一根的中心
    for (const [day, k] of [[90, 90], [99, 99], [103, 100], [109, 106], [111, 107], [119, 115]] as const) await check('k2', day, k);
    for (const [day, k] of [[99, 99], [103, 103], [119, 119]] as const) await check('k1', day, k);
    // 這一檔沒有 K 棒的那幾天（停止交易）：slotView 放在前一根的右緣（i + 0.5），經過圖面落在前一根與下一根之間
    const gap = await page.evaluate(() => {
      const slot = window.T.slotOfDay('k2', window.T.dayAt(101))!;
      const view = window.T.surfaces.k2!.view()!;
      return { slot, x: view.xOf(slot), prev: view.xOf(99), next: view.xOf(100) };
    });
    assert.equal(gap.slot, 99.5);
    assert.ok(gap.x > gap.prev && gap.x < gap.next, JSON.stringify(gap));
    // 另一張換成同一檔：空格不見了，這一張自己的 K 棒沒變（不會叫 dataChanged），第幾根照樣落在 K 棒上
    await page.evaluate(() => window.T.setInstrument('k1', 'SIM:9102'));
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k2"] .kl-chart')?.getAttribute('data-slots') === '116');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    for (const [day, k] of [[103, 100], [119, 115]] as const) await check('k2', day, k);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('backlog：單獨一張時，沒成交的分鐘、暫停交易的日子不留空格（格數就是根數，第 3 段的決定）', async () => {
  const { page, close } = await openSurfacePage(browser, built, ONE([{ vline: 100 }], 'SIM:9102'));
  try {
    assert.equal(await holder(page).getAttribute('data-bars'), '116');
    assert.equal(await holder(page).getAttribute('data-slots'), '116');
    const l = await log(page);
    assert.equal(l.data[0]!.bars, 116, '圖層拿到的就是圖上的那 116 根');
  } finally { await close(); }
});

test('沒有層的時候：不多一條序列、不多一塊疊在上面的畫面（DR-3-5 的前提）', async () => {
  const { page, close } = await openSurfacePage(browser, built, ONE([]));
  try {
    assert.equal(await page.locator('.kl-surface:not([hidden])').count(), 0);
    assert.equal(await page.evaluate(() => window.T.logs.k1), undefined);
    assert.equal(await holder(page).getAttribute('data-series'), String(BASE_SERIES), 'K 線圖自己的那幾條，沒有多');
    // 登記一層再拿掉：回到一樣
    await page.evaluate(() => window.T.addLayers('k1', [{ vline: 100 }]));
    assert.equal(await holder(page).getAttribute('data-series'), String(BASE_SERIES + 1));
    await nextFrame(page);
    assert.ok((await log(page)).draws > 0, '登記之後畫了（有畫面）');
    await page.evaluate(() => { for (const r of window.T.removers.k1!) r(); });
    assert.equal(await holder(page).getAttribute('data-series'), String(BASE_SERIES));
    assert.equal(await page.evaluate(() => window.T.surfaces.k1!.view() === undefined), true, '沒有層時沒有畫面');
    assert.equal(await page.locator('.kl-surface:not([hidden])').count(), 0);
  } finally { await close(); }
});

test('今天那一塊的座標（電腦版第 6 段，畫線第 ② 層要用的）：縱座標和圖面同一個、分鐘換算來回一樣；接上、縮放、換股、收起來都告訴圖層', async () => {
  const { page, errors, close } = await openSurfacePage(browser, built, { ...ONE([{ hline: 125 }]), today: true });
  try {
    const read = () => page.evaluate(() => {
      const s = window.T.surfaces.k1!;
      const t = s.today?.();
      const v = s.view()!;
      return t && {
        id: t.instrument, minutes: t.minutes, width: t.width, y: [100, 125].map((p) => [t.yOf(p)!, v.yOf(p)!]), height: [t.price.height, v.height],
        x: [t.xOf(0), t.xOf(135), t.xOf(270), t.xOf(999)], back: [t.minuteAt(t.xOf(135)), t.minuteAt(-50), t.minuteAt(9999)], price: t.priceAt(t.yOf(110)!)!,
      };
    });
    assert.equal(await read(), undefined, '沒接的時候沒有座標');
    const wide = (await paneOrigin(page)).width;
    await page.evaluate(() => window.T.slots.k1!.open(true));
    await nextFrame(page);
    const a = (await read())!;
    assert.equal(a.id, 'SIM:9101');
    assert.equal(a.minutes, 270);
    for (const [t, v] of a.y) assert.ok(Math.abs(t! - v!) < 0.001, '同一個價格在圖面與今天那一塊同一個高度');
    assert.equal(a.height[0], a.height[1]);
    assert.ok(Math.abs((a.x[0]! + a.x[2]!) / 2 - a.x[1]!) < 0.001 && a.x[0]! > 0 && a.x[2]! < a.width && a.x[3] === a.x[2], `開盤在左、收盤在右、超出的算在收盤（${a.x}）`);
    assert.ok(Math.abs(a.back[0]! - 135) < 0.001);
    assert.deepEqual(a.back.slice(1), [0, 270]);
    assert.ok(Math.abs(a.price - 110) < 0.001);
    assert.ok(Math.abs((await paneOrigin(page)).width - (wide - a.width)) <= 1, 'K 線那一格讓出一樣寬');
    // 價格範圍：同一檔的高低算進去，別檔的不算；拿掉就回到原本的
    const top = () => page.evaluate(() => window.T.surfaces.k1!.today!()!.yOf(180)!);
    const base = await top();
    assert.ok(base < 0, '180 原本在畫面上面');
    await page.evaluate(() => window.T.slots.k1!.scale.fit({ instrument: 'SIM:9102', high: 180, low: 90 }));
    await nextFrame(page);
    assert.equal(await top(), base, '別檔的高低不算');
    await page.evaluate(() => window.T.slots.k1!.scale.fit({ instrument: 'SIM:9101', high: 180, low: 90 }));
    await nextFrame(page);
    assert.ok(await top() > 0, '今天的高低放得下');
    await page.evaluate(() => window.T.slots.k1!.scale.fit(undefined));
    await nextFrame(page);
    assert.equal(await top(), base);
    // 縮放：告訴圖層；換股後新的還沒到時沒有座標，到了再給
    const before = (await log(page)).today.length;
    for (let i = 0; i < 6; i++) await page.evaluate(() => window.T.wheelAndSample('k1', 100, -300, { x: 300, y: 250 }));
    assert.ok((await log(page)).today.length > before, '價格範圍變了就叫 todayChanged');
    await page.evaluate(() => { window.T.holdSeries(['SIM:9102']); window.T.setInstrument('k1', 'SIM:9102'); });
    await nextFrame(page);
    assert.equal(await read(), undefined, '新的 K 線還沒到：沒有座標');
    assert.equal((await log(page)).today.at(-1), 0);
    await page.evaluate(() => window.T.releaseSeries());
    await page.waitForFunction(() => window.T.surfaces.k1!.today!()?.instrument === 'SIM:9102');
    assert.ok((await log(page)).today.at(-1)! > 0);
    // 收起來：告訴圖層、K 線補滿、價格範圍不再放今天的高低
    await page.evaluate(() => window.T.slots.k1!.scale.fit({ instrument: 'SIM:9102', high: 1000, low: 90 }));
    await nextFrame(page);
    const high = () => page.evaluate(() => window.T.surfaces.k1!.view()!.yOf(1000)!);
    assert.ok(await high() > 0);
    await page.evaluate(() => window.T.slots.k1!.open(false));
    await nextFrame(page);
    assert.equal(await read(), undefined);
    assert.equal((await log(page)).today.at(-1), 0);
    assert.equal((await paneOrigin(page)).width, wide);
    assert.ok(await high() < 0, '回到只貼合 K 棒的範圍');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('價格軸變寬時（另一張 K 線換到價位高的那一檔），今天那一塊跟著讓開，不蓋到價格軸', async () => {
  const config: PageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }, { key: 'k2', instrument: 'SIM:9101' }], today: true };
  const { page, errors, close } = await openSurfacePage(browser, built, config);
  try {
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k2"] .kl-chart')?.getAttribute('data-slots') === '120');
    await page.evaluate(() => window.T.slots.k1!.open(true));
    const edges = () => page.evaluate(() => {
      const one = document.querySelector('.surface-panel[data-key="k1"]')!;
      const axis = one.querySelector('.kl-chart table tr')!.children[2]!.getBoundingClientRect();
      return { dock: one.querySelector('.kl-today')!.getBoundingClientRect().right, axis: axis.left, width: axis.width };
    });
    await page.waitForTimeout(300);
    const before = await edges();
    assert.ok(Math.abs(before.dock - before.axis) <= 1, `一開始貼著價格軸（${before.dock}、${before.axis}）`);
    await page.evaluate(() => window.T.setInstrument('k2', 'SIM:9103'));
    await page.waitForTimeout(500);
    const after = await edges();
    assert.ok(after.width > before.width + 5, `價格軸真的變寬（${before.width} → ${after.width}）`);
    assert.ok(Math.abs(after.dock - after.axis) <= 1, `還貼著價格軸（${after.dock}、${after.axis}）`);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('同步的十字線停在沒有 K 棒的那天，前一根的收盤在畫面外：今天那一塊不畫橫線（不畫進成交量那一格）', async () => {
  const config: PageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9104' }, { key: 'k2', instrument: 'SIM:9101' }], layers: [{ hline: 125 }], today: true };
  const { page, errors, close } = await openSurfacePage(browser, built, config);
  try {
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k1"] .kl-chart')?.getAttribute('data-slots') === '120');
    await page.evaluate(() => window.T.slots.k1!.open(true));
    await page.waitForTimeout(300);
    const box = (await page.locator('.surface-panel[data-key="k2"] .kl-chart').boundingBox())!;
    const x = (i: number) => page.evaluate((n) => window.T.surfaces.k2!.view()!.xOf(n), i);
    const y = box.y + 150;
    // 放大到第 109 根整根在畫面外（右邊停在最新一根）；第 110 格的中間還看得到
    const left = async () => { const [a, b] = [await x(109), await x(110)]; return { edge: a + (b - a) / 2, next: b }; };
    await page.mouse.move(box.x + await x(119), y);
    for (let i = 0; i < 80 && (await left()).edge > -4; i++) { await page.mouse.wheel(0, (await left()).edge > 200 ? -300 : -30); await nextFrame(page); }
    const seen = await left();
    assert.ok(seen.edge < 0 && seen.next > 0, JSON.stringify(seen));
    const at = async (i: number) => {
      await page.mouse.move(box.x + await x(i), y, { steps: 3 });
      await page.waitForTimeout(150);
      return page.evaluate(() => {
        const t = window.T.surfaces.k1!.today!()!;
        const line = document.querySelector<HTMLElement>('.surface-panel[data-key="k1"] .kl-today-cross')!;
        return { hidden: line.hidden, before: t.yOf(50)!, height: t.price.height };
      });
    };
    assert.equal((await at(112)).hidden, false, '有 K 棒的那天照樣接過去');
    const gap = await at(110);
    assert.ok(gap.before > gap.height, `前一根的價位在那一格下面（${gap.before}、${gap.height}）`);
    assert.equal(gap.hidden, true);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
