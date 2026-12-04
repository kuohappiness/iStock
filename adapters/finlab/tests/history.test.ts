// F-2～F-7 整個流程：createFinlabHistory 配真的 istock_finlab.py、電腦上的 Python 與假的 finlab 套件，資料寫進記憶體裡的假儲存。
// - 第一次從頭補齊、核對還原；之後從上次最後一天往前 7 天起拿；同一批再拿一次結果不變。
// - 憑證只從標準輸入進子程序：啟動參數、環境變數、log、狀態都沒有。
// - 排程：該跑才跑；失敗後 1 小時才再試；沒有憑證什麼都不做。
// - 登入：登入網址交回來、三樣憑證存進保管處、暫時的家目錄刪掉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Bar, CorporateAction, Micros } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import { createFinlabHistory, FINLAB_SECRETS, finlabPlatform, runtimePaths } from '../src/index.ts';
import type { FinlabHistoryOptions, HistorySink } from '../src/index.ts';
import { fakeEnv, instrument, readRecord, sampleSpec, SCRIPT, SYSTEM_PYTHON, tempDir } from './support/fake.ts';
import type { FakeSpec } from './support/fake.ts';

const CREDS = { [FINLAB_SECRETS.refreshToken]: 'hist-refresh-abcdef123', [FINLAB_SECRETS.sessionId]: 'hist-session-abcdef123', [FINLAB_SECRETS.apiKey]: 'hist-apikey-abcdef123' }; // leak-ok: 測試用的假值
const SECRET_VALUES = Object.values(CREDS);
const taipei = (day: string, h: number, m = 0): Micros => localToMicros('TWSE', day, h, m);

function memorySink(): HistorySink & { bars: Map<string, Bar>; actions: Map<string, CorporateAction>; settings: Map<string, string> } {
  const bars = new Map<string, Bar>();
  const actions = new Map<string, CorporateAction>();
  const settings = new Map<string, string>();
  return {
    bars, actions, settings,
    async importDailyBars(list) { for (const b of list) bars.set(`${b.instrument}|${b.start}`, b); return { written: list.length, replaced: 0 }; },
    async importCorporateActions(list) { for (const a of list) actions.set(`${a.instrument}|${a.tradingDay}`, a); return { saved: list.length, mismatched: 0 }; },
    async clearDerivedCorporateActions(source) {
      let n = 0;
      for (const [key, a] of actions) if (a.source === source && a.kind === undefined) { actions.delete(key); n++; }
      return n;
    },
    async loadCorporateActions(id) { return [...actions.values()].filter((a) => a.instrument === id).sort((a, b) => (a.tradingDay < b.tradingDay ? -1 : 1)); },
    async getSetting(key) { return settings.get(key); },
    async setSetting(key, value) { if (value === undefined) settings.delete(key); else settings.set(key, value); },
  };
}

