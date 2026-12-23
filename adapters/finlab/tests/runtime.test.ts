// F-1：鎖定版本的 uv 與 Python 執行環境。用自編的小 wheel 與假的「跑指令」測，不下載、不裝真的。
// - uv 的 wheel 或程式的雜湊對不上、wheel 裡沒有、下載失敗：拒絕使用，資料夾裡不留東西；被換掉的那一支重新下載。
// - 裝好寫記號檔，下次不重裝；鎖檔變了就重裝；哪一步失敗回哪一步，記號檔不寫。
// - 裝的時候的環境變數是我們列的（不讀 uv 的設定檔、只用 uv 自己裝的 Python、快取在 finlab/ 底下）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pbkdf2 } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { ensureRuntime, ensureUv, finlabLinux, finlabWindows, runCommand, runtimePaths, sha256, UV_PINS, verifyUv } from '../src/index.ts';
import type { FinlabPlatform, RunCommand, UvPin } from '../src/index.ts';
import { helperEnv, SYSTEM_PYTHON, tempDir } from './support/fake.ts';
import { makeZip } from './support/zip.ts';

const PROGRAM = new TextEncoder().encode('fake uv program '.repeat(100));
const WHEEL = makeZip({ 'uv.dist-info/METADATA': new TextEncoder().encode('Name: uv'), 'uv.data/scripts/uv': PROGRAM });
const pin = (over: Partial<UvPin> = {}): UvPin => ({
  url: 'https://example.invalid/uv.whl', wheelSha256: sha256(WHEEL), member: 'uv.data/scripts/uv', binarySha256: sha256(PROGRAM), fileName: 'uv', ...over,
});
/** 這台電腦的平台，只把 uv 的鎖定換成自編的那一個。 */
const platform: FinlabPlatform = { ...(process.platform === 'win32' ? finlabWindows : finlabLinux) };

test('鎖定的 uv：兩個平台都有 https 的網址、64 位的雜湊，程式的檔名和 wheel 裡的一樣', () => {
  for (const p of Object.values(UV_PINS)) {
    assert.match(p.url, /^https:\/\/files\.pythonhosted\.org\/.+\.whl$/);
    assert.match(p.wheelSha256, /^[0-9a-f]{64}$/);
    assert.match(p.binarySha256, /^[0-9a-f]{64}$/);
    assert.ok(p.member.endsWith(`/${p.fileName}`));
  }
});

test('uv：雜湊都對就下載一次、放進資料夾；第二次直接用', async (t) => {
  const dir = tempDir(t);
  let downloads = 0;
  const download = async () => { downloads++; return WHEEL; };
  assert.deepEqual(await ensureUv({ pin: pin(), dir, platform, download }), { ok: true, path: join(dir, 'uv') });
  assert.equal((await ensureUv({ pin: pin(), dir, platform, download })).ok, true);
  assert.equal(downloads, 1);
});

test('uv：wheel 或程式的雜湊對不上、wheel 裡沒有、下載失敗：拒絕使用，資料夾裡不留東西', async (t) => {
  const cases: [Partial<UvPin>, string, () => Promise<Uint8Array>][] = [
    [{ wheelSha256: '0'.repeat(64) }, 'wheelHash', async () => WHEEL],
    [{ binarySha256: '0'.repeat(64) }, 'binaryHash', async () => WHEEL],
    [{ member: 'uv.data/scripts/other' }, 'notInWheel', async () => WHEEL],
    [{}, 'download', async () => { throw new Error('offline'); }],
  ];
  for (const [over, reason, download] of cases) {
    const dir = tempDir(t);
    assert.deepEqual(await ensureUv({ pin: pin(over), dir, platform, download }), { ok: false, reason });
    assert.equal(existsSync(join(dir, 'uv')), false, reason);
    assert.equal(existsSync(join(dir, 'uv.download')), false, reason);
  }
});

