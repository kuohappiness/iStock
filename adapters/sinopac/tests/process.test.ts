// 6-4 管理 `shioaji` 程序：啟動參數、只給列出來的環境變數、金鑰只在子程序、工作資料夾沒有 `.env`、當掉時照間隔重啟、
// 超過每天的次數就停、上一次留下來的程序被清掉、記下的編號指到別的程式時不結束它。6-5 雜湊對不上時不啟動。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/binary.ts';
import type { ShioajiPin } from '../src/pins.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { buildEnv, classifyLine, cleanupStale, createShioajiProcess, harnessBootstrap, LOG_FILTER, SHIOAJI_ARGS } from '../src/process.ts';
import type { ShioajiProcessOptions, ShioajiState } from '../src/process.ts';

const ENV_DUMP = fileURLToPath(new URL('./support/env-dump.ts', import.meta.url));
// 每次隨機產生的假值（只看它出現在哪裡）。
const KEY = `k-${randomBytes(8).toString('hex')}`;
const SECRET = `s-${randomBytes(8).toString('hex')}`;

function setup(t: { after(fn: () => void | Promise<void>): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-sj-'));
  // 先結束子程序再刪資料夾（Windows 上子程序的工作資料夾還在用時刪不掉）：測試把停的動作放進 stops，不另外掛 after。
  const stops: (() => void)[] = [];
  t.after(() => {
    for (const stop of stops) stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const binaryPath = join(dir, 'shioaji-fake');
  writeFileSync(binaryPath, 'not really a program');
  const pin: ShioajiPin = { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(readFileSync(binaryPath)) };
  return { dir, binaryPath, pin, stops };
}

function manualTimers() {
  const due: { ms: number; fn: () => void }[] = [];
  return { due, setTimeout: (fn: () => void, ms: number) => { due.push({ ms, fn }); return due.length; }, clearTimeout() { due.length = 0; } };
}

const baseOptions = (s: ReturnType<typeof setup>, over: Partial<ShioajiProcessOptions> = {}): ShioajiProcessOptions => ({
  pin: s.pin, binaryPath: s.binaryPath, workDir: join(s.dir, 'work'), stateFile: join(s.dir, 'state.json'),
  env: { port: 18123, credentials: { apiKey: KEY, secretKey: SECRET }, production: false, homeDir: join(s.dir, 'home'), logDir: join(s.dir, 'logs'), platformEnv: currentPlatform().baseEnv(join(s.dir, 'home')) },
  platform: currentPlatform(), today: () => '2026-12-01',
  ...over,
});

test('6-4 啟動參數與環境變數：--auth、--no-open、只聽 127.0.0.1 的指定埠；子程序的環境變數就是列出來的那幾個，伺服器設的不會帶過去', async (t) => {
  const s = setup(t);
  const dump = join(s.dir, 'dump.json');
  // 伺服器的環境裡剛好有這些（shioaji 找不到自己的名稱時會改讀的常見名稱）：子程序裡不能有。
  const planted = { SJ_HTTP_CORS_ORIGINS: '*', BIND_ADDR: '0.0.0.0:80', ENABLE_CORS: 'true', SJ_PROXY: 'http://proxy.invalid', HTTPS_PROXY: 'http://proxy.invalid' };
  Object.assign(process.env, planted);
  t.after(() => { for (const key of Object.keys(planted)) delete process.env[key]; });
  const calls: { file: string; args: readonly string[] }[] = [];
  const children: ChildProcess[] = [];
  const proc = createShioajiProcess(baseOptions(s, {
    spawn(file, args, options) {
      calls.push({ file, args });
      const child = nodeSpawn(process.execPath, [ENV_DUMP, ...args, dump], options);
      children.push(child);
      return child;
    },
  }));
  s.stops.push(() => proc.stop());
  proc.start();
  assert.equal(proc.state.kind, 'running');
  assert.deepEqual(calls, [{ file: s.binaryPath, args: ['server', 'start', '--auth', '--no-open'] }]);
  for (const dir of [join(s.dir, 'home'), join(s.dir, 'home', 'temp'), join(s.dir, 'logs')]) assert.ok(existsSync(dir), `啟動前建好 ${dir}`);
  for (let i = 0; i < 200 && !existsSync(dump); i++) await new Promise((r) => setTimeout(r, 25));
  const seen = JSON.parse(readFileSync(dump, 'utf8')) as { env: Record<string, string>; args: string[]; stdin: string };
  const expected: Record<string, string> = {
    ...currentPlatform().baseEnv(join(s.dir, 'home')),
    SJ_API_KEY: KEY, SJ_SEC_KEY: SECRET, SJ_HTTP_ADDR: '127.0.0.1:18123', SJ_HTTP_AUTH: 'true', SJ_HTTP_CORS: 'false', SJ_PRODUCTION: 'false',
    SJ_LOG_DIR: join(s.dir, 'logs'), SJ_HOME_PATH: join(s.dir, 'home'), SJ_AGENT_HARNESS: 'all', SJ_AGENT_HARNESS_BOOTSTRAP: 'one_shot_ipc', RUST_LOG: LOG_FILTER, SJ_DATASTORE_ENABLED: 'false',
  };
  // Windows 的 Node（libuv）會從伺服器的環境補這幾個（不是祕密；會影響檔案位置與找程式的，baseEnv 自己給）：只看補的以外多出來的。
  const libuvAdds = process.platform === 'win32' ? ['LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME', 'WINDIR'] : [];
  const extra = Object.keys(seen.env).filter((k) => !Object.keys(expected).some((e) => e.toUpperCase() === k.toUpperCase()));
  assert.deepEqual(extra.filter((k) => !libuvAdds.includes(k.toUpperCase())), []);
  for (const [k, v] of Object.entries(expected)) assert.equal(seen.env[k], v, k);
  assert.deepEqual(seen.args, [...SHIOAJI_ARGS]);
  // 下單鎖的密鑰：標準輸入收到「SJAHIPC1＋64 個十六進位字」就 EOF（子程序讀到 end 才寫檔）；環境變數裡沒有密鑰。
  assert.match(seen.stdin, /^SJAHIPC1[0-9a-f]{64}$/);
  assert.equal(Object.keys(seen.env).some((k) => k.toUpperCase() === 'SJ_AGENT_HARNESS_SECRET'), false);
  const harnessSecret = seen.stdin.slice('SJAHIPC1'.length);
  // 金鑰只在子程序的環境變數裡：不在參數、不在狀態檔。
  const state = readFileSync(join(s.dir, 'state.json'), 'utf8');
  assert.equal(state.includes(KEY) || state.includes(SECRET), false);
  assert.equal(calls.some((c) => c.args.some((a) => a.includes(KEY) || a.includes(SECRET))), false);
  // 下單鎖的密鑰也不在狀態檔與參數。
  assert.equal(state.includes(harnessSecret) || calls.some((c) => c.args.some((a) => a.includes(harnessSecret))), false);
});

test('下單鎖的密鑰每次都是新的隨機值，格式是 SJAHIPC1 加 64 個十六進位字', () => {
  const a = harnessBootstrap();
  const b = harnessBootstrap();
  assert.match(a, /^SJAHIPC1[0-9a-f]{64}$/);
  assert.match(b, /^SJAHIPC1[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});

test('6-4 埠是 8080 或不是合法的埠：不啟動', () => {
  for (const port of [8080, 0, 70_000, 1.5]) {
    assert.throws(() => buildEnv({ port, credentials: { apiKey: 'a', secretKey: 'b' }, production: false, homeDir: 'h', logDir: 'l', platformEnv: {} }));
  }
});

test('6-4 工作資料夾有 .env、6-5 程式的雜湊對不上：不啟動，狀態寫出來', (t) => {
  const s = setup(t);
  let spawned = 0;
  const spawn = () => { spawned++; return new EventEmitter() as unknown as ChildProcess; };
  const work = join(s.dir, 'work');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, '.env'), 'X=1');
  const again = createShioajiProcess(baseOptions(s, { spawn }));
  again.start();
  assert.deepEqual(again.state, { kind: 'failed', reason: 'envFile' });
  assert.equal(spawned, 0);
  rmSync(join(work, '.env'));
  writeFileSync(s.binaryPath, 'swapped');
  const tampered = createShioajiProcess(baseOptions(s, { spawn }));
  tampered.start();
  assert.deepEqual(tampered.state, { kind: 'failed', reason: 'binaryHash' });
  assert.equal(spawned, 0);
});

test('6-4 當掉時重啟：5、10、20、40、80 秒，一天最多 5 次，超過就停；隔天重新算', (t) => {
  const s = setup(t);
  const timers = manualTimers();
  let day = '2026-12-01';
  const kids: EventEmitter[] = [];
  const states: ShioajiState[] = [];
  const stdio: unknown[] = [];
  const spawn = (_file: string, _args: readonly string[], opts: SpawnOptions) => {
    stdio.push(opts.stdio);
    const kid = Object.assign(new EventEmitter(), { pid: 4242 + kids.length, exitCode: null });
    kids.push(kid);
    return kid as unknown as ChildProcess;
  };
  const options = baseOptions(s, { spawn, timers, today: () => day, onState: (st) => states.push(st), platform: { processInfo: async () => undefined, kill() {} } });
  const proc = createShioajiProcess(options);
  proc.start();
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    kids.at(-1)!.emit('close', 1, null);
    if (proc.state.kind !== 'restarting') break;
    waits.push(proc.state.inMs);
    timers.due.shift()!.fn();
  }
  assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 80_000]);
  assert.deepEqual(proc.state, { kind: 'failed', reason: 'tooManyRestarts', lastExit: { code: 1, signal: null, kinds: [], codes: [] } });
  assert.equal(kids.length, 6, '第一次加上重啟 5 次');
  // 同一個（伺服器沒重開）：每 10 分鐘看一次日期，隔天自己再啟動、重新算。
  assert.equal(timers.due.length, 1, '排了看日期的計時');
  assert.equal(timers.due[0]!.ms, 600_000);
  timers.due.shift()!.fn();
  assert.equal(kids.length, 6, '同一天不啟動');
  day = '2026-12-02';
  timers.due.shift()!.fn();
  assert.equal(kids.length, 7, '隔天自己啟動');
  assert.equal(proc.state.kind, 'running');
  kids.at(-1)!.emit('close', 1, null);
  assert.deepEqual(proc.state, { kind: 'restarting', inMs: 5_000, restartsToday: 1, lastExit: { code: 1, signal: null, kinds: [], codes: [] } });
  timers.due.length = 0;
  void proc.stop();
  day = '2026-12-01';
  writeFileSync(options.stateFile, JSON.stringify({ day, restarts: 5 }));
  // 伺服器重開：同一天照樣算（存在狀態檔）。
  const restarted = createShioajiProcess(options);
  restarted.start();
  kids.at(-1)!.emit('close', 1, null);
  assert.deepEqual(restarted.state, { kind: 'failed', reason: 'tooManyRestarts', lastExit: { code: 1, signal: null, kinds: [], codes: [] } });
  // 隔天重新算。
  day = '2026-12-02';
  const nextDay = createShioajiProcess(options);
  nextDay.start();
  kids.at(-1)!.emit('close', 1, null);
  assert.deepEqual(nextDay.state, { kind: 'restarting', inMs: 5_000, restartsToday: 1, lastExit: { code: 1, signal: null, kinds: [], codes: [] } });
  // 輸入不接；輸出只在記憶體裡抽種類（標準錯誤會印出金鑰的前 10 個字：〈平台事實〉）。
  assert.ok(stdio.length > 0 && stdio.every((v) => JSON.stringify(v) === '["pipe","pipe","pipe"]'));
});

