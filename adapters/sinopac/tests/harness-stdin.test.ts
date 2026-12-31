// 下單鎖的密鑰在 Linux 走 FIFO（docs/tasks/linux-host.md 第 4 段）：真的 Linux 版 shioaji 只收 FIFO，Node 的管道在 Linux 是 socket。
// 驗：子程序拿到的真的是 FIFO；密鑰不留在檔、環境變數、參數、log；放不進去時不啟動、照當掉的路再試；沒有人讀也不留東西、不卡住。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHarness } from '../src/adapter.ts';
import { sha256 } from '../src/binary.ts';
import { currentPlatform } from '../src/platform/index.ts';
import type { SinopacPlatform } from '../src/platform/index.ts';
import { createShioajiProcess, harnessBootstrap } from '../src/process.ts';
import type { ShioajiProcessOptions } from '../src/process.ts';

const ENV_DUMP = fileURLToPath(new URL('./support/env-dump.ts', import.meta.url));
const linux = { skip: process.platform === 'linux' ? false : '只在 Linux 跑' };
type Context = { after(fn: () => void | Promise<void>): void };

function folder(t: Context) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-fifo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}

function setup(t: Context, over: Partial<ShioajiProcessOptions> = {}) {
  const dir = folder(t);
  const binaryPath = join(dir, 'shioaji-fake');
  writeFileSync(binaryPath, 'not really a program');
  const logs: string[] = [];
  const due: { ms: number; fn: () => void }[] = [];
  const write = (event: string, fields?: Record<string, unknown>) => { logs.push(JSON.stringify([event, fields])); };
  const proc = createShioajiProcess({
    pin: { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(readFileSync(binaryPath)) },
    binaryPath, workDir: join(dir, 'work'), stateFile: join(dir, 'state.json'), platform: currentPlatform(), today: () => '2026-12-01',
    env: { port: 18123, credentials: { apiKey: 'fake-key', secretKey: 'fake-secret' }, production: false, homeDir: join(dir, 'home'), logDir: join(dir, 'logs'), platformEnv: {} },
    log: { info: write, warn: write }, timers: { setTimeout: (fn, ms) => { due.push({ ms, fn }); return due.length; }, clearTimeout() { due.length = 0; } },
    ...over,
  });
  t.after(() => proc.stop());
  return { dir, proc, logs, due };
}

const openFds = () => readdirSync('/proc/self/fd').length;
/** 資料夾裡（含下層）每個檔的內容接在一起。 */
const everything = (dir: string): string => readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => (e.isFile() ? readFileSync(join(e.parentPath, e.name), 'utf8') : `${e.name}${e.isFIFO() ? '（FIFO）' : ''}`)).join('\n');

test('子程序的標準輸入真的是 FIFO：收到整段就 EOF；密鑰不在檔、環境變數、參數、log，FIFO 的檔名沒有留下，這邊的 fd 都關了', linux, async (t) => {
  let dump = '';
  let used: SpawnOptions | undefined;
  let child: ChildProcess | undefined;
  const { dir, proc, logs } = setup(t, { spawn: (_file, args, options) => { used = options; child = nodeSpawn(process.execPath, [ENV_DUMP, ...args, dump], options); return child; } });
  dump = join(dir, 'dump.json');
  const before = openFds();
  proc.start();
  assert.ok(!existsSync(join(dir, 'stdin.fifo')), '啟動完檔名就不在');
  for (let i = 0; i < 400 && !existsSync(dump); i++) await new Promise((r) => setTimeout(r, 25));
  const seen = JSON.parse(readFileSync(dump, 'utf8')) as { env: Record<string, string>; args: string[]; stdin: string; fifo: boolean };
  assert.equal(seen.fifo, true);
  assert.match(seen.stdin, /^SJAHIPC1[0-9a-f]{64}$/);
  const secret = seen.stdin.slice('SJAHIPC1'.length);
  rmSync(dump);
  assert.ok(!everything(dir).includes(secret), '沒有落地');
  assert.ok(!JSON.stringify([seen.env, seen.args, logs, used]).includes(secret));
  assert.ok((used!.stdio as unknown[]).slice(1).every((v) => v === 'pipe'));
  child!.kill('SIGKILL');
  await new Promise((r) => child!.once('close', r));
  assert.equal(openFds(), before);
});

