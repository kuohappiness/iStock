// 畫線其他工具與 P11-O 外觀（畫線第 5 段，docs/tasks/drawing.md 的 DR-5-3、DR-5-4，與 backlog 給第 5 段的三列）：
// 和 drawing.e2e.ts 同一個測試頁（K 線面板＋真的畫線模組，假資料、虛構代號，假伺服器在頁面裡），用真的滑鼠與鍵盤畫。
// DR-5-1 是截圖並排（不進 repo）、DR-5-2 是 drawing-perf.ts --kinds all。
// 用法：node --test apps/web/e2e/drawing-tools.e2e.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const ONE = (extra: Partial<DrawingPageConfig> = {}): DrawingPageConfig => ({ layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }], ...extra });
const TWO: DrawingPageConfig = { layout: 'desktop', panels: [{ key: 'k1', instrument: 'SIM:9101' }, { key: 'k2', instrument: 'SIM:9101' }] };
const open = (config: DrawingPageConfig) => openSurfacePage(browser, built, config as never);
const panel = (page: Page, key = 'k1') => page.locator(`.surface-panel[data-key="${key}"]`);
const holder = (page: Page, key = 'k1') => panel(page, key).locator('.kl-chart');
const nextFrame = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const inspect = async (page: Page, key = 'k1') => {
  const r = await page.evaluate((k) => window.D.layers[k]!.inspect(), key);
  assert.ok(r.loaded, '畫線的程式載入了');
  return r;
};
const lines = (page: Page) => page.evaluate(() => window.D.server.lines());
const serverHas = (page: Page, n: number) => page.waitForFunction((count) => window.D.server.lines().length === count, n, { timeout: 5_000 });
async function at(page: Page, i: number, which: 'high' | 'low' | 'open' | 'close' = 'high', dy = -3, key = 'k1') {
  const box = await page.evaluate((k) => window.D.paneBox(k), key);
  const b = await page.evaluate(([k, n]) => window.D.barAt(k!, Number(n)), [key, String(i)] as const);
  return { x: box.x + b.x, y: box.y + b[which] + dy, bar: b, box };
}
async function pickTool(page: Page, kind: string, key = 'k1', ready = true) {
  await panel(page, key).locator(`.dr-tool[data-tool="${kind}"]`).click();
  await page.waitForFunction(([k, t]) => { const r = window.D.layers[k!]!.inspect(); return r.loaded && r.tool === t; }, [key, kind] as const);
  // 還原圖：等除權息清單到了才能畫
  if (ready) await page.waitForFunction((k) => { const r = window.D.layers[k]!.inspect(); return r.loaded && !/等除權息/.test(r.hint); }, key);
}
/** 工具列下半的按鈕：K 線那一格放不下時收在「⋯」裡，先展開（畫線第 6 段）。 */
async function clickExtra(page: Page, sel: string, key = 'k1') {
  const p = page.locator(`.surface-panel[data-key="${key}"]`);
  if (await p.locator('.dr-more').isVisible()) await p.locator('.dr-more').click();
  await p.locator(sel).click();
}
const click = async (page: Page, p: { x: number; y: number }) => { await page.mouse.move(p.x, p.y, { steps: 3 }); await page.mouse.click(p.x, p.y); };
const press = async (page: Page, key: string) => { await holder(page).focus(); await page.keyboard.press(key); await nextFrame(page); };
const barButton = (page: Page, act: string, key = 'k1') => panel(page, key).locator(`.dr-bar button[data-act="${act}"]`);
/** 不帶線的文字、代號的 console 錯誤（規格 3.2）。 */
const noSecrets = (errors: string[], words: string[] = []) => {
  for (const e of errors) {
    assert.doesNotMatch(e, /9101|9102|SIM:/, `console 出現代號：${e}`);
    for (const w of words) assert.ok(!e.includes(w), `console 出現線的文字：${e}`);
  }
};

