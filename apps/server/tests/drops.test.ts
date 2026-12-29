// 看盤那支斷過幾次線（src/sources/drops.ts）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countDrops } from '../src/sources/drops.ts';

const next = () => new Promise((r) => setImmediate(r));

test('斷線一次算一次：還沒連上過的不算，一直說沒連著的不重複算，馬上又說連著的（補缺口）不算', async () => {
  const drops = countDrops();
  drops.seen(false);
  await next();
  assert.equal(drops.count, 0);
  drops.seen(true);
  drops.seen(false);
  drops.seen(true);
  await next();
  assert.equal(drops.count, 0);
  drops.seen(false);
  drops.seen(false);
  await next();
  drops.seen(false);
  await next();
  assert.equal(drops.count, 1);
  drops.seen(true);
  drops.seen(false);
  await next();
  assert.equal(drops.count, 2);
});
