// 進入點（server.ts 的 runServer；main.ts 只讀參數）：結束的訊號、儲存的背景執行緒當掉、啟動到一半收到訊號、本機的名字交給 log。
// backlog 技術債「第 3 段還有改壞沒有測試在看」裡進入點的那幾種：訊號與時鐘都注入，不靠真的時間。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock } from '@istock/adapter-sim';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { openStorage } from '../src/storage/storage.ts';
import { localIdentities, runServer } from '../src/server.ts';
import type { ServerOptions } from '../src/server.ts';
import { at, manualTimers, tempDir, within } from './harness.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

function options(dir: string, extra: Partial<ServerOptions> = {}): ServerOptions & { signals: EventEmitter; clock: ManualClock } {
  const clock = createClock({ kind: 'manual', day: '2026-12-01' }) as ManualClock;
  clock.set(at('09:30:00'));
  const systemNow = () => clock.now();
  const signals = new EventEmitter();
  const base = currentPlatform();
  return {
    dataDir: dir,
    platform: { ...base, queryServe: async () => ({ kind: 'missing' }) },
    clock,
    createAdapter: (emit) => createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: 40, subscriptionLimit: 200 }, clock, emit, systemNow: () => clock.now() / 1000 }),
    venue: 'SIM',
    calendar: createCalendar(holidayTables({ simHolidays: [] })),
    quota: 200,
    port: 0,
    identities: [],
    vault: 'memory',
    signals,
    systemNow,
    timers: manualTimers(systemNow),
    autoTick: false,
    core: { schedulerLimits: { queryTimeoutMs: 24 * 3600_000 } },
    ...extra,
  } as ServerOptions & { signals: EventEmitter; clock: ManualClock };
}

const events = (dir: string) => readdirSync(join(dir, 'logs')).flatMap((f) => readFileSync(join(dir, 'logs', f), 'utf8').trim().split('\n')).filter(Boolean).map((line) => JSON.parse(line) as { event: string; reason?: string });

/** 鎖放掉了：同一個資料夾可以再開儲存。 */
async function lockReleased(dir: string) {
  const storage = await openStorage({ dir });
  await storage.close();
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`進入點接 ${signal}：正常關機（結束代碼 0）、排著的寫完、鎖放掉`, { timeout: 20_000 }, async (t) => {
    const dir = tempDir(t);
    const o = options(dir);
    const outcome = await runServer(o);
    assert.ok(outcome.ok);
    o.signals.emit(signal);
    assert.equal(await within(outcome.server.done, `${signal} 之後伺服器關機`), 0);
    const log = events(dir);
    assert.deepEqual(log.filter((e) => e.event === 'server.stopping').map((e) => e.reason), [signal]);
    assert.ok(log.some((e) => e.event === 'server.stopped'));
    assert.ok(log.some((e) => e.event === 'core.stopped'));
    await lockReleased(dir);
  });
}

test('開儲存時收到的訊號照樣處理：儲存開好就照正常關機（不是啟動失敗），鎖放掉', async (t) => {
  const dir = tempDir(t);
  const o = options(dir);
  // runServer 在第一個 await（開儲存）之前就接好訊號：這時送的就是「開儲存時收到的」。
  const running = runServer(o);
  o.signals.emit('SIGTERM');
  const outcome = await running;
  assert.deepEqual(outcome, { ok: false, code: 0, stoppedEarly: true });
  const log = events(dir);
  assert.ok(log.some((e) => e.event === 'server.stopping' && e.reason === 'SIGTERM'));
  assert.ok(!log.some((e) => e.event === 'server.ready' || e.event.endsWith('failed')));
  await lockReleased(dir);
});

