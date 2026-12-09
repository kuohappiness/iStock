// 關於頁的「頂端檢查」（iPhone 頂端模糊那一串，2026-12-09）：從量到的數字判斷是哪一種情況，給使用者一句看得懂的話。
// 數字用 iPhone 17 Pro 直放：螢幕 874 高、狀態列 62（https://github.com/rexdotsh/ios-pwa-top-blur 量到的）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topVerdict, type TopFacts } from '../src/top-check.ts';

const strip = { strip: true, label: 'div.top-edge', position: 'fixed', color: 'rgb(11, 11, 11)' };
// 不延伸：網頁 812 高、安全區域 0
const below: TopFacts = { standalone: true, insetTop: 0, innerHeight: 812, screenHeight: 874, portrait: true, statusBarStyle: 'default', hit: strip };

test('不是從主畫面打開：不下判斷', () => {
  assert.equal(topVerdict({ ...below, standalone: false }).kind, 'browser');
});

test('主畫面 App、內容延伸到狀態列底下（iPhone 直放 62、iPad 24）：要重新加入主畫面', () => {
  for (const insetTop of [62, 24]) {
    const v = topVerdict({ ...below, insetTop, innerHeight: 874 });
    assert.equal(v.kind, 'under-status-bar');
    assert.match(v.text, /重新加入主畫面/);
  }
  // 安全區域量不到、但直放時網頁和螢幕一樣高：也是延伸
  assert.equal(topVerdict({ ...below, innerHeight: 874 }).kind, 'under-status-bar');
  // iPad 橫放延伸時安全區域 24：照樣判得出來
  assert.equal(topVerdict({ ...below, portrait: false, insetTop: 24, innerHeight: 1024, screenHeight: 1366 }).kind, 'under-status-bar');
});

test('iPhone 橫放（狀態列藏起來，延伸不延伸都是 0）：不下判斷，請直放再看', () => {
  assert.equal(topVerdict({ ...below, portrait: false, innerHeight: 402, screenHeight: 874 }).kind, 'landscape');
});

test('主畫面 App、內容從狀態列下面開始、頂端點到窄條：擺法符合', () => {
  assert.equal(topVerdict(below).kind, 'rule-met');
});

test('主畫面 App、內容從狀態列下面開始、頂端點到的不是窄條：寫出點到什麼', () => {
  const v = topVerdict({ ...below, hit: { strip: false, label: 'div.update-banner', position: 'fixed', color: 'rgb(11, 11, 11)' } });
  assert.equal(v.kind, 'not-strip');
  assert.match(v.text, /div\.update-banner/);
  assert.equal(topVerdict({ ...below, hit: null }).kind, 'not-strip');
});