test('平行通道（三下）、矩形（兩下）、買賣點（點在 K 棒下半是買、上半是賣）：存到伺服器、畫出填色與小框，點得到', async () => {
  const { page, errors, close } = await open(ONE());
  try {
    await pickTool(page, 'channel');
    // 除權息清單到了（還原圖才能畫）：資訊列右側寫畫哪一種、這一下要做什麼
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && /平行通道.*點一下放下底線的起點/.test(r.hint); });
    await click(page, await at(page, 60, 'low', 0));
    await click(page, await at(page, 80, 'low', 0));
    assert.match((await inspect(page)).hint, /點一下定通道的寬/, '第三下的提示');
    await click(page, await at(page, 70, 'high', -20));
    await serverHas(page, 1);
    const ch = (await lines(page))[0]!;
    assert.equal(ch.kind, 'channel');
    assert.equal(ch.points.length, 3);
    assert.equal((await inspect(page)).hint, '', '畫完了，提示收掉');
    assert.equal((await inspect(page)).items[0]!.parts, 3, '通道：底線、平行線、中線');

    await pickTool(page, 'rect');
    await click(page, await at(page, 30, 'high', -10));
    await click(page, await at(page, 45, 'low', 10));
    await serverHas(page, 2);
    assert.equal((await lines(page))[1]!.kind, 'rect');
    // 矩形裡面有淡淡的填色：比旁邊沒有東西的地方多一點點顏色（讀畫布的透明度沒有用，看和 K 線底色不一樣）
    const r = await inspect(page);
    const rect = r.items.find((x) => x.kind === 'rect')!;
    assert.ok(rect.anchors[0] && rect.anchors[1]);
    assert.equal(rect.parts, 4, '矩形四邊');
    await nextFrame(page);
    assert.equal((await inspect(page)).fills, 2, '通道、矩形各一塊填色');
    await barButton(page, 'extend').click();
    await page.waitForFunction(() => window.D.server.lines()[1]?.style.extend === 'right');
    await nextFrame(page);
    assert.equal((await inspect(page)).items.find((x) => x.kind === 'rect')!.parts, 3, '往右延伸到最新：不畫右邊');

    // 買點：點在第 90 根的最低價下面；賣點：第 95 根最高價上面（吸附最低、最高）
    await pickTool(page, 'mark');
    await click(page, await at(page, 90, 'low', 4));
    await serverHas(page, 3);
    await pickTool(page, 'mark');
    await click(page, await at(page, 95, 'high', -4));
    await serverHas(page, 4);
    const marks = (await lines(page)).filter((d) => d.kind === 'mark');
    assert.deepEqual(marks.map((d) => d.side), ['buy', 'sell']);
    assert.deepEqual(marks.map((d) => d.style.color), ['up', 'down'], '買用漲色、賣用跌色');
    assert.deepEqual((await inspect(page)).items.filter((x) => x.kind === 'mark').map((x) => x.mark), ['buy 1', 'sell 1']);
    // 點小框選取（框在三角形下面）
    await press(page, 'Escape');
    const buy = await at(page, 90, 'low', 22);
    await page.mouse.click(buy.x, buy.y);
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.selected !== undefined; });
    assert.equal((await inspect(page)).selected, marks[0]!.id, '點買點的小框選到那一個');
    await barButton(page, 'side').click();
    await page.waitForFunction((id) => window.D.server.lines().find((d) => d.id === id)?.side === 'sell', marks[0]!.id);
    await nextFrame(page);
    assert.deepEqual((await inspect(page)).items.filter((x) => x.kind === 'mark').map((x) => x.mark), ['sell 1', 'sell 2'], '改成賣點之後照時間重排序號');
    // 吸附關掉：點在 K 棒上半是賣、下半是買（不靠吸到最高、最低）
    await clickExtra(page, '.dr-snap');
    await page.waitForFunction(() => window.D.settings.get('snap') === false);
    await pickTool(page, 'mark');
    await click(page, await at(page, 70, 'high', 2));
    await serverHas(page, 5);
    await pickTool(page, 'mark');
    await click(page, await at(page, 72, 'low', -2));
    await serverHas(page, 6);
    assert.deepEqual((await lines(page)).slice(4).map((d) => [d.side, d.points[0]!.snap]), [['sell', undefined], ['buy', undefined]]);
    noSecrets(errors);
  } finally { await close(); }
});