test('uv：資料夾裡那一支被換掉就不用它，重新下載對的那一支', async (t) => {
  const dir = tempDir(t);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'uv'), 'tampered');
  assert.equal(await verifyUv(join(dir, 'uv'), pin()), false);
  assert.equal((await ensureUv({ pin: pin(), dir, platform, download: async () => WHEEL })).ok, true);
  assert.equal(await verifyUv(join(dir, 'uv'), pin()), true);
});

/** 假的「跑指令」：記下指令與環境變數；venv 那一步做出 python 那個檔。fail 是要失敗的那一步。 */
function fakeRun(fail?: string) {
  const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
  const run: RunCommand = async (_command, args, env) => {
    calls.push({ args, env });
    if (args[0] === fail || (args[0] === 'pip' && fail === 'packages')) return 1;
    if (args[0] === 'venv') {
      const python = platform.venvPython(args[1] as string);
      mkdirSync(dirname(python), { recursive: true });
      writeFileSync(python, '');
    }
    return 0;
  };
  return { calls, run };
}

const runtime = (root: string, lockFile: string, run: RunCommand) => ensureRuntime({ root, lockFile, platform, run, uvPin: pin(), download: async () => WHEEL });

test('執行環境：uv 的雜湊對不上就不裝（預設用 UV_PINS 的鎖定，自編的 wheel 對不上）', async (t) => {
  const root = tempDir(t);
  const lockFile = join(root, 'requirements.lock');
  writeFileSync(lockFile, 'finlab==2.3.12 --hash=sha256:aaaa\n');
  const run = fakeRun();
  assert.deepEqual(await ensureRuntime({ root, lockFile, platform, run: run.run, download: async () => WHEEL }), { ok: false, reason: 'wheelHash' });
  assert.equal(run.calls.length, 0);
});

test('執行環境：照順序跑三步、環境變數是列好的；記號檔對得上就不重裝；鎖檔變了重裝；失敗的那一步回那一步', async (t) => {
  const root = tempDir(t);
  const lockFile = join(root, 'requirements.lock');
  writeFileSync(lockFile, 'finlab==2.3.12 --hash=sha256:aaaa\n');
  const first = fakeRun();
  const r1 = await runtime(root, lockFile, first.run);
  assert.deepEqual(r1, { ok: true, python: platform.venvPython(runtimePaths(root).venv), installed: true });
  assert.deepEqual(first.calls.map((c) => c.args[0]), ['python', 'venv', 'pip']);
  assert.deepEqual(first.calls[2]?.args.slice(0, 3), ['pip', 'sync', '--require-hashes']);
  assert.equal(first.calls[2]?.args.at(-1), lockFile);
  for (const c of first.calls) {
    assert.equal(c.env.UV_NO_CONFIG, '1');
    assert.equal(c.env.UV_PYTHON_PREFERENCE, 'only-managed');
    assert.equal(c.env.UV_CACHE_DIR, runtimePaths(root).uvCache);
    assert.equal(c.env.UV_PYTHON_INSTALL_DIR, runtimePaths(root).pythonDir);
  }
  assert.match(readFileSync(runtimePaths(root).stamp, 'utf8'), /^uv 0\.13\.9\npython 3\.12\nlock [0-9a-f]{64}\n$/);

  const second = fakeRun();
  assert.deepEqual(await runtime(root, lockFile, second.run), { ...r1, installed: false });
  assert.equal(second.calls.length, 0);

  writeFileSync(lockFile, 'finlab==2.3.13 --hash=sha256:bbbb\n');
  const third = fakeRun();
  assert.deepEqual(await runtime(root, lockFile, third.run), r1);
  assert.equal(third.calls.length, 3);

  for (const step of ['python', 'venv', 'packages'] as const) {
    writeFileSync(lockFile, `changed for ${step}\n`);
    assert.deepEqual(await runtime(root, lockFile, fakeRun(step).run), { ok: false, reason: step });
    assert.equal(existsSync(runtimePaths(root).stamp), false, step);
  }
});

