// 刪除提醒的 10 秒復原（src/remove.ts；草稿 P10，使用者 2026-12-15）：刪了先藏起來，10 秒內復原就什麼都沒送；
// 時間到、或又刪了一批時才送出刪除，帶當下的 revision。用 node:test 的假計時器，不等真的 10 秒。畫面的部分在 apps/web/e2e/alerts.e2e.ts。
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Alert, PanelContext } from '@istock/sdk';
import { FAIL_NOTICE_MS, failedCount, flushRemovals, hiddenAlert, onRemoveChange, pendingCount, removeAlerts, UNDO_MS, undoRemoval } from '../src/remove.ts';

const alert = (id: string, revision: number): Alert => ({
  id, instrument: 'SIM:A001', condition: 'price.gte', value: 5100, enabled: true, daily: false, side: 'pending', level: 5100, revision, createdAt: 0, updatedAt: 0,
});

function fake(list: Alert[], reply: { ok: true } | { ok: false; code: string } = { ok: true }) {
  const sent: unknown[] = [];
  const alerts = {
    list: () => list,
    command: async (c: unknown) => { sent.push(c); return reply; },
  } as unknown as PanelContext['alerts'];
  return { alerts, sent };
}
const tick = () => new Promise((r) => setImmediate(r));

test('P10 刪了先藏起來、不送；10 秒內復原就回來，什麼都沒送', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { alerts, sent } = fake([alert('a', 3), alert('b', 1)]);
    let changes = 0;
    const off = onRemoveChange(() => { changes++; });
    removeAlerts(alerts, ['a', 'b']);
    assert.equal(hiddenAlert('a'), true);
    assert.equal(hiddenAlert('b'), true);
    assert.equal(pendingCount(), 2);
    mock.timers.tick(UNDO_MS - 1);
    assert.deepEqual(sent, []);
    assert.equal(undoRemoval(), true);
    assert.equal(hiddenAlert('a'), false);
    assert.equal(pendingCount(), 0);
    mock.timers.tick(UNDO_MS);
    await tick();
    assert.deepEqual(sent, [], '復原之後時間到也不送');
    assert.equal(undoRemoval(), false, '沒有等著的就復原不了');
    assert.ok(changes >= 2);
    off();
  } finally { mock.timers.reset(); }
});

test('P10 10 秒到了才送出刪除，帶當下的 revision；回應到之前照樣藏著', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const list = [alert('a', 3)];
    const { alerts, sent } = fake(list);
    removeAlerts(alerts, ['a']);
    list[0] = alert('a', 4);
    assert.equal(UNDO_MS, 10_000);
    mock.timers.tick(UNDO_MS);
    assert.deepEqual(sent, [{ op: 'delete', alertId: 'a', revision: 4 }]);
    assert.equal(hiddenAlert('a'), true, '送出去、回應還沒到');
    await tick();
    assert.equal(hiddenAlert('a'), false);
  } finally { mock.timers.reset(); }
});

test('P10 又刪了一批：上一批馬上送，復原只復原新的這一批；伺服器拒絕的再出現、原因交給 onFail', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { alerts, sent } = fake([alert('a', 1), alert('b', 2)], { ok: false, code: 'conflict' });
    const fails: string[] = [];
    removeAlerts(alerts, ['a'], (c) => fails.push(c));
    removeAlerts(alerts, ['b'], (c) => fails.push(c));
    assert.deepEqual(sent, [{ op: 'delete', alertId: 'a', revision: 1 }]);
    assert.equal(undoRemoval(), true);
    assert.equal(hiddenAlert('b'), false);
    await tick();
    assert.deepEqual(fails, ['conflict']);
    assert.equal(hiddenAlert('a'), false, '拒絕了就再出現');
    flushRemovals();
    assert.equal(sent.length, 1, '沒有等著的就不送');
    mock.timers.tick(FAIL_NOTICE_MS);
  } finally { mock.timers.reset(); }
});

test('P10 沒刪成功的告訴當初刪的那個面板（不是後來又刪的那個）；底部寫幾條沒刪成功，幾秒後清掉', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { alerts } = fake([alert('a', 1), alert('b', 2)], { ok: false, code: 'conflict' });
    const first: string[] = [];
    const second: string[] = [];
    removeAlerts(alerts, ['a'], (c) => first.push(c));
    removeAlerts(alerts, ['b'], (c) => second.push(c));
    await tick();
    assert.deepEqual([first, second], [['conflict'], []]);
    assert.equal(failedCount(), 1);
    mock.timers.tick(FAIL_NOTICE_MS);
    assert.equal(failedCount(), 0);
    undoRemoval();
  } finally { mock.timers.reset(); }
});

test('P10 另一台已經刪掉的（unknownAlert）算刪好了，不報沒刪成功', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { alerts } = fake([alert('a', 1)], { ok: false, code: 'unknownAlert' });
    const fails: string[] = [];
    removeAlerts(alerts, ['a'], (c) => fails.push(c));
    mock.timers.tick(UNDO_MS);
    await tick();
    assert.deepEqual(fails, []);
    assert.equal(failedCount(), 0);
  } finally { mock.timers.reset(); }
});