test('文字註記：點一下打字、Enter 存；貼上 \\r\\n 與 Tab 的多行字存得進去（backlog 第 1 段 S7）；點兩下改字；Esc 不存；文字不進 console', async () => {
  const { page, errors, close } = await open(ONE());
  try {
    const SECRET = '前高壓力測試字';
    await pickTool(page, 'text');
    await click(page, await at(page, 50, 'high', -30));
    const box = panel(page).locator('.dr-text-edit');
    await box.waitFor();
    await box.fill(`${SECRET}\r\n第二行\t有 Tab`);
    await box.press('Enter');
    await serverHas(page, 1);
    const d = (await lines(page))[0]!;
    assert.equal(d.kind, 'text');
    assert.equal(d.text, `${SECRET}\n第二行 有 Tab`, '\\r\\n 換成 \\n、Tab 換成空白');
    assert.equal(await box.count(), 0, '打字框收掉');
    // 點兩下文字改字
    await press(page, 'Escape');
    await nextFrame(page);
    const p = await at(page, 50, 'high', -30);
    await page.mouse.click(p.x + 20, p.y);
    await page.mouse.click(p.x + 20, p.y);
    await box.waitFor();
    await box.fill('改過的字');
    await box.press('Enter');
    await page.waitForFunction(() => window.D.server.lines()[0]?.text === '改過的字');
    // 新的一個、Esc：不存
    await pickTool(page, 'text');
    await click(page, await at(page, 20, 'low', 30));
    await box.waitFor();
    await box.fill('不要的');
    await box.press('Escape');
    await nextFrame(page);
    assert.equal((await lines(page)).length, 1, 'Esc 不存');
    // 空白的不存
    await pickTool(page, 'text');
    await click(page, await at(page, 25, 'low', 30));
    await box.waitFor();
    await box.fill('   ');
    await box.press('Enter');
    await nextFrame(page);
    assert.equal((await lines(page)).length, 1, '空白的不存');
    noSecrets(errors, [SECRET, '改過的字', '不要的']);
  } finally { await close(); }
});

test('DR-5-3 量尺量完下一次點擊消失（不存）；Shift 拖一下也能量；釘住的存檔、另一張圖也看得到', async () => {
  const { page, close } = await open(TWO);
  try {
    await pickTool(page, 'measure');
    const a = await at(page, 40, 'low', 0);
    const b = await at(page, 86, 'high', 0);
    await click(page, a);
    await click(page, b);
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.ruler !== undefined; });
    const r = await inspect(page);
    assert.equal(r.ruler!.bars, 46, '寫幾根');
    assert.ok(r.ruler!.days > 46, `寫經過幾天（日曆天）：${r.ruler!.days}`);
    assert.ok(r.bar, '量完浮出小工具列（釘住、關掉）');
    assert.equal((await lines(page)).length, 0, '臨時的量尺不存');
    // 下一次點圖：消失
    const c = await at(page, 100, 'close', 0);
    await page.mouse.click(c.x, c.y);
    await nextFrame(page);
    assert.equal((await inspect(page)).ruler, undefined, '下一次點擊就消失');

    // Shift 拖一下就量（沒選工具）
    await page.keyboard.down('Shift');
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.ruler !== undefined; });
    // 釘住：存成一條線，另一張圖也畫
    await barButton(page, 'pin').click();
    await serverHas(page, 1);
    const m = (await lines(page))[0]!;
    assert.equal(m.kind, 'measure');
    assert.equal((await inspect(page)).ruler, undefined);
    await page.waitForFunction((id) => { const r = window.D.layers.k2!.inspect(); return r.loaded && r.items.some((x) => x.id === id); }, m.id);
    // 釘住的下一次點擊不消失
    await page.mouse.click(c.x, c.y);
    await nextFrame(page);
    assert.ok((await inspect(page)).items.some((x) => x.id === m.id && x.visible), '釘住的留著');
  } finally { await close(); }
});

