// 每張 K 線圖共用的（畫線第 4 段，modules/drawing/src/core/shared.ts）：每檔 100 步的上一步、剪貼簿是複製的、拖到一半的線只通知同一檔。代號是虛構的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Drawing } from '@istock/sdk';
import { clipboardDrawing, copyDrawing, draftOf, HISTORY_LIMIT, historySize, onDraft, pushStep, resetShared, setDraft, takeRedo, takeUndo } from '../src/core/shared.ts';

const line = (id: string, instrument = 'SIM:9101'): Drawing => ({
  type: 'annotation', v: 0, id, instrument, kind: 'hline', basis: 'raw', points: [{ p: 10000 }],
  style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 1, updatedAt: 1,
} as Drawing);

test('每檔最多記 100 步：第 101 步把最早的擠掉；做新的一步清掉下一步；各檔分開', () => {
  resetShared();
  assert.equal(HISTORY_LIMIT, 100);
  for (let i = 0; i < 101; i++) pushStep('SIM:9101', { changes: [{ id: `l${i}`, before: undefined, after: line(`l${i}`) }] });
  pushStep('SIM:9102', { changes: [{ id: 'other', before: undefined, after: line('other', 'SIM:9102') }] });
  assert.deepEqual(historySize('SIM:9101'), { undo: 100, redo: 0 });
  let last;
  for (let i = 0; i < 100; i++) last = takeUndo('SIM:9101');
  assert.equal(last!.changes[0]!.id, 'l1', '最早的 l0 被擠掉了');
  assert.equal(takeUndo('SIM:9101'), undefined);
  assert.deepEqual(historySize('SIM:9102'), { undo: 1, redo: 0 }, '別檔的不受影響');
  assert.equal(takeRedo('SIM:9101')!.changes[0]!.id, 'l1');
  pushStep('SIM:9101', { changes: [{ id: 'new', before: undefined, after: line('new') }] });
  assert.equal(takeRedo('SIM:9101'), undefined, '新的一步清掉下一步');
  pushStep('SIM:9101', { changes: [] });
  assert.deepEqual(historySize('SIM:9101'), { undo: 2, redo: 0 }, '沒有變動的一步不記');
});

test('剪貼簿存的是複本：之後改原本那一條、改貼出來的，剪貼簿不變', () => {
  resetShared();
  const d = line('copy-01');
  copyDrawing(d);
  (d.points[0] as { p: number }).p = 1;
  const a = clipboardDrawing()!;
  (a.points[0] as { p: number }).p = 2;
  assert.equal(clipboardDrawing()!.points[0]!.p, 10000);
});

test('拖到一半的線：只通知看同一檔的圖；拿掉之後沒有', () => {
  resetShared();
  const heard: string[] = [];
  const off1 = onDraft('SIM:9101', (id) => heard.push(`a:${id}`));
  const off2 = onDraft('SIM:9102', (id) => heard.push(`b:${id}`));
  setDraft('SIM:9101', 'x', line('x'));
  assert.ok(draftOf('x'));
  setDraft('SIM:9101', 'x', undefined);
  assert.equal(draftOf('x'), undefined);
  off1();
  setDraft('SIM:9101', 'y', line('y'));
  off2();
  assert.deepEqual(heard, ['a:x', 'a:x']);
});
