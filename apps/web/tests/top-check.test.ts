// 關於頁的「頂端檢查」（iPhone 頂端模糊那一串，2026-12-09）：從量到的數字判斷是哪一種情況，給使用者一句看得懂的話。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topVerdict } from '../src/top-check.ts';

const strip = { strip: true, label: '.top-edge', position: 'fixed', color: 'rgb(11, 11, 11)' };

test('不是從主畫面打開：不下判斷', () => {
  assert.equal(topVerdict({ standalone: false, insetTop: 0, hit: strip }).kind, 'browser');
});

test('主畫面 App、內容延伸到狀態列底下（iPhone 直放 62、iPad 24）：主畫面圖示記著舊的狀態列設定，要重新加入主畫面', () => {
  for (const insetTop of [62, 24]) {
    const v = topVerdict({ standalone: true, insetTop, hit: strip });
    assert.equal(v.kind, 'under-status-bar');
    assert.match(v.text, /重新加入主畫面/);
  }
});

test('主畫面 App、內容從狀態列下面開始、頂端點到窄條：設定都符合', () => {
  assert.equal(topVerdict({ standalone: true, insetTop: 0, hit: strip }).kind, 'rule-met');
});

test('主畫面 App、內容從狀態列下面開始、頂端點到的不是窄條：寫出點到什麼', () => {
  const v = topVerdict({ standalone: true, insetTop: 0, hit: { strip: false, label: 'div.update-banner', position: 'fixed', color: 'rgb(11, 11, 11)' } });
  assert.equal(v.kind, 'not-strip');
  assert.match(v.text, /div\.update-banner/);
  assert.equal(topVerdict({ standalone: true, insetTop: 0, hit: null }).kind, 'not-strip');
});
