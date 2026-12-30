// 小元件（自選股第 3 段，docs/tasks/watchlist-editing.md 3.1）：☆ 是自選股模組交出來的，報價面板（手機個股頁的標題列也是它）
// 與手機版面只留位置、不認得自選股的規則（WL-3-3）。說明書裡交給「個股的標題列」的小元件只有自選股的 ☆。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const repo = new URL('../../../', import.meta.url);
/** 拿掉註解（註解裡可以寫「自選股的 ☆」），只看程式。 */
const code = (text: string) => text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
const read = (dir: string) => readdirSync(new URL(dir, repo)).filter((f) => f.endsWith('.ts')).map((f) => code(readFileSync(new URL(`${dir}${f}`, repo), 'utf8'))).join('\n');

test('WL-3-3 報價面板與手機版面的程式裡沒有自選股的規則：只叫 SDK 留位置給小元件', () => {
  const quote = read('modules/quote/src/');
  assert.match(quote, /context\.widgets\('instrumentActions', /);
  assert.doesNotMatch(quote, /watchlist|☆|\bstar\b/i);
  // 手機版面放的是報價面板，☆ 不是它放的；它也碰不到自選股的資料（只叫自選股面板的 command）。
  // 這是看原始碼的守門（擋住常見的寫法），不是證明：要繞過去寫還是寫得出來（獨立查核第 1 輪 P2）。
  const phone = code(readFileSync(new URL('apps/web/src/layout/phone.ts', repo), 'utf8'));
  assert.doesNotMatch(phone, /☆|\bstar\b|center\.watchlist|WatchlistAccess|\bwatchlist\.(?!command\()\w+/i);
  assert.doesNotMatch(phone, /\bcenter\b/, '手機版面不直接拿資料中心（交給面板的是 deps）');
});

test('說明書：自選股模組把備註開關與 ☆ 交給個股的標題列、備註交給標題下面（第 4 段；開關是手機草稿 P09），載入時機都寫了', () => {
  const manifest = JSON.parse(readFileSync(new URL('modules/watchlist/manifest.json', repo), 'utf8'));
  assert.deepEqual(manifest.provides.widgets, [
    { id: 'note-toggle', title: '備註開關', slot: 'instrumentNoteAction' },
    { id: 'star', title: '加入自選股', slot: 'instrumentActions' },
    { id: 'note', title: '備註', slot: 'instrumentNote' },
  ]);
  assert.ok(manifest.activation.includes('widget:note-toggle'));
  assert.ok(manifest.activation.includes('widget:star'));
  assert.ok(manifest.activation.includes('widget:note'));
});

test('個股頁留一塊位置寫這一檔持有多少（帳務第 3 段）：手機是報價面板、電腦是 K 線的標題列，都不認得庫存', () => {
  for (const dir of ['modules/quote/src/', 'modules/kline-chart/src/']) {
    const panel = read(dir);
    assert.match(panel, /context\.widgets\('instrumentHolding', /, dir);
    assert.doesNotMatch(panel, /context\.account|HoldingRow|AccountView|holdingValue|庫存/, dir);
  }
});

test('報價面板在標題下面留一整行給小元件（自選股第 4 段的備註），一樣不認得自選股的規則', () => {
  const quote = read('modules/quote/src/');
  assert.match(quote, /context\.widgets\('instrumentNote', /);
  assert.doesNotMatch(quote, /access\.note|setNote|\.wl-note/);
});