test('跑指令：回結束代碼、輸出寫進檔；被取消（伺服器結束、逾時走同一條路）就結束它、回 -1（審查第 5 條）', async (t) => {
  const dir = tempDir(t);
  const output = join(dir, 'out.txt');
  const env = helperEnv(join(dir, 'home'), {});
  assert.equal(await runCommand(SYSTEM_PYTHON, ['-c', 'import sys; print("hello"); sys.exit(3)'], env, output), 3);
  assert.match(readFileSync(output, 'utf8'), /hello/);
  const controller = new AbortController();
  const started = Date.now();
  const pending = runCommand(SYSTEM_PYTHON, ['-c', 'import time; time.sleep(60)'], env, output, controller.signal);
  setTimeout(() => controller.abort(), 200);
  assert.equal(await pending, -1);
  assert.ok(Date.now() - started < 10_000);
  assert.equal(await runCommand(SYSTEM_PYTHON, ['-c', 'pass'], env, output, controller.signal), -1, '已經取消的不再啟動');
});

const MEGABYTE = 1024 * 1024;
/** 印 1 MB（比管線的緩衝大得多）再以 3 結束的 Python。 */
const PRINT_MEGABYTE = ['-c', `import sys; sys.stdout.write("x" * ${MEGABYTE}); sys.stdout.flush(); sys.exit(3)`];

test('跑指令：回來時輸出檔已經寫完：寫檔比指令慢也等；1 MB 一個位元組都不少', async (t) => {
  const dir = tempDir(t);
  const env = helperEnv(join(dir, 'home'), {});
  // 先占滿 Node 寫檔用的執行緒（預設 4 條）約一秒，指令一定比寫檔先結束；不占的話，沒等寫完就回也多半碰巧讀得到。
  const busy = Array.from({ length: 8 }, () => promisify(pbkdf2)('x', 'x', 1_000_000, 64, 'sha512'));
  const small = join(dir, 'small.txt');
  assert.equal(await runCommand(SYSTEM_PYTHON, ['-c', 'print("hello", end="")'], env, small), 0);
  assert.equal(readFileSync(small, 'utf8'), 'hello');
  await Promise.all(busy);
  const large = join(dir, 'large.txt');
  assert.equal(await runCommand(SYSTEM_PYTHON, PRINT_MEGABYTE, env, large), 3);
  assert.equal(statSync(large).size, MEGABYTE);
});

test('跑指令：輸出檔開不了，照樣跑完、回指令的結束代碼（印很多也不會卡住）', { timeout: 10_000 }, async (t) => {
  const dir = tempDir(t);
  assert.equal(await runCommand(SYSTEM_PYTHON, PRINT_MEGABYTE, helperEnv(join(dir, 'home'), {}), join(dir, 'missing', 'out.txt')), 3);
});

test('跑指令：指令不存在回 -1，輸出檔開得了、開不了都會結束', { timeout: 10_000 }, async (t) => {
  const dir = tempDir(t);
  const env = helperEnv(join(dir, 'home'), {});
  const command = join(dir, 'no-such-command');
  assert.equal(await runCommand(command, [], env, join(dir, 'out.txt')), -1);
  assert.equal(await runCommand(command, [], env, join(dir, 'missing', 'out.txt')), -1);
});

test('跑指令：印到一半被取消，不等子程序、回 -1，晚到的輸出不會讓程式當掉', { timeout: 10_000 }, async (t) => {
  const dir = tempDir(t);
  const output = join(dir, 'out.txt');
  const controller = new AbortController();
  const endless = 'import sys\nwhile True: sys.stdout.write("x" * 65536)';
  const pending = runCommand(SYSTEM_PYTHON, ['-c', endless], helperEnv(join(dir, 'home'), {}), output, controller.signal);
  while (!existsSync(output) || statSync(output).size === 0) await new Promise((r) => { setTimeout(r, 10); });
  controller.abort();
  assert.equal(await pending, -1);
  const size = statSync(output).size;
  await new Promise((r) => { setTimeout(r, 300); });
  assert.equal(statSync(output).size, size, '回來之後檔案不再變大');
});