test('浮動小工具列：改顏色、粗細、線型、延伸、只在某些週期顯示；鎖定全部、隱藏全部（跟著人走，兩張圖一起）、刪除全部可以上一步', async () => {
  const { page, close } = await open(TWO);
  try {
    await pickTool(page, 'trend');
    await click(page, await at(page, 60, 'high'));
    await click(page, await at(page, 80, 'high'));
    await serverHas(page, 1);
    const id = (await lines(page))[0]!.id;
    const bar = panel(page).locator('.dr-bar');
    await bar.waitFor();
    // 小工具列在線的下方（不蓋到線）
    const lineBox = await at(page, 80, 'high');
    const bb = (await bar.boundingBox())!;
    assert.ok(bb.y > lineBox.y || bb.y + bb.height < lineBox.y, '不蓋在端點上');
    await barButton(page, 'color').click();
    await panel(page).locator('.dr-pop .dr-swatch[aria-label="粉"]').click();
    await page.waitForFunction((x) => window.D.server.lines().find((d) => d.id === x)?.style.color === 'c3', id);
    await barButton(page, 'line').click();
    await panel(page).locator('.dr-pop button[aria-label="3 點"]').click();
    await barButton(page, 'line').click();
    await panel(page).locator('.dr-pop button[aria-label="虛線"]').click();
    await barButton(page, 'extend').click();
    await page.waitForFunction((x) => { const d = window.D.server.lines().find((l) => l.id === x); return d?.style.width === 3 && d.style.dash === 'dash' && d.style.extend === 'both'; }, id);
    // 只在日 K 顯示：換到週 K 不畫
    await barButton(page, 'intervals').click();
    await panel(page).locator('.dr-pop .dr-check', { hasText: /^日$/ }).click();
    await page.waitForFunction((x) => JSON.stringify(window.D.server.lines().find((l) => l.id === x)?.intervals) === '["1d"]', id);
    await holder(page).focus();
    await page.keyboard.press('w');
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k1"] .kl-chart')?.getAttribute('data-shown-mode') === '1w+adj', undefined, { timeout: 10_000 });
    await nextFrame(page);
    assert.equal((await inspect(page)).items.find((x) => x.id === id)?.visible, false, '週 K 不畫只勾日 K 的線');
    await page.keyboard.press('d');
    await page.waitForFunction(() => document.querySelector('.surface-panel[data-key="k1"] .kl-chart')?.getAttribute('data-shown-mode') === '1d+adj', undefined, { timeout: 10_000 });

    // 第二條，再鎖定全部
    await pickTool(page, 'hline');
    await click(page, await at(page, 30, 'close', 0));
    await serverHas(page, 2);
    await clickExtra(page, '.dr-lock-all');
    await page.waitForFunction(() => window.D.server.lines().every((d) => d.locked));
    await clickExtra(page, '.dr-lock-all');
    await page.waitForFunction(() => window.D.server.lines().every((d) => !d.locked));

    // 隱藏全部：這一檔兩張圖都不畫、點不到；設定裡記著這一檔（線本身不改）
    await clickExtra(page, '.dr-hide-all');
    await page.waitForFunction(() => { const a = window.D.layers.k1!.inspect(); const b = window.D.layers.k2!.inspect(); return a.loaded && b.loaded && a.hideAll && b.hideAll; });
    assert.deepEqual(await page.evaluate(() => window.D.settings.get('hideAll')), ['SIM:9101']);
    assert.ok((await lines(page)).every((d) => !d.hidden), '線本身沒改');
    const mid = await at(page, 70, 'high');
    await page.mouse.click(mid.x, mid.y);
    assert.equal((await inspect(page)).selected, undefined, '隱藏全部時點不到線');
    await clickExtra(page, '.dr-hide-all');
    await page.waitForFunction(() => { const a = window.D.layers.k1!.inspect(); return a.loaded && !a.hideAll; });

    // 刪除全部：先問「刪除 2 條線？　確定」，按確定才刪（畫線第 7 段，使用者 2026-12-18 選先問一次）；刪完出現「已刪除 2 條　復原」
    const undoBar = page.locator('.surface-panel[data-key="k1"] .dr-undo');
    const deleteAll = async () => {
      await clickExtra(page, '.dr-delete-all');
      await undoBar.waitFor({ state: 'visible' });
      assert.match(await undoBar.innerText(), /刪除 2 條線？/);
      assert.equal((await lines(page)).length, 2, '還沒按確定就不刪');
      await undoBar.locator('button', { hasText: '確定' }).click();
      await serverHas(page, 0);
    };
    await clickExtra(page, '.dr-delete-all');
    await undoBar.waitFor({ state: 'visible' });
    await pickTool(page, 'hline');
    assert.equal(await undoBar.isVisible(), true, '選工具不收掉');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => !document.querySelector('.surface-panel[data-key="k1"] .dr-undo')?.checkVisibility());
    assert.equal((await lines(page)).length, 2, '沒按確定、做了別的一步：沒刪，問的那條收掉');
    await page.keyboard.press('Control+y'); // 剛剛 Ctrl＋Z 復原的是「解鎖全部」，重做回來
    await page.waitForFunction(() => window.D.server.lines().every((d) => !d.locked));
    await deleteAll();
    await undoBar.waitFor({ state: 'visible' });
    assert.match(await undoBar.innerText(), /已刪除 2 條/);
    await undoBar.locator('button', { hasText: '復原' }).click();
    await serverHas(page, 2);
    assert.equal(await undoBar.isVisible(), false, '按了復原就收起來');
    // 再刪一次：按工具列不拿走焦點，直接按 Ctrl＋Z 也復原（不先點圖）
    await deleteAll();
    await page.keyboard.press('Control+z');
    await serverHas(page, 2);
    // 按了 Ctrl＋Z（或做了新的一步）：「復原」收掉，不會再復原到更早的一步（第 7 段查核必修 2）
    assert.equal(await undoBar.isVisible(), false, '上一步之後復原條收掉');
    await deleteAll();
    await undoBar.waitFor({ state: 'visible' });
    await pickTool(page, 'hline');
    await page.mouse.click((await at(page, 30, 'close', 0)).x, (await at(page, 30, 'close', 0)).y);
    await serverHas(page, 1);
    assert.equal(await undoBar.isVisible(), false, '畫了新的一條：復原條收掉');
  } finally { await close(); }
});

