// K 線圖的週期（docs/tasks/first-release-batch1.md 第 1 段）：選單、自訂的檢查、快捷鍵、存起來的週期讀回來。預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PINNED, MODES, modeForKey, modeFromKey, modeKey, parseCustomMinutes } from '../src/index.ts';

const keys = (list: readonly { interval: string; adjusted: boolean }[]) => list.map(modeKey);

test('B1-1-1 週期選單：1、2、3、5、10、15、30、60 分，與日、還原日、週、還原週、月、還原月；分 K 沒有還原', () => {
  assert.deepEqual(keys(MODES), ['1m', '2m', '3m', '5m', '10m', '15m', '30m', '60m', '1d', '1d+adj', '1w', '1w+adj', '1mo', '1mo+adj']);
  assert.deepEqual(MODES.map((m) => m.label), ['1分', '2分', '3分', '5分', '10分', '15分', '30分', '60分', '日', '還原日', '週', '還原週', '月', '還原月']);
  // 電腦版第 4 段（DL-4-2）：預設五個
  assert.deepEqual(DEFAULT_PINNED, ['2m', '5m', '1d+adj', '1w+adj', '1mo+adj']);
});

test('B1-1-2 自訂：0、241、2.5、空白、負數都不接受並寫出原因；7、240、1 接受', () => {
  for (const text of ['0', '241', '2.5', '', '  ', '-3', '七', '1e2']) {
    const r = parseCustomMinutes(text);
    assert.equal(r.ok, false, `「${text}」不接受`);
    if (!r.ok) assert.equal(r.reason, '要 1～240 的整數分鐘');
  }
  assert.deepEqual(parseCustomMinutes('7'), { ok: true, minutes: 7 });
  assert.deepEqual(parseCustomMinutes(' 240 '), { ok: true, minutes: 240 });
  assert.deepEqual(parseCustomMinutes('1'), { ok: true, minutes: 1 });
});

test('B1-1-3 快捷鍵：1、2、3、5、0 切分 K；D、W、M 照現在是不是還原；A 在原始與還原之間切；分 K 時 A 沒反應；其他鍵沒反應', () => {
  const day = modeFromKey('1d')!;
  const adjDay = modeFromKey('1d+adj')!;
  const two = modeFromKey('2m')!;
  assert.deepEqual(['1', '2', '3', '5', '0'].map((k) => modeKey(modeForKey(k, day)!)), ['1m', '2m', '3m', '5m', '60m']);
  assert.deepEqual(['d', 'w', 'm', 'D', 'W', 'M'].map((k) => modeKey(modeForKey(k, adjDay)!)), ['1d+adj', '1w+adj', '1mo+adj', '1d+adj', '1w+adj', '1mo+adj']);
  assert.deepEqual(['d', 'w', 'm'].map((k) => modeKey(modeForKey(k, two)!)), ['1d', '1w', '1mo'], '從分 K 切到日週月是原始的');
  assert.equal(modeKey(modeForKey('a', modeFromKey('1w')!)!), '1w+adj');
  assert.equal(modeKey(modeForKey('A', modeFromKey('1mo+adj')!)!), '1mo');
  assert.equal(modeForKey('a', two), undefined);
  for (const k of ['4', '9', 'x', 'Enter', 'ArrowDown', ' ']) assert.equal(modeForKey(k, day), undefined, k);
});

test('存起來的週期讀回來：固定的、自訂的分 K；看不懂的回 undefined', () => {
  assert.equal(modeFromKey('1w+adj')!.label, '還原週');
  assert.deepEqual(modeFromKey('7m'), { interval: '7m', adjusted: false, label: '7分' });
  for (const k of [undefined, '', '7m+adj', '0m', '241m', '5', '1y', '1d+x']) assert.equal(modeFromKey(k), undefined, String(k));
});

test('DL-4-2 第一次打開看還原日：在預設釘選裡，週期列剛好五個', async () => {
  const { DEFAULT_MODE } = await import('../src/index.ts');
  assert.equal(DEFAULT_MODE, '1d+adj');
  assert.ok(DEFAULT_PINNED.includes(DEFAULT_MODE));
});
