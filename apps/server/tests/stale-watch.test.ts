// 行情停了卻沒斷線的判定（src/core/stale.ts，docs/tasks/stale-feed.md 3.2、3.3）：假的查詢、手動的系統時鐘，驗時間表與每一種結果。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStaleWatch } from '../src/core/stale.ts';
import type { ProbeResult, StaleEvidence } from '../src/core/stale.ts';

const S = 1_000_000;

function setup(options: { watching?: () => boolean; onStale?: (watch: ReturnType<typeof createStaleWatch>) => void } = {}) {
  let now = 0;
  const probes: number[] = [];
  let answer: (ids: readonly string[]) => ProbeResult = () => ({ ok: true, volumes: new Map([['SIM:A', 100]]) });
  const stale: { evidence: StaleEvidence; attempt: number; at: number }[] = [];
  const watch = createStaleWatch({
    systemNow: () => now,
    watching: options.watching ?? (() => true),
    instruments: () => ['SIM:A', 'SIM:B'],
    probe: async (ids) => { probes.push(now); return answer(ids); },
    onStale: (evidence, attempt) => { stale.push({ evidence, attempt, at: now }); options.onStale?.(watch); },
  });
  /** 一秒一秒走到 to（秒），每一步 tick 一次並讓查詢回來。 */
  const run = async (to: number) => {
    while (now < to * S) {
      now += S;
      watch.tick();
      await new Promise((r) => setImmediate(r));
    }
  };
  return {
    watch, probes, stale, run,
    set answer(fn: (ids: readonly string[]) => ProbeResult) { answer = fn; },
    data: () => watch.data(now),
    seconds: () => probes.map((p) => p / S),
  };
}

const volumes = (a: number) => ({ ok: true as const, volumes: new Map([['SIM:A', a], ['SIM:B', 5]]) });

test('沒事：60 秒沉默查第一次，之後 30、60、120、240、300、300 秒', async () => {
  const s = setup();
  await s.run(1200);
  assert.deepEqual(s.seconds(), [61, 91, 151, 271, 511, 811, 1111]);
  assert.deepEqual(s.stale, []);
});

test('收到資料：從頭算 60 秒沉默', async () => {
  const s = setup();
  await s.run(95);
  assert.deepEqual(s.seconds(), [61, 91]);
  s.data();
  await s.run(200);
  assert.deepEqual(s.seconds(), [61, 91, 155, 185]);
});

test('兩次之間成交量變大：等 3 秒寬限，還是沒資料 → missed；基準丟掉、重新取一份再比，每次 attempt 加一、間隔加倍', async () => {
  const s = setup();
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(100);
  assert.deepEqual(s.stale, [{ evidence: 'missed', attempt: 1, at: 94 * S }]);
  assert.equal(s.watch.stale, true);
  await s.run(200);
  // 判定（94）之後 30 秒重新取基準（124），再隔 60 秒比（184）、寬限後判定第 2 次（187）。
  assert.deepEqual(s.stale.map((x) => [x.attempt, x.at / S]), [[1, 94], [2, 187]]);
  assert.deepEqual(s.seconds(), [61, 91, 124, 184]);
  // 收到資料：恢復，次數歸零。
  assert.equal(s.data(), true);
  assert.equal(s.watch.stale, false);
  assert.equal(s.watch.attempt, 0);
});

test('寬限裡收到資料：不判定', async () => {
  const s = setup();
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(92);
  s.data();
  await s.run(100);
  assert.deepEqual(s.stale, []);
});

test('查詢還沒回來時收到資料：那一次的結果不用', async () => {
  let now = 0;
  const pending: (() => void)[] = [];
  let calls = 0;
  const watch = createStaleWatch({
    systemNow: () => now, watching: () => true, instruments: () => ['SIM:A'],
    probe: () => new Promise((resolve) => { const v = ++calls * 10; pending.push(() => resolve({ ok: true, volumes: new Map([['SIM:A', v]]) })); }),
    onStale: () => assert.fail('不該判定'),
  });
  const step = async (to: number) => { while (now < to * S) { now += S; watch.tick(); await new Promise((r) => setImmediate(r)); } };
  await step(61);
  pending.shift()?.();
  await step(91);
  assert.equal(calls, 2, '第二次查詢送出了');
  // 第二次（成交量變大了）回來之前收到資料：結果不用，也不判定。
  watch.data(now);
  pending.shift()?.();
  await step(100);
  assert.equal(watch.stale, false);
  assert.equal(calls, 2, '從頭算 60 秒沉默，還沒到');
});

test('判定停了之後兩次的成交量一樣（本來就安靜）：維持判定、不再加重，間隔拉長；真的收到資料才結束', async () => {
  const s = setup();
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(95);
  assert.equal(s.watch.stale, true);
  s.answer = () => volumes(v);
  await s.run(600);
  assert.equal(s.watch.stale, true, '安靜不當成恢復（串流可能還是死的）');
  assert.equal(s.stale.length, 1, '不再加重');
  assert.deepEqual(s.seconds(), [61, 91, 124, 184, 304, 544]);
  assert.equal(s.data(), true);
  assert.equal(s.watch.stale, false);
  assert.equal(s.watch.attempt, 0);
});