test('被伺服器拒絕時在 K 線上寫原因；還原圖等除權息清單時游標與提示看得出來要等（backlog 第 4 段兩列）', async () => {
  const { page, close } = await open(ONE({ lineLimit: 1 }));
  try {
    await pickTool(page, 'hline');
    await click(page, await at(page, 30, 'close', 0));
    await serverHas(page, 1);
    await pickTool(page, 'hline');
    await click(page, await at(page, 40, 'close', 0));
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && /上限/.test(r.hint); }, undefined, { timeout: 5_000 });
    assert.equal((await inspect(page)).items.length, 1, '換回伺服器上的樣子');
    const hint = await panel(page).locator('.dr-hint').textContent();
    assert.doesNotMatch(hint ?? '', /9101|SIM/, '提示不寫代號');
  } finally { await close(); }

  const slow = await open(ONE({ actionsDelay: 4000 }));
  try {
    await pickTool(slow.page, 'trend', 'k1', false);
    assert.match((await inspect(slow.page)).hint, /等除權息資料/, '還原圖、清單還沒到：提示要等');
    const p = await at(slow.page, 60, 'high');
    await slow.page.mouse.move(p.x, p.y, { steps: 3 });
    const cursor = await holder(slow.page).evaluate((el) => getComputedStyle(el.querySelector('table td:nth-child(2) canvas:last-of-type') ?? el).cursor);
    assert.equal(cursor, 'wait', '游標是等待');
    await slow.page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && /點一下放下起點/.test(r.hint); }, undefined, { timeout: 8_000 });
  } finally { await slow.close(); }
});