test('啟動到一半（核心在等來源）收到訊號：照正常關機，不當成啟動失敗', async (t) => {
  const dir = tempDir(t);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let reached!: () => void;
  const atSnapshots = new Promise<void>((resolve) => { reached = resolve; });
  const o = options(dir);
  const create = o.createAdapter;
  o.createAdapter = (emit, host) => {
    const adapter = create(emit, host);
    const real = adapter.snapshots.bind(adapter);
    adapter.snapshots = async (ids) => { reached(); await waiting; return real(ids); };
    return adapter;
  };
  const running = runServer(o);
  // 沒走到快照就結束（例如管理通道開不起來）時直接失敗，不要一直等。
  await Promise.race([atSnapshots, running.then((outcome) => { throw new Error(`沒走到快照就結束：${JSON.stringify(outcome)}`); })]);
  o.signals.emit('SIGINT');
  release();
  const outcome = await running;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok ? -1 : outcome.code, 0);
  const log = events(dir);
  assert.ok(!log.some((e) => e.event === 'server.start-failed'), '不是啟動失敗');
  assert.ok(log.some((e) => e.event === 'server.stopped'));
  await lockReleased(dir);
});

test('儲存的背景執行緒當掉：伺服器關機、結束代碼 1（讓服務管理員重開）', async (t) => {
  const dir = tempDir(t);
  // 測試用的關卡給一個太短的緩衝區：背景執行緒處理寫入時存取超出範圍、整個當掉（storage.test.ts 同樣的做法）。
  const o = options(dir, { storage: { flushEveryMs: 5, writerGate: new SharedArrayBuffer(4) } });
  const outcome = await runServer(o);
  const code = outcome.ok ? await within(outcome.server.done, '背景執行緒當掉之後伺服器關機') : outcome.code;
  assert.equal(code, 1);
  const log = events(dir);
  assert.ok(log.some((e) => e.event === 'server.storage-crashed'), JSON.stringify(log.map((e) => e.event)));
});

test('進入點把本機的名字交給 log：沒另外給的時候用資料夾、家目錄、電腦名稱、使用者名稱，錯誤訊息裡的那些名字都換掉', async (t) => {
  const dir = tempDir(t);
  const names = localIdentities(dir);
  assert.deepEqual(names.slice(0, 3), [dir, homedir(), hostname()]);
  const o = options(dir);
  delete (o as Partial<ServerOptions>).identities;
  // 保管處打不開，錯誤訊息裡帶著電腦名稱與使用者名稱（不是路徑：路徑另外有規則會遮）。
  const words = names.slice(2).filter((n) => n.length > 3);
  assert.ok(words.length > 0, '電腦名稱與使用者名稱都太短，這個測試看不出來');
  o.platform = { ...o.platform, createVault: () => { throw new Error(`vault owned by ${words.join(' and ')} is broken`); } };
  o.vault = 'platform';
  const outcome = await runServer(o);
  assert.deepEqual(outcome, { ok: false, code: 1 });
  const logs = readdirSync(join(dir, 'logs')).map((f) => readFileSync(join(dir, 'logs', f), 'utf8')).join('\n');
  assert.ok(logs.includes('"server.vault-failed"') && logs.includes('is broken'), logs);
  for (const word of words) assert.ok(!logs.includes(word), 'log 裡有本機的名字');
});

test('main.ts 不再自己組本機的名字：交給 runServer 的預設（開儲存失敗時，log 與畫面上找不到資料夾的名字）', (t) => {
  const marker = `istock-entry-${process.pid}-marker`;
  const dir = join(tempDir(t), marker);
  mkdirSync(join(dir, 'market.sqlite'), { recursive: true });
  const result = spawnSync(process.execPath, [MAIN, '--data-dir', dir, '--port', '0', '--run-for', '5'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 1, result.stderr);
  const logs = readdirSync(join(dir, 'logs')).map((f) => readFileSync(join(dir, 'logs', f), 'utf8')).join('\n');
  assert.ok(logs.includes('"server.storage-failed"'), logs);
  for (const [where, text] of Object.entries({ log: logs, stdout: result.stdout, stderr: result.stderr })) assert.ok(!text.includes(marker), `${where} 有資料夾的名字`);
});
