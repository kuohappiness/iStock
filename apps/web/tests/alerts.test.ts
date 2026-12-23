// 裝置上的到價提醒（docs/tasks/first-release-batch1.md 第 4 段 4d）：清單的更新、還沒看過的、指令的回應與逾時；設提醒視窗的文字。
// 畫面的部分在 apps/web/e2e/alerts.e2e.ts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Alert, AlertCommand, AlertEvent, AlertsResponse } from '@istock/sdk';
import { AlertStore, SEEN_STORE } from '../src/data/alerts.ts';
import type { AlertStoreDeps } from '../src/data/alerts.ts';
import { noteText, rejectText } from '@istock/sdk';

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

function setup(response: Partial<AlertsResponse> = {}, deps: Partial<AlertStoreDeps> = {}) {
  const sent: [string, AlertCommand][] = [];
  let reply: AlertsResponse = { tradingDay: '2026-12-01', alerts: [], events: [], snapshotMode: [], ...response };
  let connected = true;
  let fetchHook: (() => void) | undefined;
  const store = new AlertStore({
    ...deps,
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

test('第一批 4d 推來的改動：新增、換掉、刪掉；revision 舊的不蓋掉新的；拿清單的期間收到的推送在回應之後再套一次', async () => {
  memory.clear();
  const s = setup({ alerts: [alert('a', 2), alert('b', 0)] });
  await s.store.load();
  assert.equal(s.store.state(), 'ready');
  s.store.applyChange({ alerts: [alert('a', 1, { value: 1 }), alert('c', 0)], deleted: ['b'] });
  assert.deepEqual(s.store.list().map((a) => [a.id, a.revision]), [['a', 2], ['c', 0]]);
  s.store.applyChange({ alerts: [alert('a', 3, { enabled: false })], deleted: [] });
  assert.equal(s.store.list()[0]!.enabled, false);
  // 拿到一半收到推送（新增 d、刪掉 c、恢復即時）：回應比推送舊，推送在回應之後再套一次，不用重拿
  let fetches = 0;
  s.fetchHook = () => {
    fetches++;
    s.store.applyChange({ alerts: [alert('d', 0)], deleted: ['c'] });
    s.store.applyMode([]);
    s.store.applyEvent(event(9));
  };
  s.reply = { tradingDay: '2026-12-02', alerts: [alert('a', 3), alert('c', 0)], events: [event(8)], snapshotMode: ['SIM:A001'] };
  await s.store.load();
  assert.equal(fetches, 1);
  assert.equal(s.store.tradingDay(), '2026-12-02');
  assert.deepEqual(s.store.list().map((a) => a.id), ['a', 'd']);
  assert.deepEqual([...s.store.snapshotMode()], [], '恢復即時的推送不被舊的回應蓋回「改用快照」');
  assert.deepEqual(s.store.events().map((e) => e.id), [9, 8]);
});

test('第一批 4d 拿清單同時只跑一份：拿的途中又被叫，等這一份回來再拿一次，最後是第二份', async () => {
  memory.clear();
  let fetches = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = new AlertStore({
    fetch: async () => {
      fetches++;
      if (fetches === 1) { await gate; return { tradingDay: '2026-12-01', alerts: [alert('old', 0)], events: [], snapshotMode: [] }; }
      return { tradingDay: '2026-12-01', alerts: [alert('new', 0)], events: [], snapshotMode: [] };
    },
    send: () => true,
  });
  const first = slow.load();
  const second = slow.load();
  assert.equal(slow.state(), 'loading');
  release();
  await Promise.all([first, second]);
  assert.equal(fetches, 2);
  assert.deepEqual(slow.list().map((a) => a.id), ['new']);
});

test('第一批 4d 第一次拿不到清單：state 是 failed；之後才拿到，在這之前推來的觸發還是算沒看過', async () => {
  memory.clear();
  let fail = true;
  const store = new AlertStore({
    fetch: async () => { if (fail) throw new Error('連不上'); return { tradingDay: '2026-12-01', alerts: [], events: [event(5), event(4)], snapshotMode: [] }; },
    send: () => true,
  });
  await assert.rejects(store.load());
  assert.equal(store.state(), 'failed');
  store.applyEvent(event(5));
  fail = false;
  await store.load();
  assert.equal(store.state(), 'ready');
  assert.equal(memory.get(SEEN_STORE), '4', '之前的（4）當成看過，拿到之前推來的（5）不算');
  assert.deepEqual(store.unseen().map((e) => e.id), [5]);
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

test('第一批 4d 沒回應之後再按一次：一模一樣的指令用同一個 op_id 與 alertId 重送（伺服器照第一次的結果回，不會設兩條）；內容改了就是新的', async (t) => {
  memory.clear();
  const s = setup();
  await s.store.load();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const create = { op: 'create', alertId: '', instrument: 'SIM:A001', condition: 'price.gte', value: 5100, daily: false } as const;
  const first = s.store.command(create);
  t.mock.timers.tick(10_000);
  assert.deepEqual(await first, { ok: false, code: 'noReply' });
  // 沒連上的那一次不算數：下一次一模一樣的還是同一個
  s.connected = false;
  assert.deepEqual(await s.store.command(create), { ok: false, code: 'offline' });
  s.connected = true;
  const again = s.store.command(create);
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1]![0], s.sent[0]![0], '同一個 op_id');
  assert.deepEqual(s.sent[1]![1], s.sent[0]![1], '同一個 alertId');
  s.store.applyResult(s.sent[1]![0], { ok: true, notes: [] });
  assert.ok((await again).ok);
  // 成功之後再送一樣的：是新的一次
  void s.store.command(create);
  assert.notEqual(s.sent[2]![0], s.sent[0]![0]);
  // 沒回應之後改了內容：新的 op_id
  const changed = s.store.command({ op: 'delete', alertId: 'x', revision: 0 });
  t.mock.timers.tick(10_000);
  await changed;
  void s.store.command({ op: 'delete', alertId: 'x', revision: 1 });
  assert.notEqual(s.sent.at(-1)![0], s.sent.at(-2)![0]);
});

test('第一批 4d 提示與拒絕原因：每個代碼寫的是它自己的事', () => {
  const notes = { aligned: /升降單位/, unreachable: /漲跌停/, unknownSide: /還沒有價格/, waitingReference: /參考價/, waitingOpen: /第一筆成交/, noPushDevice: /開啟通知/ } as const;
  for (const [note, word] of Object.entries(notes)) assert.match(noteText(note as keyof typeof notes), word, note);
  assert.match(noteText('aligned', '51.00'), /51\.00/);
  const codes: Record<string, RegExp> = {
    offline: /沒有連上/, noReply: /沒有回應.*不會重複/, badValue: /價位不對/, badInstrument: /找不到/, tooManyAlerts: /200 條/,
    tooManyInstruments: /額度/, staleRevision: /另一台裝置/, unknownAlert: /刪掉/, alertExists: /已經設好/, alreadyMet: /已經是這個價位/, whatever: /再試一次/,
  };
  for (const [code, word] of Object.entries(codes)) assert.match(rejectText(code), word, code);
});

test('交易日照市場分：期貨的問資料中心，它的紀錄不改台股的今天；伺服器還跑別的市場時，沒寫商品的也不改', async () => {
  memory.clear();
  const TX = 'TAIFEX:TXFR1';
  let others = true;
  const s = setup({}, { ownDay: (id) => (id === TX ? '2026-12-02' : undefined), othersRun: () => others });
  await s.store.load();
  const missed = (id: number): AlertEvent => { const { alertId: _a, instrument: _i, ...rest } = event(id, { kind: 'noBackfill', tradingDay: '2026-12-02' }); return rest; };
  s.store.applyEvent(event(3, { instrument: TX, tradingDay: '2026-12-02' }));
  s.store.applyEvent(missed(4));
  assert.deepEqual([s.store.tradingDay(), s.store.tradingDay('SIM:A001'), s.store.tradingDay(TX)], ['2026-12-01', '2026-12-01', '2026-12-02']);
  others = false;
  s.store.applyEvent(missed(5));
  assert.equal(s.store.tradingDay(), '2026-12-02', '只跑台股的照舊');
});

test('拿清單的途中換了日：晚回的那一份還是前一天的，不把今天蓋回昨天', async () => {
  memory.clear();
  const s = setup();
  await s.store.load();
  s.fetchHook = () => { s.store.setTradingDay('2026-12-02'); };
  await s.store.load();
  assert.equal(s.store.tradingDay(), '2026-12-02');
});