test('粗細與設成預設：新畫的 0.5 點，改 1.5 點、改回整數；設成預設之後新畫的同一種線照它，別種不變；壞掉的預設當沒設', async () => {
  const { page, errors, close } = await open(ONE());
  const style = async (n: number) => (await lines(page))[n]!.style;
  const draw = async (kind: string, i: number, n: number) => {
    await pickTool(page, kind);
    await click(page, await at(page, i, 'high'));
    if (kind !== 'hline') await click(page, await at(page, i + 15, 'high'));
    await serverHas(page, n);
  };
  const stroke = async (w: string) => {
    if (!await panel(page).locator('.dr-pop').count()) await barButton(page, 'line').click();
    await panel(page).locator(`.dr-pop button[aria-label="${w} 點"]`).click();
  };
  try {
    await draw('trend', 60, 1);
    assert.deepEqual(await style(0), { color: 'c1', width: 1, px: 0.5, dash: 'solid' });
    await stroke('1.5');
    await page.waitForFunction(() => { const s = window.D.server.lines()[0]!.style; return s.width === 2 && s.px === 1.5; });
    await barButton(page, 'line').click();
    assert.equal(await panel(page).locator('.dr-pop button[aria-label="1.5 點"]').getAttribute('aria-pressed'), 'true');
    await stroke('3');
    await page.waitForFunction(() => { const s = window.D.server.lines()[0]!.style; return s.width === 3 && !('px' in s); });
    await barButton(page, 'line').click();
    await panel(page).locator('.dr-pop button[data-act="default"]').click();
    assert.match((await inspect(page)).hint, /趨勢線都用這個樣子/);
    await draw('trend', 20, 2);
    assert.deepEqual(await style(1), { color: 'c1', width: 3, dash: 'solid' }, '新畫的趨勢線照預設');
    await draw('ray', 40, 3);
    assert.deepEqual(await style(2), { color: 'c1', width: 1, px: 0.5, dash: 'solid' }, '射線不變');
    await page.evaluate(() => window.D.settings.set('style.ray', { color: '#ff0000', width: 99 }));
    await draw('ray', 80, 4);
    assert.deepEqual(await style(3), { color: 'c1', width: 1, px: 0.5, dash: 'solid' }, '讀不懂的預設當沒設');
    noSecrets(errors);
  } finally { await close(); }
});

test('右側的價格：字用線的顏色、沒有色塊；一條一條或整檔收起，兩張圖一起變、不送伺服器、重新整理還記得', async () => {
  const { page, close } = await open(TWO);
  const prices = async (key = 'k1') => (await inspect(page, key)).priceLabels;
  const token = (name: string) => page.evaluate((n) => getComputedStyle(document.querySelector('.kl-chart')!).getPropertyValue(n).trim(), name);
  try {
    await pickTool(page, 'hline');
    await click(page, await at(page, 60, 'high'));
    await serverHas(page, 1);
    await pickTool(page, 'hline');
    await click(page, await at(page, 80, 'low'));
    await serverHas(page, 2);
    const [first, second] = (await lines(page)).map((d) => d.id);
    const before = await lines(page);
    const all = await prices();
    assert.equal(all.length, 2);
    for (const l of all) assert.deepEqual([l.color, l.background], [await token('--draw-4'), await token('--chart-bg')], '線的顏色、底色和圖一樣');
    // 選取中的（第二條）收起：只剩第一條，另一張圖也是
    await barButton(page, 'price').click();
    await nextFrame(page);
    const left = await prices();
    assert.equal(left.length, 1);
    assert.deepEqual((await prices('k2')).map((l) => l.text), left.map((l) => l.text));
    assert.equal(await barButton(page, 'price').getAttribute('aria-pressed'), 'false');
    assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('istock.drawing.price-off') ?? '')), [second]);
    // 整檔：還有一條開著就全部收起，再按全部顯示
    await clickExtra(page, '.dr-prices');
    await nextFrame(page);
    assert.deepEqual(await prices(), []);
    assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('istock.drawing.price-off') ?? '')).sort(), [first, second].sort());
    await clickExtra(page, '.dr-prices');
    await nextFrame(page);
    assert.equal((await prices()).length, 2);
    assert.equal(await barButton(page, 'price').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await lines(page), before, '線本身沒有改、沒有送伺服器');
    // 這台裝置記得：存的清單在，重新打開就不標；刪掉的線下次改的時候順便不記
    await barButton(page, 'price').click();
    await press(page, 'Delete');
    await serverHas(page, 1);
    await clickExtra(page, '.dr-prices');
    assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('istock.drawing.price-off') ?? '')), [first]);
  } finally { await close(); }
  const id = 'price-off-line-0001';
  const line = { type: 'annotation', v: 0, id, instrument: 'SIM:9101', kind: 'hline', basis: 'raw', points: [{ p: 10400 }], style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 1, updatedAt: 1 } as Drawing;
  const again = await open(ONE({ lines: [line], storage: { 'istock.drawing.price-off': JSON.stringify([id]) } }));
  try {
    await again.page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.items.length === 1; });
    assert.deepEqual((await inspect(again.page)).priceLabels, [], '存過的：一打開就不標');
  } finally { await again.close(); }
});