test('沒有一檔兩次都有回（空的快照、換了一批）：沒有證據，用這一份當基準再看', async () => {
  const s = setup();
  let call = 0;
  s.answer = () => {
    call++;
    if (call === 2) return { ok: true, volumes: new Map() };
    if (call === 3) return { ok: true, volumes: new Map([['SIM:C', 500]]) };
    return { ok: true, volumes: new Map([['SIM:A', 100 + call], ['SIM:C', 400 + call]]) };
  };
  await s.run(300);
  // 61 第一份基準；91 空的（沒得比，換成基準，間隔拉長到 60）；151 只有 C（和空的沒得比，換成基準，間隔 120）；
  // 271 C 是 404、不比 500 大：安靜，間隔 240。沒得比的時候也拉長，休市日的快照不會讓它一直每 30 秒查。
  assert.deepEqual(s.stale, []);
  assert.deepEqual(s.seconds().slice(0, 4), [61, 91, 151, 271]);
});

test('判定的當下核心改來源狀態引起的 rebase 不算：排好的下一次照舊', async () => {
  const s = setup({ onStale: (watch) => watch.rebase() });
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(200);
  assert.deepEqual(s.stale.map((x) => [x.attempt, x.at / S]), [[1, 94], [2, 187]]);
  assert.deepEqual(s.seconds(), [61, 91, 124, 184]);

  const u = setup({ onStale: (watch) => watch.rebase() });
  u.answer = () => ({ ok: false, unreachable: true });
  await u.run(200);
  assert.deepEqual(u.stale.map((x) => [x.evidence, x.at / S]), [['unreachable', 91]]);
  assert.deepEqual(u.seconds().slice(0, 3), [61, 91, 121], '查不到的次數與時間表沒被清掉');
});

test('查不到判定之後：判定前的基準丟掉，重新取一份再比', async () => {
  const s = setup();
  let call = 0;
  s.answer = () => (++call === 2 || call === 3 ? { ok: false, unreachable: true } : volumes(100 * call));
  await s.run(200);
  // 61 基準、91 與 121 查不到（判定）、151 重新取基準（不和 61 比）、181 變大 → 184 判定第 2 次。
  assert.deepEqual(s.stale.map((x) => [x.evidence, x.attempt, x.at / S]), [['unreachable', 1, 121], ['missed', 2, 184]]);
});

test('forget 拿到空的：當成沒有基準，間隔不拉長', async () => {
  const s = setup();
  s.answer = () => ({ ok: true, volumes: new Map([['SIM:A', 100]]) });
  await s.run(70);
  s.watch.forget('SIM:A');
  await s.run(130);
  assert.deepEqual(s.seconds(), [61, 91, 121]);
});

test('forget（新訂到一檔）：只把那一檔從基準拿掉，其他照比', async () => {
  const s = setup();
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(80);
  s.watch.forget('SIM:A');
  await s.run(100);
  // 61 的基準只剩 B（5 → 5，沒變大）：91 安靜，不判定；A 從 91 那份起照比。
  assert.equal(s.stale.length, 0);
  assert.deepEqual(s.seconds(), [61, 91]);
  await s.run(160);
  assert.deepEqual(s.stale.map((x) => [x.evidence, x.at / S]), [['missed', 154]]);
  s.watch.forget('SIM:Z');
});

test('rebase（睡著、來源狀態變了）：基準作廢，判定與次數留著', async () => {
  const s = setup();
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(80);
  s.watch.rebase();
  await s.run(100);
  assert.deepEqual(s.stale, [], '61 的基準作廢，81 重新取');
  assert.deepEqual(s.seconds(), [61, 81]);
  await s.run(120);
  assert.equal(s.stale.length, 1);
  s.watch.rebase();
  assert.equal(s.watch.stale, true);
  assert.equal(s.watch.attempt, 1);
});

test('查不到連續 2 次 → unreachable；之後再查不到不再叫；被擋下（不是查不到）不算、間隔拉到 300 秒', async () => {
  const s = setup();
  s.answer = () => ({ ok: false, unreachable: true });
  await s.run(200);
  assert.deepEqual(s.stale.map((x) => [x.evidence, x.attempt, x.at / S]), [['unreachable', 1, 91]]);
  assert.equal(s.watch.stale, true);

  const b = setup();
  b.answer = () => ({ ok: false, unreachable: false });
  await b.run(700);
  assert.deepEqual(b.seconds(), [61, 361, 661]);
  assert.deepEqual(b.stale, []);
});

test('不看的時候（收盤前試撮、沒有訂到成交）：不查；再開始看時沉默從那時算', async () => {
  let on = false;
  const s = setup({ watching: () => on });
  await s.run(300);
  assert.deepEqual(s.probes, []);
  on = true;
  await s.run(400);
  assert.deepEqual(s.seconds(), [361, 391]);
});

test('還沒判定時停看一陣子：再開始看時間隔從 30 秒重來', async () => {
  let on = true;
  const s = setup({ watching: () => on });
  await s.run(300);
  assert.deepEqual(s.seconds(), [61, 91, 151, 271]);
  on = false;
  await s.run(400);
  on = true;
  await s.run(500);
  assert.deepEqual(s.seconds().slice(4), [461, 491], '沉默 60 秒查基準、30 秒後比（不是 240）');
});

test('reset（換日、收盤後放掉）：清掉判定與次數', async () => {
  const s = setup();
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(95);
  assert.equal(s.watch.reset(), true);
  assert.equal(s.watch.stale, false);
  assert.equal(s.watch.attempt, 0);
  assert.equal(s.watch.reset(), false);
});
