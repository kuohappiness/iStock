// 畫線核心（畫線第 4 段，docs/tasks/drawing.md 的 DR-4-2～DR-4-6，與 backlog 第 1～3 段留給第 4 段的幾列）：
// 測試頁只放 K 線面板＋真的畫線模組（drawing/page.ts，假資料、虛構代號，假伺服器在頁面裡），用真的滑鼠與鍵盤畫線，
// 讀線在畫面上的位置（圖層的 inspect）與畫布的像素。像素比用 --force-device-scale-factor=1.5（〈平台事實〉）。
// DR-4-1 的效能在 drawing-perf.ts；DR-4-3、DR-4-7 要真的 App 的打包（drawing-app.e2e.ts）。
// 環境變數 DRAWING_SHOTS 給了資料夾時，DR-4-4 每種圖存一張截圖到那裡（不進 repo）。
// 用法：node --test apps/web/e2e/drawing.e2e.ts（自己打包測試頁，不用 pnpm build:web、不用伺服器）
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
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

const ONE = (extra: Partial<DrawingPageConfig> = {}, instrument = 'SIM:9101'): DrawingPageConfig => ({ layout: 'desktop', panels: [{ key: 'k1', instrument }], ...extra });
const TWO: DrawingPageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }, { key: 'k2', instrument: 'SIM:9101' }] };
const open = (config: DrawingPageConfig) => openSurfacePage(browser, built, config as never);
const holder = (page: Page, key = 'k1') => page.locator(`.surface-panel[data-key="${key}"] .kl-chart`);
/** 工具列下半的按鈕：K 線那一格放不下時收在「⋯」裡，先展開（畫線第 6 段）。 */
async function clickExtra(page: Page, sel: string, key = 'k1') {
  const p = page.locator(`.surface-panel[data-key="${key}"]`);
  if (await p.locator('.dr-more').isVisible()) await p.locator('.dr-more').click();
  await p.locator(sel).click();
}
const tools = (page: Page, key = 'k1') => page.locator(`.surface-panel[data-key="${key}"] .dr-tools`);
const nextFrame = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const inspect = async (page: Page, key = 'k1') => {
  const r = await page.evaluate((k) => window.D.layers[k]!.inspect(), key);
  assert.ok(r.loaded, '畫線的程式載入了');
  return r;
};
const lines = (page: Page) => page.evaluate(() => window.D.server.lines());
/** 等假伺服器有 n 條線（結果與推播下一個工作才回）。 */
const serverHas = (page: Page, n: number) => page.waitForFunction((count) => window.D.server.lines().length === count, n, { timeout: 5_000 });
/** 第 i 根 K 棒的某個價（預設最高價往上 3 點，會吸附）在頁面上的座標。 */
async function at(page: Page, i: number, which: 'high' | 'low' | 'open' | 'close' = 'high', dy = -3, key = 'k1') {
  const box = await page.evaluate((k) => window.D.paneBox(k), key);
  const b = await page.evaluate(([k, n]) => window.D.barAt(k!, Number(n)), [key, String(i)] as const);
  return { x: box.x + b.x, y: box.y + b[which] + dy, bar: b, box };
}
async function pickTool(page: Page, kind: string, key = 'k1') {
  await tools(page, key).locator(`.dr-tool[data-tool="${kind}"]`).click();
  await page.waitForFunction(([k, t]) => { const r = window.D.layers[k!]!.inspect(); return r.loaded && r.tool === t; }, [key, kind] as const);
}
/** 用趨勢線工具點兩下畫一條（i、j 是第幾根 K 棒的最高價）。 */
async function drawTrend(page: Page, i: number, j: number, key = 'k1') {
  const before = (await lines(page)).length;
  await pickTool(page, 'trend', key);
  const a = await at(page, i, 'high', -3, key);
  const b = await at(page, j, 'high', -3, key);
  await page.mouse.click(a.x, a.y);
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.click(b.x, b.y);
  await serverHas(page, before + 1);
  return (await lines(page)).at(-1)!;
}
async function mode(page: Page, key: string, shown: string, kk = 'k1') {
  await holder(page, kk).focus();
  await page.keyboard.press(key);
  await page.waitForFunction(([k, m]) => document.querySelector(`.surface-panel[data-key="${k}"] .kl-chart`)?.getAttribute('data-shown-mode') === m, [kk, shown] as const, { timeout: 10_000 });
  await nextFrame(page);
}
const press = async (page: Page, key: string, kk = 'k1') => { await holder(page, kk).focus(); await page.keyboard.press(key); await nextFrame(page); };
/** 不帶線的文字、代號的 console 錯誤（規格：線的文字與畫了線的代號不進 log）。 */
const noSecrets = (errors: string[]) => {
  for (const e of errors) assert.doesNotMatch(e, /9101|9102|SIM:/, `console 出現代號：${e}`);
};