function setup(t: { after(fn: () => void): void }, options: { spec?: FakeSpec; secrets?: Record<string, string>; over?: Partial<FinlabHistoryOptions> } = {}) {
  const dir = tempDir(t);
  const root = join(dir, 'finlab');
  const fake = fakeEnv(dir, options.spec ?? sampleSpec());
  const sink = memorySink();
  const secrets = new Map(Object.entries(options.secrets ?? CREDS));
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const spawns: { command: string; args: readonly string[]; env: Record<string, string> }[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let runtimeCalls = 0;
  const clock = { now: taipei('2026-11-05', 21) };
  const history = createFinlabHistory({
    root, script: SCRIPT, platform: finlabPlatform(), sink,
    secret: (name) => secrets.get(name),
    setSecret: async (name, value) => { secrets.set(name, value); },
    instruments: () => [instrument('000011', 'TWSE'), instrument('000022', 'TPEX')],
    log: { info: (event, fields) => { logs.push({ event, ...(fields ? { fields } : {}) }); }, warn: (event, fields) => { logs.push({ event, ...(fields ? { fields } : {}) }); } },
    systemNow: () => clock.now,
    ensureRuntime: async () => { runtimeCalls++; return { ok: true, python: SYSTEM_PYTHON, installed: false }; },
    extraEnv: fake.env,
    spawn: (command: string, args: readonly string[], spawnOptions: SpawnOptions): ChildProcess => {
      spawns.push({ command, args, env: spawnOptions.env as Record<string, string> });
      return spawn(command, args, spawnOptions);
    },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => undefined,
    ...options.over,
  });
  t.after(() => { void history.stop(); });
  const setSpec = (spec: FakeSpec) => writeFileSync(fake.specPath, JSON.stringify(spec));
  /** 跑排好的下一次檢查，等它排好再下一次（排程的計時器是假的）。 */
  const fire = async () => {
    const before = timers.length;
    timers.at(-1)?.fn();
    for (let i = 0; i < 400 && timers.length === before; i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(timers.length > before, '檢查沒有結束');
  };
  return { root, sink, secrets, logs, spawns, timers, clock, history, fake, setSpec, fire, runtimeCalls: () => runtimeCalls };
}

const noSecrets = (text: string, what: string) => { for (const v of SECRET_VALUES) assert.ok(!text.includes(v), `${what} 有憑證`); };

test('第一次從頭補齊：日 K 與事件寫進去、今天那一根不收、清單外的代號不收；核對還原；狀態只記數字', async (t) => {
  const s = setup(t);
  const result = await s.history.sync();
  assert.equal(result.result, 'ok');
  assert.deepEqual([...s.sink.bars.values()].map((b) => [b.instrument, b.tradingDay, b.close, b.source]).sort(), [
    ['TPEX:000022', '2026-11-03', 5050, 'finlab'], ['TWSE:000011', '2026-11-02', 10100, 'finlab'], ['TWSE:000011', '2026-11-04', 9900, 'finlab'],
  ]);
  assert.deepEqual([...s.sink.actions.values()].map((a) => [a.instrument, a.tradingDay, a.prevClose, a.referencePrice, a.kind]).sort(), [
    ['TPEX:000022', '2026-11-03', 5000, 6000, 'capitalReduction'], ['TWSE:000011', '2026-09-15', 8000, 10000, 'capitalReduction'], ['TWSE:000011', '2026-10-01', 9000, 9000, 'dividend'], ['TWSE:000011', '2026-11-04', 10100, 9900, 'dividend'],
  ]);
  // 000011 的還原收盤價和事件算的一樣；000022 故意給錯的（見 support/fake.ts）。
  assert.deepEqual(result.counts, { instruments: 2, bars: 3, events: 4, unknownCodes: 1, offTick: 1, skipped: 1, replacedBars: 0, mismatchedEvents: 0, checked: 2, checkFailed: 1, checkDetail: { finlabFlat: 0, inverted: 0, oursHigher: 1, under2pct: 0, under10pct: 0, over10pct: 1 } });
  // 差最多的那幾檔：只有 000022（減資在最早那天，不算進中間的事件）。
  assert.deepEqual(await s.history.checkWorst(), [{ instrument: 'TPEX:000022', day: '2026-11-03', ours: 1, finlab: 0.5, events: [] }]);
  const status = await s.history.status();
  assert.equal(status.lastResult, 'ok');
  assert.equal(status.lastDay, '2026-11-05');
  assert.equal(status.fullDone, true);
  assert.equal(status.credentials, true);
  assert.equal(status.running, undefined);
  // 下載的資料放在 finlab/cache；憑證從標準輸入進去，到了套件那邊。
  const record = readRecord(s.fake.record);
  assert.equal(record.storagePath, runtimePaths(s.root).cache);
  assert.deepEqual(Object.values(record.finlabEnv as Record<string, string>), SECRET_VALUES);
  // 啟動參數、環境變數、log、狀態、存的設定都沒有憑證，也沒有股票代號。
  assert.equal(s.spawns.length, 1);
  noSecrets(JSON.stringify(s.spawns), '啟動參數或環境變數');
  noSecrets(JSON.stringify(s.logs), 'log');
  noSecrets(JSON.stringify(status), '狀態');
  noSecrets(JSON.stringify([...s.sink.settings]), '設定');
  assert.ok(!JSON.stringify(s.logs).includes('000011') && !JSON.stringify(status).includes('000011'));
});

test('之後從上次最後一天往前 7 天起拿；同一批再拿一次結果不變；不再核對', async (t) => {
  const s = setup(t);
  assert.equal((await s.history.sync()).result, 'ok');
  const bars = JSON.stringify([...s.sink.bars.entries()]);
  const actions = JSON.stringify([...s.sink.actions.entries()]);
  const again = await s.history.sync();
  assert.equal(again.result, 'ok');
  const requests = readRecord(s.fake.record).requests as [string, string | null][];
  assert.ok(requests.filter(([n]) => n.startsWith('price:')).every(([, start]) => start === '2026-10-29'));
  assert.ok(!requests.some(([n]) => n === 'etl:adj_close'));
  assert.equal(again.counts?.checked, 0);
  assert.equal(JSON.stringify([...s.sink.bars.entries()]), bars);
  // 遞增時事件只送 since 以後的（10-01 那筆不再送，原本存的留著）。
  assert.equal(again.counts?.events, 2);
  assert.equal(JSON.stringify([...s.sink.actions.entries()]), actions);
  // sync(true) 從頭來。
  assert.equal((await s.history.sync(true)).counts?.checked, 2);
});

test('沒有憑證：不裝 Python、不啟動子程序；排程的檢查也什麼都不做', async (t) => {
  const s = setup(t, { secrets: {} });
  assert.deepEqual(await s.history.sync(), { result: 'noCredentials' });
  s.history.start();
  assert.equal(s.timers[0]?.ms, 60_000);
  await s.fire();
  assert.equal(s.runtimeCalls(), 0);
  assert.equal(s.spawns.length, 0);
  assert.equal((await s.history.status()).credentials, false);
});

test('排程：第一次馬上從頭補齊；當天成功過就不跑；隔天 20:00 以後才補；失敗後 1 小時內不再試', async (t) => {
  const s = setup(t);
  s.history.start();
  await s.fire();
  assert.equal(s.spawns.length, 1);
  assert.equal(s.timers.at(-1)?.ms, 10 * 60_000);
  await s.fire();
  assert.equal(s.spawns.length, 1, '當天成功過');
  s.clock.now = taipei('2026-11-06', 19, 50);
  await s.fire();
  assert.equal(s.spawns.length, 1, '還沒到 20:00');
  s.clock.now = taipei('2026-11-06', 20, 5);
  await s.fire();
  assert.equal(s.spawns.length, 2, '20:00 以後');
  s.setSpec(sampleSpec({ misbehave: 'quota' }));
  s.clock.now = taipei('2026-11-07', 20, 5);
  await s.fire();
  assert.equal(s.spawns.length, 3);
  assert.equal((await s.history.status()).lastResult, 'quota');
  s.clock.now = taipei('2026-11-07', 20, 40);
  await s.fire();
  assert.equal(s.spawns.length, 3, '失敗後不到 1 小時');
  s.setSpec(sampleSpec());
  s.clock.now = taipei('2026-11-07', 21, 10);
  await s.fire();
  assert.equal(s.spawns.length, 4);
  assert.equal((await s.history.status()).lastResult, 'ok');
  // 好幾天沒開：一開就補（不等 20:00）。
  s.clock.now = taipei('2026-11-10', 9, 0);
  await s.fire();
  assert.equal(s.spawns.length, 5);
});

test('套件把憑證印出來也不會進 log；失敗只記種類；Python 裝不起來記 runtime-種類', async (t) => {
  const leak = setup(t, { spec: sampleSpec({ misbehave: 'leak' }) });
  assert.equal((await leak.history.sync()).result, 'ok');
  noSecrets(JSON.stringify(leak.logs), 'log');
  const end = leak.logs.find((l) => l.event === 'finlab.sync-end');
  assert.ok(Number(end?.fields?.stderrBytes) > 0);

  const network = setup(t, { spec: sampleSpec({ misbehave: 'network' }) });
  assert.equal((await network.history.sync()).result, 'network');
  assert.equal((await network.history.status()).fullDone, false);

  const runtime = setup(t, { over: { ensureRuntime: async () => ({ ok: false, reason: 'download' }) } });
  assert.equal((await runtime.history.sync()).result, 'runtime-download');
  assert.equal(runtime.spawns.length, 0);
  assert.equal((await runtime.history.status()).lastResult, 'runtime-download');
});

test('卡住的子程序：逾時就結束、記 timeout；跑的時候再叫是 busy；伺服器結束時一起結束', async (t) => {
  const s = setup(t, { spec: sampleSpec({ misbehave: 'hang' }), over: { syncTimeoutMs: 1_000 } });
  assert.equal((await s.history.sync()).result, 'timeout');

  const h = setup(t, { spec: sampleSpec({ misbehave: 'hang' }) });
  const pending = h.history.sync();
  for (let i = 0; i < 200 && h.spawns.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(await h.history.sync(), { result: 'busy' });
  await assert.rejects(h.history.loginStart(), /busy/);
  assert.equal((await h.history.status()).running, 'sync');
  const started = Date.now();
  await h.history.stop();
  assert.notEqual((await pending).result, 'ok');
  assert.ok(Date.now() - started < 10_000);
});

test('登入：回登入網址，三樣憑證存進保管處；暫時的家目錄刪掉；之後就有憑證', async (t) => {
  const session = { refresh_token: 'login-refresh-xyz', session_id: 'login-session-xyz', api_key: 'login-apikey-xyz' }; // leak-ok: 測試用的假值
  const s = setup(t, { secrets: {}, spec: sampleSpec({ login: { session } }) });
  assert.deepEqual(await s.history.loginStart(), { url: 'https://login.example.invalid/cli?s=fake' });
  assert.deepEqual(await s.history.loginWait(), { result: 'ok' });
  assert.equal(s.secrets.get(FINLAB_SECRETS.refreshToken), 'login-refresh-xyz');
  assert.equal(s.secrets.get(FINLAB_SECRETS.sessionId), 'login-session-xyz');
  assert.equal(s.secrets.get(FINLAB_SECRETS.apiKey), 'login-apikey-xyz');
  const home = String(readRecord(s.fake.record).home);
  assert.ok(home.startsWith(join(s.root, 'login-')));
  assert.equal(existsSync(home), false);
  assert.deepEqual(readdirSync(s.root).filter((n) => n.startsWith('login-')), []);
  assert.equal((await s.history.status()).credentials, true);
  for (const v of Object.values(session)) assert.ok(!JSON.stringify(s.logs).includes(v));

  const failed = setup(t, { secrets: {}, spec: sampleSpec({ login: { ok: false } }) });
  assert.deepEqual(await failed.history.loginStart(), { url: 'https://login.example.invalid/cli?s=fake' });
  assert.equal((await failed.history.loginWait()).result, 'auth');
  assert.equal(failed.secrets.size, 0);
});

test('商品清單還沒拿到：不啟動子程序、不記成補齊做完（審查第 1 條）', async (t) => {
  const s = setup(t, { over: { instruments: () => [] } });
  assert.deepEqual(await s.history.sync(), { result: 'noInstruments' });
  assert.equal(s.spawns.length, 0);
  const status = await s.history.status();
  assert.equal(status.fullDone, false);
  assert.equal(status.lastResult, 'noInstruments');
});

test('20:00 時沒開機：前一天早上補過，今天早上開機照樣補（不是隔天才補）（審查第 6 條）', async (t) => {
  const s = setup(t);
  s.clock.now = taipei('2026-11-05', 9, 0);
  assert.equal((await s.history.sync()).result, 'ok');
  s.history.start();
  s.clock.now = taipei('2026-11-05', 11, 0);
  await s.fire();
  assert.equal(s.spawns.length, 1, '當天早上補過，20:00 前不再跑');
  s.clock.now = taipei('2026-11-06', 9, 0);
  await s.fire();
  assert.equal(s.spawns.length, 2, '昨天 20:00 之後還沒補過');
});

test('裝 Python 時丟出例外：補資料回 runtime-other；登入不會一直等、也沒有沒人接的拒絕（審查第 2 條）', async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  const s = setup(t, { secrets: {}, over: { ensureRuntime: async () => { throw new Error('EBUSY'); } } });
  await assert.rejects(s.history.loginStart(), /runtime-other/);
  assert.deepEqual(await s.history.loginWait(), { result: 'runtime-other' });
  const withCreds = setup(t, { over: { ensureRuntime: async () => { throw new Error('EPERM'); } } });
  assert.equal((await withCreds.history.sync()).result, 'runtime-other');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(unhandled, []);
});

test('登入失敗後重新登入成功：取消 24 小時的等待，排程 5 秒後就看；啟動時清掉殘留的登入資料夾（審查第 3、9 條）', async (t) => {
  const session = { refresh_token: 'again-refresh-xyz', session_id: 'again-session-xyz', api_key: 'again-apikey-xyz' }; // leak-ok: 測試用的假值
  const s = setup(t, { spec: sampleSpec({ misbehave: 'auth', login: { session } }) });
  mkdirSync(join(s.root, 'login-123', '.finlab'), { recursive: true });
  writeFileSync(join(s.root, 'login-123', '.finlab', 'left.json'), '{}');
  assert.equal((await s.history.sync()).result, 'auth');
  s.history.start();
  assert.equal(existsSync(join(s.root, 'login-123')), false);
  await s.history.loginStart();
  assert.deepEqual(await s.history.loginWait(), { result: 'ok' });
  assert.equal((await s.history.status()).lastResult, undefined);
  assert.equal(s.timers.at(-1)?.ms, 5_000);
  s.setSpec(sampleSpec());
  await s.fire();
  assert.equal(s.spawns.length, 3, '補資料、登入，再補資料');
});
