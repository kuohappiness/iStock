// 裝置上的到價提醒（docs/tasks/first-release-batch1.md 第 4 段 4d）：清單的更新、還沒看過的、指令的回應與逾時；設提醒視窗的文字。
// 畫面的部分在 apps/web/e2e/alerts.e2e.ts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Alert, AlertCommand, AlertEvent, AlertsResponse } from '@istock/sdk';
import { AlertStore, SEEN_STORE } from '../src/data/alerts.ts';
import { noteText, rejectText } from '../src/alert-text.ts';

const memory = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => { memory.set(k, v); },
  removeItem: (k: string) => { memory.delete(k); },
};

const alert = (id: string, revision: number, extra: Partial<Alert> = {}): Alert => ({
  id, instrument: 'SIM:A001', condition: 'price.gte', value: 5000, enabled: true, daily: false, side: 'pending', revision, createdAt: 0, updatedAt: 0, ...extra,
});
const event = (id: number, extra: Partial<AlertEvent> = {}): AlertEvent => ({
  id, alertId: 'a', instrument: 'SIM:A001', tradingDay: '2026-12-01', kind: 'trigger', recvTs: 0, late: 'no', via: 'trade', push: 'pending', createdAt: 0, ...extra,
});

function setup(response: Partial<AlertsResponse> = {}) {
  const sent: [string, AlertCommand][] = [];
  let reply: AlertsResponse = { tradingDay: '2026-12-01', alerts: [], events: [], snapshotMode: [], ...response };
  let connected = true;
  let fetchHook: (() => void) | undefined;
  const store = new AlertStore({
    fetch: async () => { const r = reply; fetchHook?.(); return r; },
    send: (opId, command) => { if (!connected) return false; sent.push([opId, command]); return true; },
  });
  let changes = 0;
  store.onChange(() => { changes++; });
  return {
    store, sent,
    set reply(r: AlertsResponse) { reply = r; },
    set connected(v: boolean) { connected = v; },
    set fetchHook(fn: (() => void) | undefined) { fetchHook = fn; },
    changes: () => changes,
  };
}

test('第一批 4d 剛配對的裝置：第一次拿到清單時之前的紀錄當成看過了；之後推來的才算沒看過，看過就清掉', async () => {
  memory.clear();
  const s = setup({ events: [event(3), event(2)] });
  await s.store.load();
  assert.equal(memory.get(SEEN_STORE), '3');
  assert.deepEqual(s.store.unseen(), []);
  s.store.applyEvent(event(4));
  assert.deepEqual(s.store.unseen().map((e) => e.id), [4]);
  // 推播的狀態變了，同一筆再推一次：換掉、不重複
  s.store.applyEvent(event(4, { push: 'sent' }));
  assert.deepEqual(s.store.events().map((e) => [e.id, e.push]), [[4, 'sent'], [3, 'pending'], [2, 'pending']]);
  s.store.markSeen();
  assert.deepEqual(s.store.unseen(), []);
  // 已經有記錄的裝置：重拿清單不會把沒看過的當成看過
  memory.set(SEEN_STORE, '2');
  const again = setup({ events: [event(3), event(2)] });
  await again.store.load();
  assert.deepEqual(again.store.unseen().map((e) => e.id), [3]);
});

test('第一批 4d 推來的改動：新增、換掉、刪掉；revision 舊的不蓋掉新的；拿清單的期間有推送就再拿一次', async () => {
  memory.clear();
  const s = setup({ alerts: [alert('a', 2), alert('b', 0)] });
  await s.store.load();
  s.store.applyChange({ alerts: [alert('a', 1, { value: 1 }), alert('c', 0)], deleted: ['b'] });
  assert.deepEqual(s.store.list().map((a) => [a.id, a.revision]), [['a', 2], ['c', 0]]);
  s.store.applyChange({ alerts: [alert('a', 3, { enabled: false })], deleted: [] });
  assert.equal(s.store.list()[0]!.enabled, false);
  // 拿到一半收到推送：這一份可能比推來的舊，丟掉再拿
  let fetches = 0;
  s.fetchHook = () => { if (++fetches === 1) s.store.applyChange({ alerts: [alert('d', 0)], deleted: [] }); };
  s.reply = { tradingDay: '2026-12-02', alerts: [alert('d', 0)], events: [], snapshotMode: ['SIM:A001'] };
  await s.store.load();
  assert.equal(fetches, 2);
  assert.equal(s.store.tradingDay(), '2026-12-02');
  assert.deepEqual([...s.store.snapshotMode()], ['SIM:A001']);
});

test('第一批 4d 指令：帶 op_id 送出，照 op_id 收結果；create 沒給 id 時補上；沒連上回 offline；10 秒沒回是 noReply', async (t) => {
  memory.clear();
  const s = setup();
  await s.store.load();
  const done = s.store.command({ op: 'create', alertId: '', instrument: 'SIM:A001', condition: 'price.gte', value: 5100, daily: false });
  const [opId, command] = s.sent[0]!;
  assert.ok(command.op === 'create' && command.alertId.length > 0);
  s.store.applyResult('other', { ok: true, notes: [] });
  s.store.applyResult(opId, { ok: true, alert: alert(command.op === 'create' ? command.alertId : '', 0), notes: ['aligned'] });
  const r = await done;
  assert.ok(r.ok && r.notes[0] === 'aligned');
  assert.equal(s.store.list().length, 1, '成功的先放進清單');
  s.connected = false;
  assert.deepEqual(await s.store.command({ op: 'delete', alertId: 'x', revision: 0 }), { ok: false, code: 'offline' });
  s.connected = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = s.store.command({ op: 'delete', alertId: 'x', revision: 0 });
  t.mock.timers.tick(10_000);
  assert.deepEqual(await late, { ok: false, code: 'noReply' });
});

test('第一批 4d 設提醒視窗的提示與拒絕原因都寫成給人看的話', () => {
  for (const note of ['aligned', 'unreachable', 'unknownSide', 'waitingReference', 'noPushDevice'] as const) assert.ok(noteText(note).length > 5, note);
  assert.match(noteText('aligned', '51.00'), /51\.00/);
  for (const code of ['offline', 'noReply', 'badValue', 'badInstrument', 'tooManyAlerts', 'tooManyInstruments', 'staleRevision', 'unknownAlert', 'whatever']) {
    assert.ok(rejectText(code).length > 5, code);
  }
});
