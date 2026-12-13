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
  // 手機版面放的是報價面板，☆ 不是它放的
  const phone = code(readFileSync(new URL('apps/web/src/layout/phone.ts', repo), 'utf8'));
  assert.doesNotMatch(phone, /☆|\bstar\b|watchlist\.(add|remove|groups)/i);
});

test('說明書：自選股模組把 ☆ 交給個股的標題列，載入時機寫了 widget:star', () => {
  const manifest = JSON.parse(readFileSync(new URL('modules/watchlist/manifest.json', repo), 'utf8'));
  assert.deepEqual(manifest.provides.widgets, [{ id: 'star', title: '加入自選股', slot: 'instrumentActions' }]);
  assert.ok(manifest.activation.includes('widget:star'));
});