test('換成 Node 的管道就不是 FIFO：替身認得出來（檢查真的會擋）', linux, () => {
  const run = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(require("node:fs").fstatSync(0).isFIFO()))'], { input: 'x', encoding: 'utf8' });
  assert.equal(run.stdout, 'false');
});

test('沒有人來讀、或讀一半就結束：不等、不留檔、不留 fd，剩下的內容跟著消失', linux, (t) => {
  const dir = folder(t);
  const before = openFds();
  for (const read of [0, 10]) {
    const started = performance.now();
    const stdin = currentPlatform().oneShotStdin!(harnessBootstrap(), dir);
    assert.ok(performance.now() - started < 4_000);
    const run = spawnSync('/bin/sh', ['-c', read ? `head -c ${read}` : 'exit 3'], { stdio: [stdin.fd, 'pipe', 'pipe'], encoding: 'utf8' });
    assert.equal(run.stdout.length, read);
    stdin.close();
  }
  assert.deepEqual([readdirSync(dir), openFds()], [[], before]);
});

test('上次留下的 FIFO、別人放的檔或捷徑都換成自己的，不寫進別的地方', linux, (t) => {
  const dir = folder(t);
  const other = join(folder(t), 'other');
  writeFileSync(other, 'mine');
  const path = join(dir, 'stdin.fifo');
  const places = [() => spawnSync('mkfifo', [path]), () => writeFileSync(path, 'x'), () => symlinkSync(other, path)];
  for (const place of places) {
    place();
    const text = harnessBootstrap();
    const stdin = currentPlatform().oneShotStdin!(text, dir);
    assert.equal(spawnSync('cat', { stdio: [stdin.fd, 'pipe', 'pipe'], encoding: 'utf8' }).stdout, text);
    stdin.close();
    assert.deepEqual(readdirSync(dir), []);
  }
  assert.equal(readFileSync(other, 'utf8'), 'mine');
});

test('FIFO 只有自己讀寫得到，交出去的那一端只能讀', linux, (t) => {
  const dir = folder(t);
  const old = process.umask(0);
  t.after(() => process.umask(old));
  const stdin = currentPlatform().oneShotStdin!('x', dir);
  assert.equal(statSync(`/proc/self/fd/${stdin.fd}`).mode & 0o777, 0o600);
  // 交出去的那一端只能讀，照一般的方式等資料（O_NONBLOCK 會跟著交給子程序）。
  const flags = Number.parseInt(/flags:\s+(\d+)/.exec(readFileSync(`/proc/self/fdinfo/${stdin.fd}`, 'utf8'))![1]!, 8);
  assert.equal(flags & (constants.O_WRONLY | constants.O_RDWR | constants.O_NONBLOCK), constants.O_RDONLY);
  stdin.close();
});

test('放不進去（資料夾不能寫、不見了、換成別的檔）：丟出代碼、不留檔、不留 fd，錯誤裡沒有密鑰', linux, (t) => {
  const base = folder(t);
  const file = join(base, 'file');
  writeFileSync(file, '');
  const before = openFds();
  const locked = join(base, 'locked');
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  // 系統管理員照樣寫得進去，這一種只有一般帳號試得到。
  for (const dir of [join(base, 'none'), file, ...(process.geteuid!() === 0 ? [] : [locked])]) {
    const text = harnessBootstrap();
    assert.throws(() => currentPlatform().oneShotStdin!(text, dir), (error: Error & { code?: string }) => typeof error.code === 'string' && !`${error.message}${error.stack}`.includes(text.slice(8)));
  }
  chmodSync(locked, 0o700);
  assert.equal(openFds(), before);
});

