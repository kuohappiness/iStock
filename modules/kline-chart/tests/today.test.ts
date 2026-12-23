// 今天那一塊的純計算（docs/tasks/desktop-layout.md 第 6 段）：預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dockWidth, includeRange, minuteScale, PAD, sharedWidth } from '../src/today.ts';

test('多寬：約 K 線面板的 1/4，最窄 240、最寬 420；K 線面板很窄時最多 45%', () => {
  assert.equal(dockWidth(1280), 333);
  assert.equal(dockWidth(700), 240);
  assert.equal(dockWidth(2200), 420);
  assert.equal(dockWidth(400), 180);
  assert.equal(dockWidth(0), 0);
});

test('手動調的寬度：照比例；那一塊至少 160、K 線（含價格軸）至少留 260；面板窄時最寬到自動算的 45%，從自動開始拖不會先縮窄', () => {
  assert.equal(sharedWidth(1000, 0.5), 500);
  assert.equal(sharedWidth(1400, 0.5), 700);
  assert.equal(sharedWidth(1000, 0.01), 160);
  assert.equal(sharedWidth(1000, 0.99), 740);
  assert.equal(sharedWidth(500, 0.9), 240);
  assert.equal(sharedWidth(450, 0.9), 203);
  assert.equal(sharedWidth(400, 0.9), 180);
  assert.equal(sharedWidth(300, 0.1), 135);
  for (let w = 200; w <= 2400; w++) assert.equal(sharedWidth(w, dockWidth(w) / w), dockWidth(w), `面板寬 ${w}`);
});

test('分鐘 → 橫座標：開盤、收盤兩端各留 10；超出盤中的算在兩端；minuteAt 反過來', () => {
  const s = minuteScale(290, 270);
  assert.equal(PAD, 10);
  assert.equal(s.xOf(0), 10);
  assert.equal(s.xOf(270), 280);
  assert.equal(s.xOf(90), 100);
  assert.equal(s.xOf(-5), 10);
  assert.equal(s.xOf(300), 280);
  assert.equal(s.minuteAt(100), 90);
  assert.equal(s.minuteAt(0), 0);
  assert.equal(s.minuteAt(500), 270);
});

test('價格範圍併進今天的高低：放得下的不變、放不下的往外撐；上下留的空照原本的；沒有要併的原樣', () => {
  const base = { priceRange: { minValue: 100, maxValue: 120 }, margins: { above: 3, below: 4 } };
  assert.equal(includeRange(base, undefined), base);
  assert.deepEqual(includeRange(base, { high: 118, low: 105 }), base);
  assert.deepEqual(includeRange(base, { high: 130, low: 95 }), { priceRange: { minValue: 95, maxValue: 130 }, margins: { above: 3, below: 4 } });
  assert.deepEqual(includeRange(null, { high: 130, low: 95 }), { priceRange: { minValue: 95, maxValue: 130 } });
  assert.equal(includeRange(null, undefined), null);
});