test('DR-5-4 切深色、淺色、沉穩、標準：線的顏色跟著主題換（主題的 --draw-1～8）', async () => {
  const theme = JSON.parse(readFileSync(new URL('../../../modules/theme-pro/manifest.json', import.meta.url), 'utf8')) as { provides: { themes: { id: string; tokens: Record<string, string> }[] } };
  const { page, close } = await open(ONE());
  try {
    // 畫 1 點粗的：預設的 0.5 點在這個像素比會畫淡一點，中點剛好壓在 K 棒上，混了 K 棒的顏色就分不出是不是主題的顏色
    await page.evaluate(() => window.D.settings.set('style.trend', { color: 'c1', width: 1, dash: 'solid' }));
    await pickTool(page, 'trend');
    const a = await at(page, 60, 'high');
    const b = await at(page, 80, 'high');
    await click(page, a);
    await click(page, b);
    await serverHas(page, 1);
    await press(page, 'Escape');
    const r = await inspect(page);
    const [p0, p1] = r.items[0]!.anchors;
    const mid = [(p0!.x + p1!.x) / 2, (p0!.y + p1!.y) / 2] as const;
    const colors = new Set<string>();
    for (const t of theme.provides.themes) {
      // 主程式套主題的做法：每個樣式變數設在 <html> 上（apps/web/src/theme.ts）
      await page.evaluate((tokens) => { for (const [k, v] of Object.entries(tokens)) document.documentElement.style.setProperty(k, v); }, t.tokens);
      await page.waitForTimeout(50);
      await nextFrame(page);
      const ink = await page.evaluate(([x, y]) => window.D.lineInk('k1', x!, y!), mid);
      assert.ok(ink > 0, `${t.id}：線用主題的第 1 色 ${t.tokens['--draw-1']}`);
      colors.add(t.tokens['--draw-1']!);
    }
    assert.ok(colors.size >= 2, '深色、淺色的第 1 色不一樣（真的換了）');
    // 自己設一個很不一樣的顏色
    await page.evaluate(() => document.documentElement.style.setProperty('--draw-1', '#ff00ff'));
    await nextFrame(page);
    await nextFrame(page);
    assert.ok(await page.evaluate(([x, y]) => window.D.lineInk('k1', x!, y!), mid) > 0, '自訂的顏色馬上換');
  } finally { await close(); }
});