test('一次寫不完的也算放不進去：不留檔、不留 fd', linux, (t) => {
  const dir = folder(t);
  const before = openFds();
  assert.throws(() => currentPlatform().oneShotStdin!('x'.repeat(4_000_000), dir), { code: 'SHORT_WRITE' });
  assert.deepEqual([readdirSync(dir), openFds()], [[], before]);
});

test('下單鎖再問一次：正式模式、鎖著才算鎖著；沒鎖好是沒開；問不到、看不懂、模擬模式都是不知道', async () => {
  const locked = { enabled: true, mode: 'all', bootstrap: 'one_shot_ipc' };
  const ask = (value: unknown, ok = true) => readHarness({ get: async () => (ok ? { ok, value } : { ok, error: { kind: 'network' } }) } as unknown as Parameters<typeof readHarness>[0]);
  assert.equal(await ask({ simulation: false, agent_harness: locked }), 'locked');
  for (const agent_harness of [undefined, null, { ...locked, enabled: false }, { ...locked, mode: 'production' }, { ...locked, bootstrap: null }]) assert.equal(await ask({ simulation: false, agent_harness }), 'unlocked');
  for (const simulation of [true, undefined]) assert.equal(await ask({ simulation, agent_harness: locked }), 'unknown');
  assert.deepEqual([await ask(undefined, false), await ask(null), await ask('x')], ['unknown', 'unknown', 'unknown']);
});

test('放不進去時不啟動 shioaji：記代碼、過一會兒再試、算在今天的次數裡，好了就照常', (t) => {
  let spawned = 0;
  let broken = true;
  let closed = 0;
  const dirs: string[] = [];
  const platform: Pick<SinopacPlatform, 'processInfo' | 'kill' | 'oneShotStdin'> = {
    processInfo: async () => undefined, kill() {},
    oneShotStdin(text, to) { dirs.push(to); if (broken) throw Object.assign(new Error(`/private/path ${text}`), { code: 'ENOSPC' }); return { fd: 77, close: () => { closed++; } }; },
  };
  const stdio: unknown[] = [];
  const { dir, proc, logs, due } = setup(t, {
    platform,
    spawn: (_file, _args, options) => { spawned++; stdio.push(options.stdio); return Object.assign(new EventEmitter(), { pid: 4242, exitCode: null }) as unknown as ChildProcess; },
  });
  proc.start();
  assert.deepEqual(proc.state, { kind: 'restarting', inMs: 5_000, restartsToday: 1, lastExit: { code: null, signal: null, kinds: ['harness'], codes: ['HARNESS_STDIN'] } });
  assert.equal(spawned, 0);
  assert.ok(logs.some((l) => l === '["sinopac.harness-stdin-failed",{"code":"ENOSPC"}]'), logs.join('\n'));
  assert.ok(!logs.join('').includes('SJAHIPC1') && !logs.join('').includes('/private/path'));
  broken = false;
  due.shift()!.fn();
  assert.equal(proc.state.kind, 'running');
  assert.deepEqual([spawned, stdio, closed, dirs], [1, [[77, 'pipe', 'pipe']], 1, [dir, dir]], '放在狀態檔那個資料夾，不在 shioaji 的工作資料夾');
});

test('開不了 shioaji（spawn 丟錯）：給它的那一端照樣關掉', (t) => {
  let closed = 0;
  const { proc } = setup(t, {
    platform: { processInfo: async () => undefined, kill() {}, oneShotStdin: () => ({ fd: 77, close: () => { closed++; } }) },
    spawn: () => { throw new Error('nope'); },
  });
  proc.start();
  assert.deepEqual([proc.state, closed], [{ kind: 'failed', reason: 'spawn' }, 1]);
});

test('Windows 照舊走管道：沒有 oneShotStdin', async () => {
  const { windows } = await import('../src/platform/windows/index.ts');
  assert.equal(windows.oneShotStdin, undefined);
});
