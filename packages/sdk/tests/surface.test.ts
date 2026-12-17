// 圖面的小工具（畫線第 3 段，src/surface.ts）：銳利的線放在哪裡、線寬換成實際的點（設計 5.3）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bitmapWidth, crispLine } from '../src/surface.ts';

test('crispLine：奇數寬的線中心在點的中央、偶數寬在點的邊上，取整和圖表畫 K 棒一樣（四捨五入那一點）', () => {
  assert.equal(crispLine(10, 1), 10.5);
  assert.equal(crispLine(10, 1.5), 15.5);
  assert.equal(crispLine(10.4, 1.5), 16.5); // 15.6 四捨五入是第 16 點，K 棒的影線畫在那一點
  assert.equal(crispLine(10.2, 1.5), 15.5); // 15.3 是第 15 點
  assert.equal(crispLine(10, 2, 2), 20);
  assert.equal(crispLine(10.4, 1.5, 2), 16);
  assert.equal(crispLine(10, 1.5, 3), 15.5);
  // 寬度會先取整數、至少 1
  assert.equal(crispLine(10, 1, 0.2), 10.5);
  // 蓋滿整數個點：中心 ± 寬 / 2 都是整數
  for (const media of [0, 3.3, 7.77, 120.5]) {
    for (const ratio of [1, 1.25, 1.5, 2, 3]) {
      for (const w of [1, 2, 3]) {
        const c = crispLine(media, ratio, w);
        assert.ok(Number.isInteger(c - w / 2) && Number.isInteger(c + w / 2), `${media} ${ratio} ${w}`);
        // 和圖表一樣的那一點：奇數寬蓋住 Math.round(media × ratio) 那一點的正中，偶數寬從那一點的左邊分兩邊
        assert.equal(w % 2 ? c - 0.5 : c, Math.round(media * ratio), `${media} ${ratio} ${w}`);
      }
    }
  }
});

test('bitmapWidth：1 像素的線在 100%、150% 是 1 點，200% 是 2 點；至少 1 點', () => {
  assert.equal(bitmapWidth(1, 1), 1);
  assert.equal(bitmapWidth(1, 1.5), 1);
  assert.equal(bitmapWidth(1, 2), 2);
  assert.equal(bitmapWidth(2, 1.5), 3);
  assert.equal(bitmapWidth(0.3, 1), 1);
});