test('獨立查核第 1 輪：打字中點圖的別處照存、Shift 拖量不鎖水平、按小工具列後鍵盤照常、選單在上緣時往下開、隱藏全部時選工具先顯示', async () => {
  const { page, close } = await open(ONE());
  try {
    // 打字中點 K 線那一格的別處：照打的存
    await pickTool(page, 'text');
    await click(page, await at(page, 50, 'high', -30));
    const box = panel(page).locator('.dr-text-edit');
    await box.waitFor();
    await box.fill('點別處存');
    await page.mouse.click((await at(page, 90, 'low', 40)).x, (await at(page, 90, 'low', 40)).y);
    await serverHas(page, 1);
    assert.equal((await lines(page))[0]!.text, '點別處存');
    // 點到圖外面（焦點離開打字框）也照存
    await pickTool(page, 'text');
    await click(page, await at(page, 30, 'high', -30));
    await box.waitFor();
    await box.fill('離開也存');
    await box.evaluate((el) => (el as HTMLElement).blur());
    await serverHas(page, 2);
    await page.mouse.click((await at(page, 90, 'low', 40)).x, (await at(page, 90, 'low', 40)).y);
    await press(page, 'Escape');

    // 量尺工具與 Shift 拖量同樣兩點：漲跌幅一樣、不是 0（Shift 不鎖水平或 45 度）
    const a = await at(page, 40, 'low', 0);
    const b = await at(page, 86, 'high', 0);
    await pickTool(page, 'measure');
    await click(page, a);
    await click(page, b);
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.ruler !== undefined; });
    const tool = (await inspect(page)).ruler!;
    await press(page, 'Escape');
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.ruler === undefined; });
    await page.keyboard.down('Shift');
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.ruler !== undefined; });
    const quick = (await inspect(page)).ruler!;
    assert.notEqual(tool.percent, 0);
    assert.equal(quick.percent, tool.percent, 'Shift 拖量和量尺工具量的一樣');
    assert.equal(quick.bars, tool.bars);
    await press(page, 'Escape');

    // 矩形佔滿整個高度：小工具列貼上緣，顏色選單往下開、點得到；按完不點圖直接 Ctrl＋Z、Delete
    const pane = await page.evaluate(() => window.D.paneBox('k1'));
    await pickTool(page, 'rect');
    await click(page, { x: pane.x + 200, y: pane.y + 3 });
    await click(page, { x: pane.x + 500, y: pane.y + pane.height - 3 });
    await serverHas(page, 3);
    const rectId = (await lines(page))[2]!.id;
    await barButton(page, 'color').click();
    const sw = panel(page).locator('.dr-pop .dr-swatch[aria-label="粉"]');
    const sb = (await sw.boundingBox())!;
    assert.ok(sb.y >= pane.y && sb.y + sb.height <= pane.y + pane.height, `選單在圖面裡：${sb.y}`);
    await sw.click();
    await page.waitForFunction((x) => window.D.server.lines().find((d) => d.id === x)?.style.color === 'c3', rectId);
    await page.keyboard.press('Control+z');
    await page.waitForFunction((x) => window.D.server.lines().find((d) => d.id === x)?.style.color !== 'c3', rectId);
    await page.keyboard.press('Delete');
    await serverHas(page, 2);

    // 隱藏全部時選工具：先把線顯示出來
    await clickExtra(page, '.dr-hide-all');
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.hideAll; });
    await pickTool(page, 'trend');
    assert.equal((await inspect(page)).hideAll, false, '選工具時隱藏全部關掉');
    assert.match((await inspect(page)).hint, /顯示出來/);
    // 先選好工具（連續畫）再隱藏全部、照樣畫：畫好之前先顯示出來
    await clickExtra(page, '.dr-hide-all');
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.hideAll && r.tool === 'trend'; });
    const before = (await lines(page)).length;
    await click(page, await at(page, 60, 'high'));
    await click(page, await at(page, 80, 'high'));
    await serverHas(page, before + 1);
    assert.equal((await inspect(page)).hideAll, false, '畫了一條：隱藏全部關掉');
    // 選著一條時打開隱藏全部：取消選取，Delete 刪不到看不到的線
    assert.ok((await inspect(page)).selected);
    await clickExtra(page, '.dr-hide-all');
    await page.waitForFunction(() => { const r = window.D.layers.k1!.inspect(); return r.loaded && r.hideAll && r.selected === undefined; });
    await page.keyboard.press('Delete');
    await nextFrame(page);
    assert.equal((await lines(page)).length, before + 1, 'Delete 沒刪到');
  } finally { await close(); }
});