test('6-4 上一次留下來的程序在啟動時被清掉；記下的編號指到別的程式（啟動時間或路徑對不上）時不結束它', async (t) => {
  const s = setup(t);
  const platform = currentPlatform();
  const sleeper = () => {
    const kid = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    s.stops.push(() => { try { kid.kill('SIGKILL'); } catch { /* 已經結束 */ } });
    return kid;
  };
  const exited = (kid: ChildProcess) => new Promise<boolean>((resolve) => {
    if (kid.exitCode !== null || kid.signalCode !== null) { resolve(true); return; }
    const timer = setTimeout(() => resolve(false), 5_000);
    kid.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
  const noSpawn = () => Object.assign(new EventEmitter(), { pid: undefined, exitCode: null }) as unknown as ChildProcess;

  const stale = sleeper();
  const info = await (async () => { for (let i = 0; i < 100; i++) { const got = await platform.processInfo(stale.pid!); if (got) return got; await new Promise((r) => setTimeout(r, 50)); } return undefined; })();
  assert.ok(info, '讀得到那個程序的啟動時間與路徑');
  writeFileSync(join(s.dir, 'state.json'), JSON.stringify({ pid: stale.pid, startedAt: info.startedAt, path: info.path }));
  await createShioajiProcess(baseOptions(s, { spawn: noSpawn })).start();
  assert.equal(await exited(stale), true, '三個都對得上：結束它');

  for (const wrong of [{ startedAt: 'another start time' }, { path: join(s.dir, 'another-program') }]) {
    const other = sleeper();
    const live = await (async () => { for (let i = 0; i < 100; i++) { const got = await platform.processInfo(other.pid!); if (got) return got; await new Promise((r) => setTimeout(r, 50)); } return undefined; })();
    writeFileSync(join(s.dir, 'state.json'), JSON.stringify({ pid: other.pid, startedAt: live!.startedAt, path: live!.path, ...wrong }));
    await createShioajiProcess(baseOptions(s, { spawn: noSpawn })).start();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(other.exitCode === null && other.signalCode === null, true, `${Object.keys(wrong)[0]} 對不上：不結束它`);
  }
});

test('查啟動時間不擋主執行緒：先存好編號就算啟動了，查到才補上；還沒查到就停下的不寫回去', async (t) => {
  const s = setup(t);
  const asked: ((info: { startedAt: string; path: string } | undefined) => void)[] = [];
  const steps: string[] = [];
  const logs: string[] = [];
  const kids: (EventEmitter & { pid: number; exitCode: number | null })[] = [];
  const options = baseOptions(s, {
    spawn: () => { steps.push('(開)'); const kid = Object.assign(new EventEmitter(), { pid: 6000 + kids.length, exitCode: null as number | null }); kids.push(kid); return kid as unknown as ChildProcess; },
    platform: { processInfo: () => new Promise((resolve) => { asked.push(resolve); }), kill: (pid) => { const kid = kids.find((k) => k.pid === pid)!; kid.exitCode = 1; kid.emit('exit', 1, null); } },
    onStep: (step) => { steps.push(step); }, log: { info() {}, warn: (event) => { logs.push(event); } },
  });
  const saved = () => { const { pid, startedAt, path } = JSON.parse(readFileSync(options.stateFile, 'utf8')) as Record<string, unknown>; return [pid, startedAt, path]; };
  const proc = createShioajiProcess(options);
  void proc.start();
  assert.deepEqual([proc.state, saved()], [{ kind: 'running', pid: 6000 }, [6000, '', s.binaryPath]]);
  assert.deepEqual(steps, ['spawn', '(開)', 'login']);
  asked[0]!({ startedAt: 'then', path: '/real/path' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(saved(), [6000, 'then', '/real/path']);
  await proc.stop();
  void proc.start();
  await proc.stop();
  asked[1]!({ startedAt: 'late', path: '/real/path' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([kids.length, saved()], [2, [undefined, undefined, undefined]]);
  // 補寫的時候寫不進去：只記一行，不會讓伺服器跟著結束。
  void proc.start();
  asked[2]!({ get startedAt(): string { throw new Error('寫不進去'); }, path: '' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(logs, ['sinopac.process-info-failed']);
  await proc.stop();
});

test('剛開好、還沒查到啟動時間就被強制結束的：下次照編號與程式的路徑清掉；路徑不是它的不動', async (t) => {
  const s = setup(t);
  const killed: number[] = [];
  const logs: string[] = [];
  const stateFile = join(s.dir, 'state.json');
  const run = async (path: string) => {
    writeFileSync(stateFile, JSON.stringify({ day: '2026-12-01', starts: 3, pid: 7100, startedAt: '', path: s.binaryPath }));
    await cleanupStale(stateFile, { processInfo: async () => { writeFileSync(stateFile, readFileSync(stateFile, 'utf8').replace('"starts":3', '"starts":4')); return { startedAt: 'any', path }; }, kill: (pid) => { killed.push(pid); } }, { info: (e) => { logs.push(e); }, warn: (e) => { logs.push(e); } });
    return JSON.parse(readFileSync(stateFile, 'utf8')) as unknown;
  };
  assert.deepEqual([await run(join(s.dir, 'another')), killed], [{ day: '2026-12-01', starts: 4 }, []]);
  assert.deepEqual([await run(s.binaryPath), killed], [{ day: '2026-12-01', starts: 4 }, [7100]]);
  // 作業系統回的寫法不一樣（大小寫、連結），還是同一個檔。
  assert.deepEqual([await run(s.binaryPath.toUpperCase()), killed], [{ day: '2026-12-01', starts: 4 }, [7100, 7100]]);
  assert.deepEqual(logs, ['sinopac.stale-mismatch', 'sinopac.stale-killed', 'sinopac.stale-killed']);
  // 查的時候已經換了一支：不動新的那一份紀錄，也不結束舊編號的。
  const fresh = JSON.stringify({ pid: 7101, startedAt: '', path: s.binaryPath });
  writeFileSync(stateFile, JSON.stringify({ pid: 7100, startedAt: '', path: s.binaryPath }));
  await cleanupStale(stateFile, { processInfo: async () => { writeFileSync(stateFile, fresh); return { startedAt: 'any', path: s.binaryPath }; }, kill: (pid) => { killed.push(pid); } });
  assert.deepEqual([readFileSync(stateFile, 'utf8'), killed.length], [fresh, 2]);
  // 查的時候上一次的啟動時間剛好補上：同一支，照樣清掉。
  for (const startedAt of ['any', 'other']) {
    writeFileSync(stateFile, JSON.stringify({ pid: 7100, startedAt: '', path: s.binaryPath }));
    await cleanupStale(stateFile, { processInfo: async () => { writeFileSync(stateFile, JSON.stringify({ pid: 7100, startedAt, path: s.binaryPath })); return { startedAt: 'any', path: s.binaryPath }; }, kill: (pid) => { killed.push(pid); } });
    assert.deepEqual([readFileSync(stateFile, 'utf8'), killed.length], ['{}', 3], startedAt);
  }
});

test('清上一次留下來的要等一下：這時停下就不啟動，要求再啟動只開一支，停了又開照後面那次', async (t) => {
  const s = setup(t);
  let spawned = 0;
  const asked: (() => void)[] = [];
  let kid = new EventEmitter();
  const stale = { pid: 7200, startedAt: 'x', path: 'y' };
  const options = baseOptions(s, {
    spawn: () => { spawned++; kid = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null }); return kid as unknown as ChildProcess; },
    platform: { processInfo: () => new Promise((resolve) => { asked.push(() => resolve(undefined)); }), kill() {} },
  });
  const begin = () => { writeFileSync(options.stateFile, JSON.stringify(stale)); const proc = createShioajiProcess(options); return { proc, started: proc.start() }; };
  const release = () => { for (const go of asked.splice(0)) go(); };

  const stopped = begin();
  await stopped.proc.stop();
  assert.equal((JSON.parse(readFileSync(options.stateFile, 'utf8')) as { pid?: number }).pid, 7200, '還沒清完：紀錄留著，不然那支永遠清不掉');
  release();
  await stopped.started;
  assert.deepEqual([spawned, stopped.proc.state.kind, (JSON.parse(readFileSync(options.stateFile, 'utf8')) as { starts?: number }).starts], [0, 'stopped', undefined]);

  const again = begin();
  again.proc.restart();
  assert.equal(spawned, 0, '上一支還佔著埠');
  release();
  await again.started;
  assert.equal(spawned, 1);
  kid.emit('close', 1, null);
  again.proc.restart();
  assert.equal(spawned, 2, '清完之後照樣能要求再啟動');

  const twice = begin();
  await twice.proc.stop();
  const second = twice.proc.start();
  // 前一次的先清完，後面那次還在清：這時要求再啟動也不多開一支。
  asked.shift()!();
  await twice.started;
  twice.proc.restart();
  assert.equal(spawned, 2);
  release();
  await second;
  assert.equal(spawned, 3);
});

test('真的平台查程序資訊：等它查的時候主執行緒照樣做別的', async (t) => {
  const kid = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { kid.kill('SIGKILL'); });
  await new Promise((resolve) => kid.once('spawn', resolve));
  const began = performance.now();
  let turns = 0;
  const count = setInterval(() => { turns++; }, 10);
  const asking = currentPlatform().processInfo(kid.pid!);
  const blocked = Math.round(performance.now() - began);
  const info = await asking;
  clearInterval(count);
  const total = Math.round(performance.now() - began);
  t.diagnostic(`查一次 ${total} 毫秒，擋住主執行緒 ${blocked} 毫秒`);
  assert.ok(info?.startedAt && info.path);
  if (process.platform === 'win32') assert.ok(turns >= 3 && blocked < total / 2, `${turns} 次、${blocked}／${total} 毫秒`);
});

test('下單鎖的密鑰被拒的那一行算 harness，不算 login（訊息裡有 secret 字樣）', () => {
  const info = { kinds: new Set<string>(), codes: new Set<string>() };
  classifyLine('Error: Agent Harness IPC bootstrap requires an inherited anonymous stdin pipe containing SJAHIPC1 + 64 ASCII hex secret bytes + EOF within 5 seconds', [], info);
  assert.deepEqual([...info.kinds], ['harness']);
  const other = { kinds: new Set<string>(), codes: new Set<string>() };
  classifyLine('login failed: invalid secret_key', [], other);
  assert.deepEqual([...other.kinds], ['login']);
  // 下單鎖的模組裡當掉：harness 與 crash 都算。
  const panic = { kinds: new Set<string>(), codes: new Set<string>() };
  classifyLine("thread 'main' panicked at src/server/http/agent_harness/bootstrap.rs:10:5", [], panic);
  assert.deepEqual([...panic.kinds].sort(), ['crash', 'harness']);
});

test('每次啟動（含當掉後重啟）都給一把新的下單鎖密鑰，給完就關掉標準輸入', (t) => {
  const s = setup(t);
  const timers = manualTimers();
  const given: string[] = [];
  const kids: EventEmitter[] = [];
  const spawn = () => {
    const stdin = Object.assign(new EventEmitter(), { end(value: string) { given.push(value); } });
    const kid = Object.assign(new EventEmitter(), { pid: 5000 + kids.length, exitCode: null, stdin });
    kids.push(kid);
    return kid as unknown as ChildProcess;
  };
  const proc = createShioajiProcess(baseOptions(s, { spawn, timers, platform: { processInfo: async () => undefined, kill() {} } }));
  proc.start();
  for (let i = 0; i < 2; i++) { kids.at(-1)!.emit('close', 1, null); timers.due.shift()!.fn(); }
  assert.equal(given.length, 3);
  for (const g of given) assert.match(g, /^SJAHIPC1[0-9a-f]{64}$/);
  assert.equal(new Set(given).size, 3, '三次都不一樣');
  timers.due.length = 0;
  void proc.stop();
});

test('第 8 段：shioaji 結束時從輸出抽出種類與錯誤代碼，原文與金鑰都不留；restart() 把今天的次數歸零、馬上再啟動', async (t) => {
  const s = setup(t);
  const timers = manualTimers();
  const logs: string[] = [];
  const log = { info: (e: string, f?: Record<string, unknown>) => logs.push(JSON.stringify([e, f])), warn: (e: string, f?: Record<string, unknown>) => logs.push(JSON.stringify([e, f])) };
  let launches = 0;
  // 假的 shioaji：照真的那樣在標準錯誤印出用戶端名稱（帶金鑰的前幾個字）與登入失敗，然後結束。
  const script = `process.stderr.write('client PYAPI/' + process.env.SJ_API_KEY.slice(0, 10) + ' login failed: LOGIN_REJECTED\\n'); process.stdout.write('starting ' + process.env.SJ_SEC_KEY + '\\n'); process.exit(3);`;
  const options = baseOptions(s, {
    timers, log, platform: { processInfo: async () => undefined, kill() {} },
    spawn(_file, _args, opts) { launches++; return nodeSpawn(process.execPath, ['-e', script], opts); },
  });
  const proc = createShioajiProcess(options);
  s.stops.push(() => proc.stop());
  proc.start();
  for (let i = 0; i < 200 && proc.state.kind !== 'restarting'; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(proc.state, { kind: 'restarting', inMs: 5_000, restartsToday: 1, lastExit: { code: 3, signal: null, kinds: ['login'], codes: ['LOGIN_REJECTED'] } });
  const text = JSON.stringify([proc.state, logs]);
  for (const secret of [KEY, SECRET]) for (let i = 0; i + 6 <= secret.length; i++) assert.ok(!text.includes(secret.slice(i, i + 6)), '狀態與 log 裡沒有金鑰的片段');
  assert.ok(!text.includes('PYAPI'), '原文不留');
  // 用光今天的次數之後，使用者要求再試：次數歸零、馬上啟動。
  writeFileSync(options.stateFile, JSON.stringify({ day: '2026-12-01', restarts: 5 }));
  timers.due.length = 0;
  const before = launches;
  proc.restart();
  assert.equal(launches, before + 1, '馬上啟動');
  assert.equal(JSON.parse(readFileSync(options.stateFile, 'utf8')).restarts, 0);
});

test('補審 N4：伺服器每次啟動也記進當天的次數，一天超過 20 次就停（不登入），隔天或 source-restart 才再開', async (t) => {
  const s = setup(t);
  const timers = manualTimers();
  let day = '2026-12-01';
  let spawned = 0;
  const spawn = () => { spawned++; return Object.assign(new EventEmitter(), { pid: 5000 + spawned, exitCode: null }) as unknown as ChildProcess; };
  const options = baseOptions(s, { spawn, timers, today: () => day, platform: { processInfo: async () => undefined, kill() {} } });
  for (let i = 0; i < 20; i++) await createShioajiProcess(options).start();
  assert.equal(spawned, 20);
  assert.equal((JSON.parse(readFileSync(options.stateFile, 'utf8')) as { starts: number }).starts, 20);
  const limited = createShioajiProcess(options);
  await limited.start();
  assert.equal(spawned, 20, '第 21 次不啟動');
  assert.deepEqual(limited.state, { kind: 'failed', reason: 'tooManyStarts' });
  assert.equal(timers.due.at(-1)!.ms, 600_000, '排了看日期的計時');
  day = '2026-12-02';
  timers.due.at(-1)!.fn();
  assert.equal(spawned, 21, '隔天自己啟動');
  // source-restart：次數歸零。
  day = '2026-12-01';
  writeFileSync(options.stateFile, JSON.stringify({ day, starts: 20 }));
  const again = createShioajiProcess(options);
  await again.start();
  assert.equal(again.state.kind, 'failed');
  again.restart();
  assert.equal(spawned, 22);
  assert.equal(again.state.kind, 'running');
});

test('補審 N9：停的時候程序 5 秒內沒結束，狀態檔的紀錄留著（下次啟動清得到）；有結束時 stop 馬上回、不多等 5 秒', async (t) => {
  const s = setup(t);
  const stuck = Object.assign(new EventEmitter(), { pid: 7001, exitCode: null });
  const proc = createShioajiProcess(baseOptions(s, { spawn: () => stuck as unknown as ChildProcess, platform: { processInfo: async () => ({ startedAt: 'x', path: s.binaryPath }), kill() {} } }));
  proc.start();
  await proc.stop();
  assert.equal((JSON.parse(readFileSync(join(s.dir, 'state.json'), 'utf8')) as { pid?: number }).pid, 7001, '沒結束：紀錄留著');

  const s2 = setup(t);
  const child = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const quick = createShioajiProcess(baseOptions(s2, { spawn: () => child }));
  quick.start();
  const started = Date.now();
  await quick.stop();
  assert.ok(Date.now() - started < 3_000);
  assert.equal((JSON.parse(readFileSync(join(s2.dir, 'state.json'), 'utf8')) as { pid?: number }).pid, undefined, '結束了：紀錄清掉');
});

test('行情停了（docs/tasks/stale-feed.md 3.5）：recycle() 結束正在跑的那一個、照當掉的路重啟並算一次；一天 3 次（和換日重新登入共用）、間隔 10 分鐘，記在狀態檔；重啟只剩最後一次時不做', async (t) => {
  const s = setup(t);
  const timers = manualTimers();
  let day = '2026-12-01';
  const kids: (EventEmitter & { pid: number; exitCode: number | null })[] = [];
  const killed: number[] = [];
  const spawn = () => {
    const kid = Object.assign(new EventEmitter(), { pid: 5000 + kids.length, exitCode: null as number | null });
    kids.push(kid);
    return kid as unknown as ChildProcess;
  };
  const options = baseOptions(s, { spawn, timers, today: () => day, platform: { processInfo: async () => undefined, kill: (pid) => { killed.push(pid); } } });
  const state = () => JSON.parse(readFileSync(options.stateFile, 'utf8')) as Record<string, number>;
  const proc = createShioajiProcess(options);
  assert.equal(proc.recycle(0), false, '還沒啟動');
  proc.start();
  const MIN = 60_000;
  assert.equal(proc.recycle(0), true);
  assert.deepEqual(killed, [5000]);
  kids[0]!.emit('close', null, 'SIGTERM');
  assert.equal(proc.state.kind, 'restarting');
  assert.equal(state().restarts, 1, '算進今天的重啟次數');
  assert.equal(state().recycles, 1);
  timers.due.shift()!.fn();
  assert.equal(kids.length, 2, '照間隔重啟');
  assert.equal(proc.recycle(9 * MIN), false, '間隔不到 10 分鐘');
  // 伺服器重開（新的程序管理、同一個狀態檔）：照樣算。
  void proc.stop();
  assert.equal(proc.recycle(20 * MIN), false, '停下之後');
  const again = createShioajiProcess(options);
  await again.start();
  assert.equal(again.recycle(20 * MIN), true, '第 2 次');
  kids.at(-1)!.emit('close', null, 'SIGTERM');
  timers.due.shift()!.fn();
  assert.equal(again.recycle(40 * MIN), true, '第 3 次');
  kids.at(-1)!.emit('close', null, 'SIGTERM');
  timers.due.shift()!.fn();
  assert.equal(again.recycle(55 * MIN), false, '一天最多 3 次（伺服器重開也照算）');
  // 隔天重新算；但今天的重啟只剩最後一次時不做（留給真的當掉）。
  day = '2026-12-02';
  assert.equal(again.recycle(60 * MIN, 3), false, '要留 3 次：一次都不能用');
  assert.equal(again.recycle(60 * MIN, 2), true, '隔天重新算；留 2 次給別的');
  kids.at(-1)!.emit('close', null, 'SIGTERM');
  timers.due.shift()!.fn();
  assert.equal(again.recycle(75 * MIN, 2), false, '用掉一次了，剩的 2 次要留著');
  void again.stop();
  writeFileSync(options.stateFile, JSON.stringify({ day, restarts: 4 }));
  const nearLimit = createShioajiProcess(options);
  nearLimit.start();
  assert.equal(nearLimit.recycle(120 * MIN), false, '今天的重啟只剩 1 次');
  assert.equal(nearLimit.state.kind, 'running');
  void nearLimit.stop();
});

test('帳務 AC-3-4 shioaji 自己的 log 不記行情、歷史 K、帳務與它的 HTTP 那幾塊（訂不到時會寫出是哪一檔）；登入與連線的警告照留', () => {
  // EnvFilter 的規則：寫得最長的那一條算數
  const rules = LOG_FILTER.split(',').map((r) => r.split('=') as [string, string?]);
  const levelOf = (target: string) => rules.filter(([prefix, level]) => level === undefined || target === prefix || target.startsWith(`${prefix}::`))
    .map(([prefix, level]) => (level === undefined ? { length: 0, level: prefix } : { length: prefix.length, level })).sort((a, b) => b.length - a.length)[0]!.level;
  for (const target of ['shioaji::api', 'shioaji::api::api_v1::stream', 'shioaji::api::api_v1::data::kbars', 'shioaji::api::api_v1::portf::positions', 'shioaji::server::http::stream', 'shioaji::server::http::data', 'shioaji::server::maintenance', 'shioaji::datastore::kbar_store']) assert.equal(levelOf(target), 'off', target);
  for (const target of ['shioaji::api::api_v1::auth::token_login', 'shioaji::cli::server', 'shioaji::utils', 'hyper']) assert.equal(levelOf(target), 'warn', target);
});
