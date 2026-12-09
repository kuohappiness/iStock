// 行情停了卻沒斷線的判定（src/core/stale.ts，docs/tasks/stale-feed.md 3.2、3.3）：假的查詢、手動的系統時鐘，驗時間表與每一種結果。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStaleWatch } from '../src/core/stale.ts';
import type { ProbeResult, StaleEvidence } from '../src/core/stale.ts';

const S = 1_000_000;

function setup(options: { watching?: () => boolean } = {}) {
  let now = 0;
  const probes: number[] = [];
  let answer: (ids: readonly string[]) => ProbeResult = () => ({ ok: true, volumes: new Map([['SIM:A', 100]]) });
  const stale: { evidence: StaleEvidence; attempt: number; at: number }[] = [];
  let quiet = 0;
  const watch = createStaleWatch({
    systemNow: () => now,
    watching: options.watching ?? (() => true),
    instruments: () => ['SIM:A', 'SIM:B'],
    probe: async (ids) => { probes.push(now); return answer(ids); },
    onStale: (evidence, attempt) => stale.push({ evidence, attempt, at: now }),
    onQuiet: () => { quiet++; },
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
    get quiet() { return quiet; },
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

test('兩次之間成交量變大：等 3 秒寬限，還是沒資料 → missed；之後照拉長的間隔再看，每次 attempt 加一', async () => {
  const s = setup();
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(100);
  assert.deepEqual(s.stale, [{ evidence: 'missed', attempt: 1, at: 94 * S }]);
  assert.equal(s.watch.stale, true);
  await s.run(200);
  // 判定之後 30 秒再查、又漏了再判定；之後間隔加倍（60 秒）。
  assert.deepEqual(s.stale.map((x) => [x.attempt, x.at / S]), [[1, 94], [2, 127], [3, 190]]);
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
    onStale: () => assert.fail('不該判定'), onQuiet: () => {},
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

test('判定停了之後兩次的成交量一樣（本來就安靜）：當成恢復（onQuiet），次數留著', async () => {
  const s = setup();
  let v = 100;
  s.answer = () => volumes(v += 10);
  await s.run(95);
  assert.equal(s.watch.stale, true);
  s.answer = () => volumes(v);
  await s.run(130);
  assert.equal(s.quiet, 1);
  assert.equal(s.watch.stale, false);
  assert.equal(s.watch.attempt, 1, '真的收到資料才歸零');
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