test('畫趨勢線（點兩下、按住拖過去）、射線、水平線（點一下）：存到伺服器、吸附最高價、畫在畫布上', async () => {
  const { page, errors, close } = await open(ONE());
  try {
    assert.equal(await page.evaluate(() => window.D.layers.k1!.inspect().loaded), false, '沒有線時畫線的程式還沒載入');
    assert.equal(await page.evaluate(() => window.D.actionsAsked()), 0, '還沒載入就不問除權息清單');
    const d = await drawTrend(page, 100, 110);
    assert.equal(d.kind, 'trend');
    assert.equal(d.points.length, 2);
    assert.deepEqual(d.points.map((p) => p.snap?.at), ['high', 'high'], '點在最高價旁邊 3 點：吸附最高價');
    const b100 = await at(page, 100);
    // 看的是還原日 K（第 100 根在除息之前）：存的是原始價格（還原的最高價除以還原的因子，約 0.9）
    assert.ok(Number.isInteger(d.points[0]!.p) && Math.abs(d.points[0]!.p * 0.9 - b100.bar.highUnits) < b100.bar.highUnits * 0.01, `存原始價格：${d.points[0]!.p} / ${b100.bar.highUnits}`);
    const r = await inspect(page);
    assert.equal(r.tool, undefined, '畫完一條，工具放掉（沒有連點兩下）');
    assert.equal(r.selected, d.id, '畫好的那一條選取中');
    const [a0, a1] = r.items[0]!.anchors;
    assert.ok(a0 && a1);
    assert.ok(Math.abs(a0.x - b100.bar.x) < 0.5 && Math.abs(a0.y - b100.bar.high) < 0.5, `端點在第 100 根的最高價：${JSON.stringify([a0, b100.bar])}`);
    await nextFrame(page);
    assert.ok(await page.evaluate(([x, y]) => window.D.lineInk('k1', x!, y!), [(a0.x + a1.x) / 2, (a0.y + a1.y) / 2]) > 0, '畫布上有線');
    assert.ok(await page.evaluate(() => window.D.actionsAsked()) >= 1, '還原的圖：載入後問一次除權息清單（backlog 第 3 段）');

    // 按住拖過去
    await pickTool(page, 'trend');
    const c = await at(page, 80, 'low', 3);
    const e = await at(page, 90, 'low', 3);
    await page.mouse.move(c.x, c.y);
    await page.mouse.down();
    await page.mouse.move(e.x, e.y, { steps: 8 });
    await page.mouse.up();
    await serverHas(page, 2);
    assert.deepEqual((await lines(page)).at(-1)!.points.map((p) => p.snap?.at), ['low', 'low'], '最低價下面 3 點：吸附最低價');

    // 射線
    await pickTool(page, 'ray');
    const f = await at(page, 60, 'close', 0);
    const g = await at(page, 70, 'close', 0);
    await page.mouse.click(f.x, f.y);
    await page.mouse.move(g.x, g.y, { steps: 3 });
    await page.mouse.click(g.x, g.y);
    await serverHas(page, 3);
    assert.equal((await lines(page)).at(-1)!.kind, 'ray');

    // 水平線：點一下，預設跟著 K 棒（有時間）
    await pickTool(page, 'hline');
    const h = await at(page, 50, 'high', -40);
    await page.mouse.click(h.x, h.y);
    await serverHas(page, 4);
    const hl = (await lines(page)).at(-1)!;
    assert.equal(hl.kind, 'hline');
    assert.equal(hl.points.length, 1);
    assert.ok(hl.points[0]!.t !== undefined, '水平線預設跟著 K 棒（有時間錨點）');
    // 改成固定價格（選取列的按鈕），再改回來
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="fixed"]').click();
    await page.waitForFunction(() => window.D.server.lines().at(-1)?.points[0]?.t === undefined);
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="fixed"]').click();
    await page.waitForFunction(() => window.D.server.lines().at(-1)?.points[0]?.t !== undefined);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('Shift 畫水平、Alt 不吸附；Esc 先丟畫到一半的、再取消工具、再取消選取；工具列連點兩下可以連續畫', async () => {
  const { page, errors, close } = await open(ONE());
  try {
    await pickTool(page, 'trend');
    const a = await at(page, 100);
    const b = await at(page, 112, 'low', 30);
    await page.mouse.click(a.x, a.y);
    await page.keyboard.down('Shift');
    await page.mouse.move(b.x, b.y, { steps: 4 });
    await page.mouse.click(b.x, b.y);
    await page.keyboard.up('Shift');
    await serverHas(page, 1);
    const [p0, p1] = (await lines(page))[0]!.points;
    assert.ok(Math.abs(p0!.p - p1!.p) <= 1, `Shift：水平（${p0!.p}、${p1!.p}）`);
    assert.equal(p1!.snap, undefined, 'Shift 不吸附');

    await pickTool(page, 'trend');
    const c = await at(page, 90);
    const e = await at(page, 95);
    await page.keyboard.down('Alt');
    await page.mouse.click(c.x, c.y);
    await page.mouse.move(e.x, e.y, { steps: 3 });
    await page.mouse.click(e.x, e.y);
    await page.keyboard.up('Alt');
    await serverHas(page, 2);
    assert.deepEqual((await lines(page))[1]!.points.map((p) => p.snap), [undefined, undefined], 'Alt：不吸附');

    // Esc 的順序
    await pickTool(page, 'trend');
    const f = await at(page, 70);
    await page.mouse.click(f.x, f.y);
    assert.equal((await inspect(page)).creating, true);
    await press(page, 'Escape');
    let r = await inspect(page);
    assert.equal(r.creating, false, '第一下 Esc：丟掉畫到一半的');
    assert.equal(r.tool, 'trend', '工具還在');
    await press(page, 'Escape');
    r = await inspect(page);
    assert.equal(r.tool, undefined, '第二下：取消工具');
    // 選一條（點在線上）
    const it = r.items[0]!;
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    await page.mouse.click(box.x + (it.anchors[0]!.x + it.anchors[1]!.x) / 2, box.y + (it.anchors[0]!.y + it.anchors[1]!.y) / 2);
    assert.equal((await inspect(page)).selected, it.id, '點在線上：選取');
    await press(page, 'Escape');
    assert.equal((await inspect(page)).selected, undefined, '第三下：取消選取');

    // 連點兩下工具：畫完一條工具還在
    await tools(page).locator('.dr-tool[data-tool="trend"]').dblclick();
    await page.waitForFunction(() => { const x = window.D.layers.k1!.inspect(); return x.loaded && x.tool === 'trend'; });
    for (const [i, j] of [[40, 45], [50, 55]] as const) {
      const p = await at(page, i);
      const q = await at(page, j);
      await page.mouse.click(p.x, p.y);
      await page.mouse.move(q.x, q.y, { steps: 3 });
      await page.mouse.click(q.x, q.y);
    }
    await serverHas(page, 4);
    assert.equal((await inspect(page)).tool, 'trend', '連續畫：工具還在');
    assert.ok(await tools(page).locator('.dr-tool[data-tool="trend"].sticky').count() === 1);
    await press(page, 'Escape');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('DR-4-2 拖選取的線：滑鼠動之後的第一格線就在新的位置；同一檔的另一張圖也在同一格跟著動（拖到一半的那一條）', async () => {
  const { page, errors, close } = await open(TWO);
  try {
    await drawTrend(page, 95, 110);
    await page.waitForFunction(() => { const r = window.D.layers.k2!.inspect(); return r.loaded && r.items.length === 1; });
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const r0 = await inspect(page);
    const [a, b] = r0.items[0]!.anchors as { x: number; y: number }[];
    const k2before = (await inspect(page, 'k2')).items[0]!.anchors;
    const mid = { x: box.x + (a!.x + b!.x) / 2, y: box.y + (a!.y + b!.y) / 2 };
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.down();
    await page.mouse.move(mid.x + 20, mid.y + 15, { steps: 4 });
    // 下一次移動之後的第一格
    await page.evaluate(() => window.D.sampleAfterNextMove(['k1', 'k2']));
    await page.mouse.move(mid.x + 45, mid.y + 30);
    const first = await page.evaluate(() => window.D.pending) as { anchors: { x: number; y: number }[]; ink: number }[];
    for (let i = 0; i < 4; i++) await nextFrame(page);
    const settled = [(await inspect(page)).items[0]!.anchors, (await inspect(page, 'k2')).items[0]!.anchors];
    assert.deepEqual(first.map((s) => s.anchors), settled, '第一格的位置就是最後的位置（不慢一格）');
    assert.notDeepEqual(settled[0], r0.items[0]!.anchors, '線動了');
    assert.notDeepEqual(settled[1], k2before, '另一張圖的線也動了');
    for (const [i, s] of first.entries()) assert.ok(s.ink > 0, `第 ${i + 1} 張圖：第一格的畫布上線在新的位置`);
    assert.equal((await lines(page))[0]!.revision, 1, '拖到一半不送伺服器');
    await page.mouse.up();
    await page.waitForFunction(() => window.D.server.lines()[0]?.revision === 2);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('DR-4-5 上一步／下一步、複製貼上、刪除；鎖定的線拖不動、Delete 刪不掉；隱藏與「顯示 N」', async () => {
  const { page, errors, close } = await open(ONE());
  try {
    const d = await drawTrend(page, 95, 110);
    // 複製貼上：新的一條
    await press(page, 'Control+c');
    await press(page, 'Control+v');
    await serverHas(page, 2);
    const pasted = (await lines(page)).find((x) => x.id !== d.id)!;
    assert.deepEqual(pasted.points, d.points, '貼上的線在同樣的位置');
    assert.equal((await inspect(page)).selected, pasted.id, '貼上的那一條選取中');
    // 上一步兩次：貼上的、畫的都沒了；下一步兩次：都回來
    await press(page, 'Control+z');
    await serverHas(page, 1);
    await press(page, 'Control+z');
    await serverHas(page, 0);
    await press(page, 'Control+y');
    await serverHas(page, 1);
    await press(page, 'Control+Shift+z');
    await serverHas(page, 2);
    assert.deepEqual((await lines(page)).map((x) => x.id).sort(), [d.id, pasted.id].sort(), '救回的是原本的兩條（同一個 id）');
    // 刪除貼上的那一條（選取中）
    await press(page, 'Control+z'); // 先上一步一次：貼上的沒了
    await serverHas(page, 1);
    await press(page, 'Control+y');
    await serverHas(page, 2);

    // 選原本那一條、鎖定
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const it = (await inspect(page)).items.find((x) => x.id === d.id)!;
    const [a, b] = it.anchors as { x: number; y: number }[];
    const mid = { x: box.x + (a!.x + b!.x) / 2, y: box.y + (a!.y + b!.y) / 2 };
    await press(page, 'Escape');
    // 貼上的線和原本的疊在一起：點下去選到上面那一條（後畫的）；先刪掉它
    await page.mouse.click(mid.x, mid.y);
    assert.equal((await inspect(page)).selected, pasted.id, '疊在一起時選上面那一條');
    await press(page, 'Delete');
    await serverHas(page, 1);
    await page.mouse.click(mid.x, mid.y);
    assert.equal((await inspect(page)).selected, d.id);
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="lock"]').click();
    await page.waitForFunction(() => window.D.server.lines()[0]?.locked === true);
    assert.equal(await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="delete"]').isDisabled(), true, '鎖定的刪除鈕不能按');
    const lockedPoints = (await lines(page))[0]!.points;
    // 拖不動（拖的是圖）
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.down();
    await page.mouse.move(mid.x + 40, mid.y + 30, { steps: 5 });
    await page.mouse.up();
    await nextFrame(page);
    assert.deepEqual((await lines(page))[0]!.points, lockedPoints, '鎖定的線拖不動');
    // Delete 刪不掉
    await page.mouse.click(mid.x + 40, mid.y + 30); // 圖跟著拖過去了：點在線現在的位置
    const sel = (await inspect(page)).selected;
    if (sel !== d.id) {
      const now = (await inspect(page)).items[0]!.anchors as { x: number; y: number }[];
      await page.mouse.click(box.x + (now[0]!.x + now[1]!.x) / 2, box.y + (now[0]!.y + now[1]!.y) / 2);
    }
    assert.equal((await inspect(page)).selected, d.id);
    await press(page, 'Delete');
    await nextFrame(page);
    assert.equal((await lines(page)).length, 1, 'Delete 刪不掉鎖定的線');
    // 解鎖、隱藏、顯示
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="lock"]').click();
    await page.waitForFunction(() => window.D.server.lines()[0]?.locked === false);
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="hide"]').click();
    await page.waitForFunction(() => window.D.server.lines()[0]?.hidden === true);
    assert.equal((await inspect(page)).items[0]!.visible, false, '藏起來的不畫');
    const unhide = tools(page).locator('.dr-unhide');
    assert.equal(await unhide.textContent(), '顯示 1');
    await clickExtra(page, '.dr-unhide');
    await page.waitForFunction(() => window.D.server.lines()[0]?.hidden === false);
    assert.equal(await unhide.isHidden(), true);
    // 刪除鈕
    await page.mouse.click(box.x + 1, box.y + 1);
    const now = (await inspect(page)).items[0]!.anchors as { x: number; y: number }[];
    await page.mouse.click(box.x + (now[0]!.x + now[1]!.x) / 2, box.y + (now[0]!.y + now[1]!.y) / 2);
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="delete"]').click();
    await serverHas(page, 0);
    await press(page, 'Control+z');
    await serverHas(page, 1);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('DR-4-4 日 K 畫的趨勢線在還原、原始、週 K、還原週 K、5 分 K 都在同樣的兩根 K 棒上', async () => {
  const { page, errors, close } = await open(ONE());
  const shots = process.env.DRAWING_SHOTS;
  try {
    assert.equal(await holder(page).getAttribute('data-shown-mode'), '1d+adj', '預設是還原日 K');
    // 除息（第 115 天）之前的一條、5 分 K 看得到的最後三天裡的一條
    const days = await page.evaluate(() => window.D.days);
    const early = await drawTrend(page, 100, 110);
    const late = await drawTrend(page, 117, 119);
    await press(page, 'Escape');
    /** 圖上那一天的那一根（週 K 是那一週；5 分 K 是那天最高價那一根）與它的最高價的位置。 */
    const where = (day: string) => page.evaluate((d) => {
      const i = window.D.barOfDay('k1', d, 'high');
      return i === undefined ? undefined : { i, ...window.D.barAt('k1', i) };
    }, day);
    const checkOn = async (shown: string, which: { line: Drawing; days: [number, number] }[]) => {
      for (const { line, days: [i, j] } of which) {
        const it = (await inspect(page)).items.find((x) => x.id === line.id)!;
        assert.ok(it.visible, `${shown}：看得到`);
        for (const [k, day] of [[0, i], [1, j]] as const) {
          const a = it.anchors[k]!;
          const bar = await where(days[day]!);
          assert.ok(a && bar, `${shown}：第 ${k + 1} 個端點擺得上去`);
          // 週 K：那一天在那一週裡的位置（交易分鐘），在那一根的寬度裡
          const half = shown.startsWith('1w') ? (await page.evaluate(() => window.D.surfaces.k1!.view()!.barSpacing)) / 2 : 0.5;
          assert.ok(Math.abs(a.x - bar.x) < half, `${shown}：第 ${k + 1} 個端點在第 ${day} 天那一根（${a.x} / ${bar.x}）`);
          if (shown === '1w' || shown === '1w+adj') {
            // 週 K：價格是那一天的最高價，不一定是那一週的最高價；在那一根的高低之間
            assert.ok(a.y >= bar.high - 0.5 && a.y <= bar.low + 0.5, `${shown}：第 ${k + 1} 個端點在那一週的高低之間`);
          } else {
            assert.ok(Math.abs(a.y - bar.high) < 0.5, `${shown}：第 ${k + 1} 個端點在那一根的最高價（${a.y} / ${bar.high}）`);
          }
        }
      }
      if (shots) {
        // 兩個端點附近放大（看線是不是在那兩根的最高價上）
        const box = await page.evaluate(() => window.D.paneBox('k1'));
        const it = (await inspect(page)).items.find((x) => x.id === which[0]!.line.id)!;
        const xs = it.anchors.map((a) => a!.x);
        const ys = it.anchors.map((a) => a!.y);
        const clip = { x: box.x + Math.min(...xs) - 50, y: box.y + Math.min(...ys) - 50, width: Math.max(...xs) - Math.min(...xs) + 100, height: Math.max(...ys) - Math.min(...ys) + 100 };
        await page.screenshot({ path: join(shots, `dr-4-4-${shown.replace('+', '-')}.png`), clip });
      }
    };
    const both = [{ line: early, days: [100, 110] as [number, number] }, { line: late, days: [117, 119] as [number, number] }];
    await checkOn('1d+adj', both);
    await mode(page, 'a', '1d');
    await checkOn('1d', both);
    // 週 K：最後三天那一條在一兩根週 K 裡，整條不到 8 點，照設計自動藏起來（每週期都顯示、太短自動藏，✅ 設計第 4 題）
    const early1 = [{ line: early, days: [100, 110] as [number, number] }];
    await mode(page, 'w', '1w');
    await checkOn('1w', early1);
    assert.equal((await inspect(page)).items.find((x) => x.id === late.id)?.visible, false, '太短的自動藏');
    await mode(page, 'a', '1w+adj');
    await checkOn('1w+adj', early1);
    await mode(page, '5', '5m');
    await checkOn('5m', [{ line: late, days: [117, 119] }]);
    // 5 分 K 只有最後三天：除息之前的那一條在圖的左邊外面（照交易分鐘往前延伸，不丟錯）
    const off = (await inspect(page)).items.find((x) => x.id === early.id)!.anchors;
    assert.ok(off.every((a) => a === undefined || a.x < 0), `在畫面左邊外面：${JSON.stringify(off)}`);
    // 還原與原始：除息之前的那一根價格不同，線跟著 K 棒（上面已經比過位置）；存的是原始價格
    assert.equal(early.basis, 'adjusted');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('期貨換月調平（台指期第 5 段）：跨兩次換月畫的線存真價；日 K、60 分都貼在同兩根 K 棒上；拿不到換月的資料時不畫在錯的地方', async () => {
  // 第 100、118 天換月，價差 +300、−120：第 100 天以前的調 +180，第 100～117 天調 −120
  const rolls = [{ day: 100, spread: 300 }, { day: 118, spread: -120 }];
  const { page, errors, close } = await open(ONE({ rolls }, 'TAIFEX:9901'));
  let kept: Drawing;
  try {
    await page.waitForFunction(() => document.querySelector('.kl-chart')?.getAttribute('data-shown-mode')?.startsWith('1d'));
    assert.deepEqual(await page.evaluate(() => document.querySelector('.kl-chart')!.getAttribute('data-rolls')!.split(' ').map((x) => x.split(':')[1])), ['300', '-120']);
    const far = await drawTrend(page, 95, 119);
    const near = await drawTrend(page, 105, 117);
    assert.deepEqual([far.basis, near.basis], ['futures-continuous', 'futures-continuous']);
    const high = (i: number) => page.evaluate((n) => window.D.barAt('k1', n).highUnits, i);
    assert.deepEqual([far, near].flatMap((d) => d.points.map((p) => p.p)), [await high(95) - 180, await high(119), await high(105) + 120, await high(117) + 120], '存真的成交價');
    const check = async (shown: string, d: Drawing, day: number, k: number) => {
      const it = (await inspect(page)).items.find((x) => x.id === d.id)!;
      const b = await page.evaluate((n) => window.D.barAt('k1', n), day);
      const a = it.anchors[k]!;
      assert.ok(Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.high) < 0.5, `${shown}：第 ${day} 天那一根的最高價（${a.x},${a.y} / ${b.x},${b.high}）`);
    };
    await check('1d+adj', far, 95, 0); await check('1d+adj', far, 119, 1); await check('1d+adj', near, 105, 0); await check('1d+adj', near, 117, 1);
    // 60 分：第 117 天的端點在那一天最高的那一根上（−120 調過的）
    await mode(page, '0', '60m');
    const it = (await inspect(page)).items.find((x) => x.id === near.id)!;
    const top = await page.evaluate(() => { const s = window.D.surfaces.k1!, bars = s.data()!.bars; const first = bars.filter((b) => b.tradingDay === bars[0]!.tradingDay); return s.view()!.yOf(Math.max(...first.map((b) => b.high))); });
    assert.ok(Math.abs(it.anchors[1]!.y - top!) < 0.5, `60 分：第 117 天的最高價（${it.anchors[1]!.y} / ${top}）`);
    kept = near;
    assert.deepEqual(errors, []);
  } finally { await close(); }
  const raw = await open(ONE({ lines: [kept] }, 'TAIFEX:9901'));
  try {
    await raw.page.waitForFunction(() => { const l = window.D.layers.k1!.inspect(); return l.loaded && document.querySelector('.kl-chart')?.getAttribute('data-shown-mode')?.startsWith('1d'); });
    await nextFrame(raw.page);
    assert.equal((await inspect(raw.page)).items.length, 0);
  } finally { await raw.close(); }
});

test('期貨：從前一晚的夜盤畫到隔天的日盤，存真的時間與價格；換週期不跑位，日 K 上夜盤那一端在它的交易日（隔天）那一根', async () => {
  const { page, errors, close } = await open(ONE({}, 'TAIFEX:9901'));
  try {
    await mode(page, '0', '60m');
    /** 第 back 個交易日（從最後一天往前）的第 n 根。 */
    const nth = (back: number, n: number) => page.evaluate(([b, k]) => {
      const d = window.D.surfaces.k1!.data()!;
      const list = [...new Set(d.bars.map((x) => x.tradingDay))];
      const day = list.at(-1 - b!)!;
      const i = d.bars.findIndex((x) => x.tradingDay === day) + k!;
      return { i, day, start: d.bars[i]!.start };
    }, [back, n] as const);
    const night = await nth(1, 7); // 22:00 那一根：日期是前一天，交易日是隔天
    const morning = await nth(0, 15); // 09:45 那一根
    assert.equal(new Date(night.start / 1000 + 8 * 3600_000).toISOString().slice(11, 16), '22:00');
    assert.ok(new Date(night.start / 1000 + 8 * 3600_000).toISOString().slice(0, 10) < night.day, '夜盤的日期比交易日早');
    assert.equal(new Date(morning.start / 1000 + 8 * 3600_000).toISOString().slice(11, 16), '09:45');
    const d = await drawTrend(page, night.i, morning.i);
    const highs = await page.evaluate(([i, j]) => [window.D.barAt('k1', i!).highUnits, window.D.barAt('k1', j!).highUnits], [night.i, morning.i] as const);
    assert.deepEqual([d.basis, ...d.points.map((p) => p.p)], ['raw', ...highs], '存的是真的成交價');
    assert.ok(d.points.every((p, k) => p.t! >= [night, morning][k]!.start && p.t! < [night, morning][k]!.start + 60 * 60_000_000), '存的是那一小時裡的時間');
    /** 端點在那一小時裡最高價的那一根上，直的在那個價位。 */
    const check = async (shown: string) => {
      const it = (await inspect(page)).items.find((x) => x.id === d.id)!;
      const want = await page.evaluate((points) => {
        const s = window.D.surfaces.k1!, bars = s.data()!.bars, v = s.view()!;
        return points.map((p) => {
          // 吸附在最高價的：換到比較短的週期，跟著那一小時裡最高的那一根
          const i = bars.findIndex((b) => b.start >= p.hour && b.start < p.hour + 60 * 60_000_000 && b.high === p.p);
          return { x: v.xOf(i), y: v.yOf(p.p)!, half: 0.5 };
        });
      }, d.points.map((p, k) => ({ p: p.p, hour: [night, morning][k]!.start })));
      want.forEach((w, k) => {
        const a = it.anchors[k]!;
        assert.ok(Math.abs(a.x - w.x) < w.half && Math.abs(a.y - w.y) < 0.5, `${shown}：第 ${k + 1} 個端點 ${JSON.stringify([a, w])}`);
      });
    };
    await check('60m');
    await mode(page, '5', '5m');
    await check('5m');
    // 日 K：夜盤那一端在它的交易日那一根，不是日期的前一天
    await press(page, 'Escape');
    await mode(page, 'd', '1d');
    const it = (await inspect(page)).items.find((x) => x.id === d.id)!;
    const half = await page.evaluate(() => window.D.surfaces.k1!.view()!.barSpacing / 2);
    for (const [k, day] of [night.day, morning.day].entries()) {
      const bar = await page.evaluate((x) => window.D.barAt('k1', window.D.barOfDay('k1', x)!), day);
      assert.ok(Math.abs(it.anchors[k]!.x - bar.x) < half, `日 K：第 ${k + 1} 個端點在 ${day} 那一根 ${JSON.stringify([it.anchors[k], bar])}`);
    }
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('DR-4-6 在週 K 拖端點、沒離開那一根：回到日 K 時間沒變（還是原本那一天）', async () => {
  const { page, errors, close } = await open(ONE());
  try {
    const days = await page.evaluate(() => window.D.days);
    const d = await drawTrend(page, 100, 110);
    await mode(page, 'w', '1w+adj');
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    // 選取、拖第二個端點往下 25 點（同一根，Alt 不吸附）
    let it = (await inspect(page)).items[0]!;
    const [a, b] = it.anchors as { x: number; y: number }[];
    if ((await inspect(page)).selected !== d.id) await page.mouse.click(box.x + (a!.x + b!.x) / 2, box.y + (a!.y + b!.y) / 2);
    assert.equal((await inspect(page)).selected, d.id);
    await page.keyboard.down('Alt');
    await page.mouse.move(box.x + b!.x, box.y + b!.y);
    await page.mouse.down();
    await page.mouse.move(box.x + b!.x + 1, box.y + b!.y + 25, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await page.waitForFunction(() => window.D.server.lines()[0]?.revision === 2);
    const moved = (await lines(page))[0]!;
    assert.equal(moved.points[1]!.t, d.points[1]!.t, '時間沒變');
    assert.notEqual(moved.points[1]!.p, d.points[1]!.p, '價格變了');
    assert.equal(moved.points[1]!.snap, undefined, '拖過的端點不再吸附');
    assert.deepEqual(moved.points[0], d.points[0], '另一個端點沒動');
    await mode(page, 'd', '1d+adj');
    it = (await inspect(page)).items[0]!;
    const bar = await page.evaluate((day) => window.D.barAt('k1', window.D.barOfDay('k1', day)!), days[110]!);
    assert.ok(Math.abs(it.anchors[1]!.x - bar.x) < 0.5, '日 K 上還在第 110 天那一根');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('除權息清單有一筆日期寫壞（換基準時丟 RangeError）：要換基準的線不畫，固定價格的水平線照畫；console 只記種類，不記代號與線的內容（backlog 第 3 段）', async () => {
  const style = { color: 'c1', width: 1, dash: 'solid' };
  const base = { type: 'annotation', v: 0, instrument: 'SIM:9101', style, intervals: 'all', locked: false, hidden: false, revision: 1, updatedAt: 1 };
  const probe = await open(ONE());
  const t = await probe.page.evaluate(() => { const d = window.D.surfaces.k1!.data()!; return [d.bars[100]!.start, d.bars[110]!.start]; });
  await probe.close();
  const lines0 = [
    { ...base, id: 'b'.repeat(32), kind: 'trend', basis: 'raw', points: [{ t: t[0]!, p: 10000 }, { t: t[1]!, p: 10500 }] },
    { ...base, id: 'a'.repeat(32), kind: 'hline', basis: 'raw', points: [{ p: 10000 }] },
  ] as unknown as Drawing[];
  const { page, errors, close } = await open(ONE({ lines: lines0, badAction: true }));
  try {
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.items.length >= 1; });
    await page.waitForFunction(() => window.D.actionsAsked() > 0);
    await nextFrame(page);
    const r = await inspect(page);
    assert.deepEqual(r.items.map((x) => x.id), ['a'.repeat(32)], '只少要換基準的那一條');
    assert.ok(r.items[0]!.visible);
    const y = await page.evaluate(() => window.D.surfaces.k1!.view()!.yOf(100)!);
    assert.ok(await page.evaluate((yy) => window.D.lineInk('k1', 200, yy), y) > 0, '水平線畫在畫布上');
    noSecrets(errors);
    assert.ok(errors.length >= 1 && errors.every((e) => /^畫線出錯 \w+ RangeError$/.test(e)), `只有畫線記的種類：${JSON.stringify(errors)}`);
    // 換成原始日 K：那一條也不用換基準了（線存的是原始），照畫
    await mode(page, 'a', '1d');
    assert.equal((await inspect(page)).items.length, 2, '原始的圖：兩條都畫');
  } finally { await close(); }
});

test('有線的股票打開就載入畫線的程式；期貨一樣有工具列；手機版只畫線、沒有工具列', async () => {
  const d = (): Drawing => ({
    type: 'annotation', v: 0, id: 'c'.repeat(32), instrument: 'SIM:9102', kind: 'hline', basis: 'raw', points: [{ p: 10000 }],
    style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 1, updatedAt: 1,
  } as unknown as Drawing);
  const { page, errors, close } = await open({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }, { key: 'k2', instrument: 'SIM:9102' }, { key: 'k3', instrument: 'TAIFEX:9901' }], lines: [d()] });
  try {
    await page.waitForFunction(() => window.D.layers.k2!.inspect().loaded);
    const r = await inspect(page, 'k2');
    assert.equal(r.items.length, 1);
    assert.equal(await tools(page, 'k1').isVisible(), true);
    assert.equal(await tools(page, 'k3').isVisible(), true, '期貨：一樣有工具列');
    // 換成有線的那一檔：第一張圖也畫出那條線
    await page.evaluate(() => window.D.setInstrument('k1', 'SIM:9102'));
    await page.waitForFunction(() => { const x = window.D.layers.k1!.inspect(); return x.loaded && x.instrument === 'SIM:9102' && x.items.length === 1; });
    assert.deepEqual(errors, []);
  } finally { await close(); }
  const phone = await open({ layout: 'phone', panels: [{ key: 'k1', instrument: 'SIM:9102' }], lines: [d()] });
  try {
    await phone.page.waitForFunction(() => { const x = window.D.layers.k1!.inspect(); return x.loaded && x.items.length === 1; });
    assert.equal(await tools(phone.page).isHidden(), true, '手機：沒有工具列');
    const it = (await inspect(phone.page)).items[0]!;
    const box = await phone.page.evaluate(() => window.D.paneBox('k1'));
    assert.equal(it.anchors[0], undefined, '固定價格的水平線沒有時間');
    const y = await phone.page.evaluate(() => window.D.surfaces.k1!.view()!.yOf(100)!);
    await phone.page.mouse.click(box.x + box.width / 2, box.y + y);
    assert.equal((await inspect(phone.page)).selected, 'c'.repeat(32), '手機點一下線選取（第 6 段；隱藏、刪除在 drawing-touch.e2e.ts）');
    assert.equal(await phone.page.locator('.dr-bar').isVisible(), false, '手機沒有電腦版的選取列');
    assert.deepEqual(phone.errors, []);
  } finally { await phone.close(); }
});

test('畫線工具預設收著：只露出鉛筆，線照畫但點不到、拖不動；按鉛筆展開才能選、畫，再按收起時放掉選取與工具；Alt＋T 自己展開', async () => {
  const d = {
    type: 'annotation', v: 0, id: 'e'.repeat(32), instrument: 'SIM:9102', kind: 'hline', basis: 'raw', points: [{ p: 10000 }],
    style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 1, updatedAt: 1,
  } as unknown as Drawing;
  const { page, errors, close } = await open(ONE({ closed: true, lines: [d] }, 'SIM:9102'));
  try {
    await page.waitForFunction(() => { const x = window.D.layers.k1!.inspect(); return x.loaded && x.items.length === 1; });
    const pen = tools(page).locator('.dr-pen');
    const trend = tools(page).locator('.dr-tool[data-tool="trend"]');
    assert.equal(await pen.isVisible(), true, '收著：看得到鉛筆');
    const small = (await tools(page).boundingBox())!;
    assert.ok(small.width <= 24 && small.height <= 24, `收著：小小一顆（${small.width}×${small.height}）`);
    assert.equal(await pen.getAttribute('aria-pressed'), 'false');
    assert.equal(await trend.isVisible(), false, '收著：看不到畫線工具');
    assert.equal(await tools(page).locator('.dr-hide-all').isVisible(), false, '收著：看不到下半的按鈕');
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const y = await page.evaluate(() => window.D.surfaces.k1!.view()!.yOf(100)!);
    const x = box.x + box.width / 2;
    // 收著：點線不選取；按住線往下拖是拖圖，線不動、不送伺服器
    await page.mouse.click(x, box.y + y);
    await nextFrame(page);
    assert.equal((await inspect(page)).selected, undefined, '收著：點線不選取');
    await page.mouse.move(x, box.y + y);
    await page.mouse.down();
    await page.mouse.move(x - 30, box.y + y + 40, { steps: 6 });
    await page.mouse.up();
    await nextFrame(page);
    const now = (await lines(page))[0]!;
    assert.equal(now.revision, 1, '收著：線沒改');
    assert.deepEqual(now.points, [{ p: 10000 }]);
    // 展開：點線選取、出現選取列
    await pen.click();
    assert.equal(await pen.getAttribute('aria-pressed'), 'true');
    assert.equal(await trend.isVisible(), true, '展開：看得到畫線工具');
    const y2 = await page.evaluate(() => window.D.surfaces.k1!.view()!.yOf(100)!);
    await page.mouse.click(x, box.y + y2);
    await page.waitForFunction(() => { const x = window.D.layers.k1!.inspect(); return x.loaded && x.selected !== undefined && x.bar; });
    // 收起：放掉選取、選取列收掉；再展開選工具，收起時工具也放掉
    await pen.click();
    await nextFrame(page);
    let r = await inspect(page);
    assert.equal(r.selected, undefined, '收起時取消選取');
    assert.equal(r.bar, false, '收起時選取列收掉');
    assert.equal(await trend.isVisible(), false);
    await pen.click();
    await pickTool(page, 'trend');
    await pen.click();
    await nextFrame(page);
    assert.equal((await inspect(page)).tool, undefined, '收起時放掉工具');
    // 收著時 Alt＋T：自己展開、選好趨勢線
    await holder(page).focus();
    await page.keyboard.press('Alt+KeyT');
    await page.waitForFunction(() => { const x = window.D.layers.k1!.inspect(); return x.loaded && x.tool === 'trend'; });
    assert.equal(await pen.getAttribute('aria-pressed'), 'true', 'Alt＋T 自己展開');
    assert.equal(await trend.isVisible(), true);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('查核第 1 輪：點線選取時手抖一點不改線；按在端點旁邊沒移動不改；連點兩下只差幾點不存（看不到的線）', async () => {
  const { page, errors, close } = await open(ONE());
  try {
    const d = await drawTrend(page, 95, 110);
    await press(page, 'Escape');
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const [a, b] = (await inspect(page)).items[0]!.anchors as { x: number; y: number }[];
    const mid = { x: box.x + (a!.x + b!.x) / 2, y: box.y + (a!.y + b!.y) / 2 };
    // 按下、抖 2 點、放開：選取，線不改
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.down();
    await page.mouse.move(mid.x + 2, mid.y + 1);
    await page.mouse.up();
    assert.equal((await inspect(page)).selected, d.id);
    // 按在端點旁邊 3 點、抖 1 點、放開：端點不跳
    await page.mouse.move(box.x + b!.x + 3, box.y + b!.y + 2);
    await page.mouse.down();
    await page.mouse.move(box.x + b!.x + 4, box.y + b!.y + 2);
    await page.mouse.up();
    await nextFrame(page);
    await page.waitForTimeout(50);
    assert.deepEqual((await lines(page))[0], d, '沒有送修改');
    // 拖端點：端點跟著移動的量走，不先跳到游標上
    await page.mouse.move(box.x + b!.x + 3, box.y + b!.y + 2);
    await page.mouse.down();
    await page.keyboard.down('Alt');
    await page.mouse.move(box.x + b!.x + 3, box.y + b!.y + 32, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await page.waitForFunction(() => window.D.server.lines()[0]?.revision === 2);
    const nb = (await inspect(page)).items[0]!.anchors[1]!;
    assert.ok(Math.abs(nb.x - b!.x) < 0.5 && Math.abs(nb.y - (b!.y + 30)) < 1, `端點移了 30 點：${JSON.stringify([b, nb])}`);
    // 把端點拖到另一端上面（Alt 不吸附）：停在還看得到的地方（至少 8 點），不存一條看不到的線
    const na = (await inspect(page)).items[0]!.anchors[0]!;
    await page.mouse.move(box.x + nb.x, box.y + nb.y);
    await page.mouse.down();
    await page.keyboard.down('Alt');
    await page.mouse.move(box.x + na.x + 1, box.y + na.y, { steps: 12 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await page.waitForFunction(() => window.D.server.lines()[0]?.revision === 3);
    const ends = (await inspect(page)).items[0]!;
    assert.ok(ends.visible && Math.hypot(ends.anchors[1]!.x - ends.anchors[0]!.x, ends.anchors[1]!.y - ends.anchors[0]!.y) >= 8, `兩端至少 8 點：${JSON.stringify(ends.anchors)}`);
    // 連點兩下只差 2 點：不存
    await pickTool(page, 'trend');
    const p = await at(page, 60, 'high', -30);
    await page.keyboard.down('Alt');
    await page.mouse.click(p.x, p.y);
    await page.mouse.click(p.x + 2, p.y);
    await page.keyboard.up('Alt');
    await page.waitForTimeout(50);
    assert.equal((await lines(page)).length, 1, '短於 8 點的不存');
    assert.equal((await inspect(page)).creating, true, '還在等第二下');
    await press(page, 'Escape');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('查核第 1 輪：還原圖上除息前的水平線改固定價格、再改回來，線不動；時間軸標籤寫錨點自己的時間', async () => {
  const { page, errors, close } = await open(ONE());
  try {
    await pickTool(page, 'hline');
    const h = await at(page, 100, 'high', -30);
    await page.mouse.click(h.x, h.y);
    await serverHas(page, 1);
    const y0 = (await inspect(page)).items[0]!.anchors[0]!.y;
    const priceY = (p: number) => page.evaluate((pp) => window.D.surfaces.k1!.view()!.yOf(pp)!, p);
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="fixed"]').click();
    await page.waitForFunction(() => window.D.server.lines()[0]?.points[0]?.t === undefined);
    const fixed = (await lines(page))[0]!.points[0]!.p;
    assert.ok(Math.abs((await priceY(fixed / 100)) - y0) < 1, `固定價格在原本的位置（${fixed}）`);
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="fixed"]').click();
    await page.waitForFunction(() => window.D.server.lines()[0]?.points[0]?.t !== undefined);
    // 跟著 K 棒（時間在最後一根）：線還在原本的位置
    await nextFrame(page);
    const y2 = await page.evaluate(() => { const r = window.D.layers.k1!.inspect(); return r.loaded ? r.items[0]!.anchors[0]?.y : undefined; });
    assert.ok(y2 !== undefined && Math.abs(y2 - y0) < 1, `跟著 K 棒也在原本的位置：${y2} / ${y0}`);
    await press(page, 'Escape');

    // 時間軸標籤：5 分 K 吸在某一根的最高價，寫那一根的開始時間
    await mode(page, '5', '5m');
    const n = await page.evaluate(() => window.D.surfaces.k1!.data()!.bars.length);
    const d = await drawTrend(page, n - 40, n - 10);
    const r = await inspect(page);
    assert.equal(r.selected, d.id);
    const want = await page.evaluate(([i, j]) => [Number(i), Number(j)].map((k) => {
      const b = window.D.surfaces.k1!.data()!.bars[k]!;
      const m = new Date(b.start / 1000 + 8 * 3600_000);
      return `${b.tradingDay.slice(5)} ${String(m.getUTCHours()).padStart(2, '0')}:${String(m.getUTCMinutes()).padStart(2, '0')}`;
    }), [String(n - 40), String(n - 10)]);
    assert.deepEqual(r.timeLabels, want, '吸附的端點寫那一根的開始');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('查核第 1 輪：除權息清單還沒到時，還原圖上不能畫（存的原始價格會錯）；到了就能畫', async () => {
  const { page, errors, close } = await open(ONE({ actionsDelay: 1500 }));
  try {
    await pickTool(page, 'trend');
    const a = await at(page, 100);
    const b = await at(page, 110);
    await page.mouse.click(a.x, a.y);
    await page.mouse.move(b.x, b.y, { steps: 3 });
    await page.mouse.click(b.x, b.y);
    await page.waitForTimeout(50);
    assert.equal((await lines(page)).length, 0, '清單還沒到：不畫');
    await page.waitForFunction(() => window.D.actionsAsked() > 0);
    await page.waitForTimeout(1600);
    await page.mouse.click(a.x, a.y);
    await page.mouse.move(b.x, b.y, { steps: 3 });
    await page.mouse.click(b.x, b.y);
    await serverHas(page, 1);
    const p = (await lines(page))[0]!.points[0]!.p;
    assert.ok(Math.abs(p * 0.9 - a.bar.highUnits) < a.bar.highUnits * 0.01, `存原始價格：${p}`);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('查核第 1 輪：上一步把選取中的線藏起來就取消選取；拖到一半換股，另一張圖回原位；週 K 整條拖不到半根，時間都不變', async () => {
  const { page, errors, close } = await open(TWO);
  try {
    const d = await drawTrend(page, 95, 110);
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    // 藏起來、顯示、選取、上一步（又藏起來）：不再選著
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="hide"]').click();
    await page.waitForFunction(() => window.D.server.lines()[0]?.hidden === true);
    await clickExtra(page, '.dr-unhide');
    await page.waitForFunction(() => window.D.server.lines()[0]?.hidden === false);
    const [a, b] = (await inspect(page)).items[0]!.anchors as { x: number; y: number }[];
    const mid = { x: box.x + (a!.x + b!.x) / 2, y: box.y + (a!.y + b!.y) / 2 };
    await page.mouse.click(mid.x, mid.y);
    assert.equal((await inspect(page)).selected, d.id);
    await press(page, 'Control+z');
    await page.waitForFunction(() => window.D.server.lines()[0]?.hidden === true);
    assert.equal((await inspect(page)).selected, undefined, '藏起來的不再選著');
    await press(page, 'Delete');
    await page.waitForTimeout(50);
    assert.equal((await lines(page)).length, 1, 'Delete 不會刪到看不到的線');
    await press(page, 'Control+y');
    await page.waitForFunction(() => window.D.server.lines()[0]?.hidden === false);

    // 拖到一半換股：另一張圖回原位
    const k2before = (await inspect(page, 'k2')).items[0]!.anchors;
    const rev = (await lines(page))[0]!.revision;
    await page.mouse.click(mid.x, mid.y);
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.down();
    await page.mouse.move(mid.x + 40, mid.y + 30, { steps: 5 });
    assert.notDeepEqual((await inspect(page, 'k2')).items[0]!.anchors, k2before, '拖到一半另一張跟著動');
    await page.evaluate(() => window.D.setInstrument('k1', 'SIM:9102'));
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.instrument === 'SIM:9102'; });
    await page.mouse.up();
    await nextFrame(page);
    assert.deepEqual((await inspect(page, 'k2')).items[0]!.anchors, k2before, '換股：另一張回原位');
    assert.equal((await lines(page))[0]!.revision, rev, '沒有送修改');
    await page.evaluate(() => window.D.setInstrument('k1', 'SIM:9101'));
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.instrument === 'SIM:9101' && r.items.length === 1; });

    // 週 K 整條拖不到半根（往右 0.4 根、往下 20 點）：兩端的時間都不變
    await mode(page, 'w', '1w+adj');
    const spacing = await page.evaluate(() => window.D.surfaces.k1!.view()!.barSpacing);
    const [wa, wb] = (await inspect(page)).items[0]!.anchors as { x: number; y: number }[];
    const wm = { x: box.x + (wa!.x + wb!.x) / 2, y: box.y + (wa!.y + wb!.y) / 2 };
    await page.mouse.click(wm.x, wm.y);
    assert.equal((await inspect(page)).selected, d.id);
    const before = (await lines(page))[0]!;
    await page.mouse.move(wm.x, wm.y);
    await page.mouse.down();
    await page.mouse.move(wm.x + spacing * 0.4, wm.y + 20, { steps: 5 });
    await page.mouse.up();
    await page.waitForFunction((r) => window.D.server.lines()[0]!.revision > r, before.revision);
    const after = (await lines(page))[0]!;
    assert.deepEqual(after.points.map((p) => p.t), before.points.map((p) => p.t), '兩端的時間都不變');
    assert.notDeepEqual(after.points.map((p) => p.p), before.points.map((p) => p.p), '價格變了');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('查核第 1 輪沒測到的：Alt＋T 選工具、吸其他線的端點、Shift 45 度、貼上的線不帶鎖定、拖到一半 Esc 回原位、關掉圖之後重新連線不出錯', async () => {
  const { page, errors, close } = await open({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }] });
  try {
    // Alt＋T：還沒載入也能選工具
    await holder(page).focus();
    await page.keyboard.press('Alt+KeyT');
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.tool === 'trend'; });
    await press(page, 'Escape');
    const d = await drawTrend(page, 90, 100);
    // 第二條從第一條的終點附近（偏 4 點）開始：吸到那個端點，存一模一樣的錨點
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const end = (await inspect(page)).items[0]!.anchors[1]!;
    await pickTool(page, 'trend');
    await page.mouse.click(box.x + end.x + 3, box.y + end.y - 3);
    const far = await at(page, 112, 'low', 40);
    await page.mouse.move(far.x, far.y, { steps: 3 });
    await page.keyboard.down('Alt');
    await page.mouse.click(far.x, far.y);
    await page.keyboard.up('Alt');
    await serverHas(page, 2);
    const second = (await lines(page)).find((x) => x.id !== d.id)!;
    assert.deepEqual(second.points[0], d.points[1], '吸到另一條的端點');
    // Shift 45 度：往右下拖，畫面上兩端的橫、縱距離一樣
    await pickTool(page, 'trend');
    const s0 = await at(page, 60, 'high', -60);
    await page.mouse.click(s0.x, s0.y);
    await page.keyboard.down('Shift');
    await page.mouse.move(s0.x + 80, s0.y + 70, { steps: 3 });
    await page.mouse.click(s0.x + 80, s0.y + 70);
    await page.keyboard.up('Shift');
    await serverHas(page, 3);
    const diag = (await inspect(page)).items.at(-1)!.anchors as { x: number; y: number }[];
    assert.ok(Math.abs(Math.abs(diag[1]!.x - diag[0]!.x) - Math.abs(diag[1]!.y - diag[0]!.y)) < 1.5, `45 度：${JSON.stringify(diag)}`);
    // 鎖定之後複製貼上：貼出來的不鎖定
    await page.locator('.surface-panel[data-key="k1"] .dr-bar button[data-act="lock"]').click();
    await page.waitForFunction(() => window.D.server.lines().some((x) => x.locked));
    await press(page, 'Control+c');
    await press(page, 'Control+v');
    await serverHas(page, 4);
    assert.equal((await lines(page)).filter((x) => x.locked).length, 1, '貼上的不帶鎖定');
    // 拖到一半按 Esc：回原位、不送
    const it = (await inspect(page)).items.find((x) => x.id === d.id)!;
    const [a, b] = it.anchors as { x: number; y: number }[];
    const mid = { x: box.x + (a!.x + b!.x) / 2, y: box.y + (a!.y + b!.y) / 2 };
    await press(page, 'Escape');
    await page.mouse.click(mid.x, mid.y);
    const rev = (await lines(page)).find((x) => x.id === d.id)!.revision;
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.down();
    await page.mouse.move(mid.x + 30, mid.y + 30, { steps: 4 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await nextFrame(page);
    assert.deepEqual((await inspect(page)).items.find((x) => x.id === d.id)!.anchors, it.anchors, 'Esc：回原位');
    assert.equal((await lines(page)).find((x) => x.id === d.id)!.revision, rev, '沒有送');
    // 關掉這張圖：之後別處改線，這張不再收到（沒有留下監聽）
    await page.evaluate(() => window.D.dispose('k1'));
    await page.evaluate(() => window.D.server.setOpen(false));
    await page.evaluate(() => window.D.server.setOpen(true));
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('查核第 2 輪：一檔的除權息清單拿不到，換別檔馬上拿；拿不到的那一檔沒有跳動也會自己再拿', async () => {
  const { page, errors, close } = await open(ONE({ actionsFail: { instruments: ['SIM:9102'], times: 2 }, actionsRetryMs: 1500 }, 'SIM:9102'));
  try {
    await pickTool(page, 'trend');
    await press(page, 'Escape');
    await page.waitForFunction(() => window.D.actionsAsked() >= 1);
    // 9102 拿不到之後馬上換 9101：9101 照樣拿、照樣能畫
    await page.evaluate(() => window.D.setInstrument('k1', 'SIM:9101'));
    await page.waitForFunction(() => window.D.actionsAsked() >= 2, null, { timeout: 1_000 });
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.instrument === 'SIM:9101'; });
    await drawTrend(page, 95, 110);
    // 換回 9102：又拿不到（第 2 次）；測試頁沒有跳動，只有自己排的那一次會再拿，拿到之後能畫
    await page.evaluate(() => window.D.setInstrument('k1', 'SIM:9102'));
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.instrument === 'SIM:9102'; });
    await page.waitForFunction(() => window.D.actionsAsked() >= 4, null, { timeout: 5_000 });
    await page.waitForTimeout(100);
    const d = await drawTrend(page, 95, 110);
    assert.equal(d.instrument, 'SIM:9102');
    noSecrets(errors);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('查核第 2 輪：日 K 吸高點的線在 5 分 K 上直直拖，端點不橫跳；拖端點停在同一根也不存看不到的線；畫到一半縮放，Shift 水平照樣水平', async () => {
  const { page, errors, close } = await open(TWO);
  try {
    const d = await drawTrend(page, 117, 119);
    assert.deepEqual(d.points.map((p) => p.snap?.at), ['high', 'high']);
    await mode(page, '5', '5m');
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const it0 = (await inspect(page)).items[0]!;
    const [a, b] = it0.anchors as { x: number; y: number }[];
    assert.ok(a!.x > 0 && b!.x < box.width, `兩端都在畫面上：${JSON.stringify(it0.anchors)}`);
    // 先 Alt 拖第一端往下 20 點（還吸附著）：那一端的橫座標不變
    const mid = { x: box.x + (a!.x + b!.x) / 2, y: box.y + (a!.y + b!.y) / 2 };
    await page.mouse.click(mid.x, mid.y);
    assert.equal((await inspect(page)).selected, d.id);
    await page.mouse.move(box.x + a!.x, box.y + a!.y);
    await page.mouse.down();
    await page.keyboard.down('Alt');
    await page.mouse.move(box.x + a!.x, box.y + a!.y + 20, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await page.waitForFunction(() => window.D.server.lines()[0]?.revision === 2);
    await nextFrame(page);
    const [a2, b2] = (await inspect(page)).items[0]!.anchors as { x: number; y: number }[];
    assert.ok(Math.abs(a2!.x - a!.x) < 0.5 && Math.abs(a2!.y - a!.y - 20) < 1, `端點直直往下：${JSON.stringify([a, a2])}`);
    assert.equal((await lines(page))[0]!.points[1]!.snap?.at, 'high', '另一端還吸附著');
    // 再整條往下拖 20 點、橫向不動（第二端還吸附著）：兩端的橫座標不變
    const mid2 = { x: box.x + (a2!.x + b2!.x) / 2, y: box.y + (a2!.y + b2!.y) / 2 };
    await page.mouse.move(mid2.x, mid2.y);
    await page.mouse.down();
    await page.mouse.move(mid2.x, mid2.y + 20, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => window.D.server.lines()[0]?.revision === 3);
    await nextFrame(page);
    const [a3, b3] = (await inspect(page)).items[0]!.anchors as { x: number; y: number }[];
    assert.ok(Math.abs(a3!.x - a2!.x) < 0.5 && Math.abs(b3!.x - b2!.x) < 0.5, `橫座標不變：${JSON.stringify([a2, b2, a3, b3])}`);
    assert.ok(Math.abs(a3!.y - a2!.y - 20) < 1 && Math.abs(b3!.y - b2!.y - 20) < 1, `往下 20 點：${JSON.stringify([a2, b2, a3, b3])}`);
    await press(page, 'Escape');

    // 日 K：第 60、61 根（相鄰）畫一條斜線，再把第二端拖到第一端的高度、同一根裡偏 2.5 點：存的時間不變，實際只差一根，太短不收
    await holder(page).focus();
    await page.keyboard.press('d');
    await page.waitForFunction(() => /^1d/.test(document.querySelector('.surface-panel[data-key="k1"] .kl-chart')?.getAttribute('data-shown-mode') ?? ''), null, { timeout: 10_000 });
    await nextFrame(page);
    await pickTool(page, 'trend');
    const p0 = await at(page, 60, 'high', -30);
    const p1 = await at(page, 61, 'high', -70);
    await page.keyboard.down('Alt');
    await page.mouse.click(p0.x, p0.y);
    await page.mouse.click(p1.x, p1.y);
    await page.keyboard.up('Alt');
    await serverHas(page, 2);
    const short = (await lines(page)).at(-1)!;
    const sIt = (await inspect(page)).items.find((x) => x.id === short.id)!;
    const [s0, s1] = sIt.anchors as { x: number; y: number }[];
    await page.mouse.move(box.x + s1!.x, box.y + s1!.y);
    await page.mouse.down();
    await page.keyboard.down('Alt');
    await page.mouse.move(box.x + s1!.x + 2.5, box.y + s0!.y, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await page.waitForTimeout(100);
    await nextFrame(page);
    const after = (await inspect(page)).items.find((x) => x.id === short.id)!;
    const len = Math.hypot(after.anchors[1]!.x - after.anchors[0]!.x, after.anchors[1]!.y - after.anchors[0]!.y);
    assert.ok(after.visible && len >= 8, `還看得到（${len.toFixed(1)} 點）`);
    await press(page, 'Escape');

    // 畫到一半滾輪放大，再 Shift 點第二下：水平線兩端價格一樣
    await pickTool(page, 'trend');
    const q0 = await at(page, 80, 'high', -40);
    await page.keyboard.down('Alt');
    await page.mouse.click(q0.x, q0.y);
    await page.keyboard.up('Alt');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, -120); await nextFrame(page); }
    const q1 = { x: box.x + box.width - 40, y: box.y + box.height / 2 + 30 };
    await page.mouse.move(q1.x, q1.y, { steps: 3 });
    await page.keyboard.down('Shift');
    await page.mouse.move(q1.x + 1, q1.y, { steps: 2 });
    await page.mouse.click(q1.x + 1, q1.y);
    await page.keyboard.up('Shift');
    await serverHas(page, 3);
    const flat = (await lines(page)).at(-1)!;
    const [f0, f1] = (await inspect(page)).items.find((x) => x.id === flat.id)!.anchors as { x: number; y: number }[];
    assert.ok(Math.abs(f0!.y - f1!.y) < 0.5, `Shift 水平：${JSON.stringify([f0, f1])}`);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('查核第 2 輪：拖到一半換週期（資料整段換），另一張圖回原位、不送；沒吸附的端點，時間軸標籤寫它自己的時間', async () => {
  const { page, errors, close } = await open(TWO);
  try {
    const d = await drawTrend(page, 95, 110);
    const box = await page.evaluate(() => window.D.paneBox('k1'));
    const [a, b] = (await inspect(page)).items[0]!.anchors as { x: number; y: number }[];
    const mid = { x: box.x + (a!.x + b!.x) / 2, y: box.y + (a!.y + b!.y) / 2 };
    await page.mouse.click(mid.x, mid.y);
    const k2before = (await inspect(page, 'k2')).items[0]!.anchors;
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.down();
    await page.mouse.move(mid.x + 40, mid.y + 30, { steps: 5 });
    assert.notDeepEqual((await inspect(page, 'k2')).items[0]!.anchors, k2before, '拖到一半另一張跟著動');
    await page.keyboard.press('w');
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k1"] .kl-chart')?.getAttribute('data-shown-mode') === '1w+adj', null, { timeout: 10_000 });
    await page.mouse.move(mid.x + 60, mid.y + 40, { steps: 2 });
    await page.mouse.up();
    await nextFrame(page);
    // 另一張的價格位置回到原本的（橫座標會跟著同步的畫面範圍變，不看）
    assert.deepEqual((await inspect(page, 'k2')).items[0]!.anchors.map((x) => x?.y), k2before.map((x) => x?.y), '換週期：另一張回原位');
    assert.equal((await lines(page))[0]!.revision, d.revision, '沒有送修改');
    await press(page, 'Escape');

    // 5 分 K：Alt 點在一根的正中間（不吸附），時間軸標籤寫那一刻，不是那一根的開始
    await mode(page, '5', '5m');
    const n = await page.evaluate(() => window.D.surfaces.k1!.data()!.bars.length);
    await pickTool(page, 'trend');
    const u0 = await at(page, n - 40, 'high', -30);
    const u1 = await at(page, n - 10, 'high', -30);
    await page.keyboard.down('Alt');
    await page.mouse.click(u0.x, u0.y);
    await page.mouse.click(u1.x, u1.y);
    await page.keyboard.up('Alt');
    await serverHas(page, 2);
    const u = (await lines(page)).at(-1)!;
    assert.ok(u.points.every((p) => !p.snap));
    const r = await inspect(page);
    const fmt = (t: number) => { const m = new Date(t / 1000 + 8 * 3600_000); return `${String(m.getUTCMonth() + 1).padStart(2, '0')}-${String(m.getUTCDate()).padStart(2, '0')} ${String(m.getUTCHours()).padStart(2, '0')}:${String(m.getUTCMinutes()).padStart(2, '0')}`; };
    assert.deepEqual(r.timeLabels, u.points.map((p) => fmt(p.t!)), '寫錨點自己的時間');
    const starts = await page.evaluate(([i, j]) => [Number(i), Number(j)].map((k) => window.D.surfaces.k1!.data()!.bars[k]!.start), [String(n - 40), String(n - 10)]);
    assert.notDeepEqual(r.timeLabels, starts.map(fmt), '不是那一根的開始');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
