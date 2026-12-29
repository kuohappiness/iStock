// Linux 部署准不准用真的券商金鑰（docs/tasks/linux-host.md 第 4 段；platform/linux/key-gate.ts）：平常不准，只有主機的終端機打得開，
// 看不懂的都當成不准；存金鑰在伺服器那一端擋。只在 Linux 跑。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContainerDeployment, currentPlatform } from '../src/platform/index.ts';
import type { KeyGateState } from '../src/platform/index.ts';
import { allowKeyTrial, closeKeyGate, createKeyGate, KEY_GATE_FILE, passKeyTrial, readKeyGate, TRIAL_MS } from '../src/platform/linux/key-gate.ts';
import { layoutArgs } from '../src/platform/linux/manager/layout.ts';
import { keyRefusal } from '../src/server.ts';
import { tempDir } from './harness.ts';
import { connectTestAdmin, startServer } from './server-harness.ts';

const only = { skip: currentPlatform().name === 'linux' ? false : '只在 Linux 跑' };
const NOW = Date.parse('2026-12-30T17:00:00+08:00');
const CLI = fileURLToPath(new URL('../src/platform/linux/manager/cli.ts', import.meta.url));

test('平常不准；准許驗一次 60 分鐘，過了自己變回不准；驗過才是准許，之後不會過期；關上就回到不准', only, (t) => {
  const dir = tempDir(t);
  const at = (minutes: number) => readKeyGate(dir, NOW + minutes * 60_000);
  assert.deepEqual(at(0), { kind: 'closed' });
  assert.equal(passKeyTrial(dir, NOW), false, '沒准許過就不會變成准許');
  assert.deepEqual(at(0), { kind: 'closed' });
  assert.deepEqual(allowKeyTrial(dir, NOW), { kind: 'trial', until: NOW + 60 * 60_000 });
  assert.equal(TRIAL_MS, 60 * 60_000);
  assert.equal(fs.statSync(join(dir, KEY_GATE_FILE)).mode & 0o777, 0o600);
  assert.equal(at(59.9).kind, 'trial');
  assert.deepEqual(at(60), { kind: 'closed' });
  assert.equal(passKeyTrial(dir, NOW + 60 * 60_000), false, '過了時間才驗過不算');
  assert.equal(at(60).kind, 'closed');
  allowKeyTrial(dir, NOW + 90 * 60_000);
  assert.equal(passKeyTrial(dir, NOW + 91 * 60_000), true);
  assert.deepEqual([at(91), at(60 * 24 * 400)], [{ kind: 'open' }, { kind: 'open' }]);
  allowKeyTrial(dir, NOW + 92 * 60_000);
  assert.equal(at(92).kind, 'open', '驗過的不會被改回驗一次');
  closeKeyGate(dir);
  closeKeyGate(dir);
  assert.deepEqual([at(92), fs.readdirSync(dir)], [{ kind: 'closed' }, []]);
});

test('上次寫到一半留下的暫存檔、umask 都不影響打開', only, (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(join(dir, `${KEY_GATE_FILE}.tmp`), 'x');
  const old = process.umask(0o777);
  try { allowKeyTrial(dir, NOW); } finally { process.umask(old); }
  assert.deepEqual([readKeyGate(dir, NOW).kind, fs.readdirSync(dir)], ['trial', [KEY_GATE_FILE]]);
});

test('看不懂、權限不對、不是一般的檔、時間在未來：都當成不准，不會卡住', only, (t) => {
  const dir = tempDir(t);
  const file = join(dir, KEY_GATE_FILE);
  const put = (text: string, mode = 0o600) => { fs.rmSync(file, { force: true, recursive: true }); fs.writeFileSync(file, text); fs.chmodSync(file, mode); return readKeyGate(dir, NOW).kind; };
  const good = `{"v":1,"state":"open","since":${NOW}}`;
  assert.equal(put(good), 'open', '對照：這樣寫是准許');
  const bad = ['', '{}', 'open', '{"v":1,"state":"open"}', `{"v":2,"state":"open","since":${NOW}}`, `{"v":1,"state":"OPEN","since":${NOW}}`, `${good}\n`, `${good}${' '.repeat(300)}`, `{"v":1,"state":"open","since":"${NOW}"}`, `{"v":1,"state":"open","since":${NOW + 61_000}}`, `{"v":1,"state":"trial","since":${NOW + 61_000}}`];
  assert.deepEqual(bad.map((text) => put(text)), bad.map(() => 'closed'));
  assert.deepEqual([0o644, 0o640, 0o666, 0o700].map((mode) => put(good, mode)), ['closed', 'closed', 'closed', 'closed']);
  put(good);
  fs.renameSync(file, join(dir, 'real'));
  fs.symlinkSync(join(dir, 'real'), file);
  assert.equal(readKeyGate(dir, NOW).kind, 'closed', '捷徑');
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(readKeyGate(dir, NOW).kind, 'closed', '資料夾');
  fs.rmdirSync(file);
  spawnSync('mkfifo', ['-m', '600', file]);
  assert.equal(readKeyGate(dir, NOW).kind, 'closed', '具名管道不會讓讀的人一直等');
  assert.equal(readKeyGate(join(dir, 'none'), NOW).kind, 'closed');
  if (process.geteuid!() === 0) {
    put(good);
    fs.chownSync(file, 12345, 12345);
    assert.equal(readKeyGate(dir, NOW).kind, 'closed', '別人的檔');
  }
});

test('驗過的那一刻有人關上：關了就是關著；過期的清掉，時鐘往回調也不會又准', only, (t) => {
  const dir = tempDir(t);
  allowKeyTrial(dir);
  const real = fs.fsyncSync;
  let closed = 0;
  t.mock.method(fs, 'fsyncSync', (fd: number) => { if (!closed++) closeKeyGate(dir); real(fd); });
  syncBuiltinESMExports();
  try { assert.equal(createKeyGate(dir).pass(), false); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.deepEqual([readKeyGate(dir).kind, fs.readdirSync(dir)], ['closed', []]);

  const started = Date.now() - TRIAL_MS - 1_000;
  allowKeyTrial(dir, started);
  assert.equal(readKeyGate(dir, started + 1).kind, 'trial', '對照：只是讀不會清掉');
  assert.equal(createKeyGate(dir).state().kind, 'closed');
  assert.equal(readKeyGate(dir, started + 1).kind, 'closed');

  // 時鐘快了的時候准許的：校正之後是不准，走到那一天也不會自己打開。驗過的（open）留著，時鐘校正好就照舊。
  const later = Date.now() + 10 * 86_400_000;
  allowKeyTrial(dir, later);
  assert.equal(createKeyGate(dir).state().kind, 'closed');
  assert.equal(readKeyGate(dir, later).kind, 'closed');
  allowKeyTrial(dir, later);
  passKeyTrial(dir, later);
  assert.equal(createKeyGate(dir).state().kind, 'closed');
  assert.equal(readKeyGate(dir, later).kind, 'open');
});

test('因為下單鎖沒開關上的：留著原因到下次准許；記不下來也照樣關上', only, (t) => {
  const dir = tempDir(t);
  const gate = createKeyGate(dir);
  allowKeyTrial(dir);
  gate.close(true);
  assert.deepEqual([gate.state(), gate.pass(), createKeyGate(dir).state()], [{ kind: 'closed', unlocked: true }, false, { kind: 'closed', unlocked: true }]);
  allowKeyTrial(dir);
  assert.equal(gate.state().kind, 'trial');
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('ENOSPC'); });
  syncBuiltinESMExports();
  try { gate.close(true); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.deepEqual(gate.state(), { kind: 'closed' });
});

test('給伺服器的那一份打不開它；檔刪不掉時這次啟動之內照樣算關上了', only, (t) => {
  const dir = tempDir(t);
  const gate = createKeyGate(dir);
  assert.deepEqual(Object.keys(gate).sort(), ['close', 'pass', 'state'], '沒有打開的動作');
  assert.deepEqual([gate.pass(), gate.state()], [false, { kind: 'closed' }]);
  allowKeyTrial(dir);
  assert.equal(gate.state().kind, 'trial');
  assert.deepEqual([gate.pass(), gate.state()], [true, { kind: 'open' }]);
  gate.close();
  assert.equal(gate.state().kind, 'closed');
  const stuck = tempDir(t);
  const other = createKeyGate(stuck);
  allowKeyTrial(stuck);
  t.mock.method(fs, 'rmSync', () => { throw new Error('EROFS'); });
  syncBuiltinESMExports();
  try { other.close(true); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(readKeyGate(stuck).kind, 'trial', '檔還在');
  assert.deepEqual([other.state(), other.pass(), readKeyGate(stuck).kind], [{ kind: 'closed', unlocked: true }, false, 'trial']);
});

test('存金鑰：沒准許時券商的都不收；准許驗一次只收看盤的；驗過都收。別家的、沒有這個閘的照舊', () => {
  const trial: KeyGateState = { kind: 'trial', until: 1 };
  const refused = (state: KeyGateState | undefined) => ['sinopac.api-key', 'sinopac.secret-key', 'sinopac-accounting.api-key', 'sinopac-accounting.secret-key', 'sinopac-accounts.a', 'SINOPAC.api-key', 'finlab.token'].map((name) => keyRefusal(state, name) !== undefined);
  assert.deepEqual(refused({ kind: 'closed' }), [true, true, true, true, true, true, false]);
  assert.deepEqual(refused(trial), [false, false, true, true, true, true, false]);
  for (const state of [undefined, { kind: 'open' } as const]) assert.deepEqual(refused(state), refused(state).map(() => false));
  assert.match(keyRefusal({ kind: 'closed' }, 'sinopac.api-key')!, /keys allow/);
  assert.match(keyRefusal({ kind: 'closed', unlocked: true }, 'sinopac.api-key')!, /下單鎖沒開.*作廢.*不要再准許/);
});

function places(t: TestContext) {
  const make = (mode: number) => { const dir = tempDir(t); fs.chmodSync(dir, mode); return dir; };
  return { dataDir: make(0o700), keyDir: make(0o700), socketDir: make(0o750), serveStatusDir: make(0o755) };
}

test('Linux 部署真的接上：set-secret 在伺服器那一端擋，保管處裡沒有多東西；准許之後存得進去', only, async (t) => {
  const p = places(t);
  const { platform, deviceSocket } = createContainerDeployment(p);
  const s = await startServer(t, { dir: p.dataDir, realSource: true, platform: { createVault: platform.createVault, vaultFile: platform.vaultFile, queryServe: async () => ({ kind: 'missing' }), keyGate: platform.keyGate! }, server: { deviceSocket, vault: 'platform' } });
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  const save = (name: string) => admin.call('set-secret', { name, value: 'fake-value-for-gate' });
  await assert.rejects(save('sinopac.api-key'), /還沒准許存券商的金鑰/);
  assert.equal(s.vault.get('sinopac.api-key'), undefined);
  allowKeyTrial(p.dataDir);
  assert.deepEqual(await save('sinopac.api-key'), { saved: true });
  await assert.rejects(save('sinopac-accounting.api-key'), /下單鎖還沒驗過/);
  passKeyTrial(p.dataDir);
  assert.deepEqual(await save('sinopac-accounting.api-key'), { saved: true });
});

test('保管處的三個權限：資料夾 0700、鑰匙檔 0600，不見了、放寬了都不過', only, async (t) => {
  const p = places(t);
  const { platform } = createContainerDeployment(p);
  const rows = () => platform.vaultChecks!().map((c) => c.ok);
  assert.deepEqual(rows(), [false, true, false], '還沒建');
  assert.match(platform.outsideLog!, /^沒掃完：容器的記錄/);
  await platform.createVault(platform.vaultFile(p.dataDir), { info() {}, warn() {} }).load();
  assert.deepEqual(rows(), [true, true, true]);
  const paths: [string, number, number][] = [[join(p.dataDir, 'vault'), 0o750, 0o700], [p.keyDir, 0o755, 0o700], [join(p.keyDir, 'vault.key'), 0o640, 0o600]];
  for (const [i, [path, loose, right]] of paths.entries()) {
    fs.chmodSync(path, loose);
    assert.deepEqual(rows(), [0, 1, 2].map((n) => n !== i), String(i));
    fs.chmodSync(path, right);
  }
  if (process.geteuid!() === 0) {
    fs.chownSync(p.keyDir, 12345, 12345);
    assert.deepEqual(rows(), [true, false, true]);
  }
  for (const c of platform.vaultChecks!()) assert.ok(!c.detail.includes(p.keyDir) && !c.detail.includes(p.dataDir), '不印路徑');
});

test('./istock keys：看得到現在是哪一種、關得上；allow 不在終端機裡就拒絕，不會打開', only, (t) => {
  const p = places(t);
  const args = layoutArgs({ app: p.dataDir, data: p.dataDir, keys: p.keyDir, sockets: p.socketDir, serveStatus: p.serveStatusDir, ask: p.dataDir, build: p.dataDir, version: 'a'.repeat(40) });
  const keys = (...rest: string[]) => { const run = spawnSync(process.execPath, [CLI, ...args, '--', 'keys', ...rest], { encoding: 'utf8', input: 'allow\n' }); return [run.status, run.stdout + run.stderr] as const; };
  assert.match(keys()[1], /不准用/);
  const [code, text] = keys('allow');
  assert.deepEqual([code, readKeyGate(p.dataDir).kind], [1, 'closed']);
  assert.match(text, /自己輸入確認/);
  allowKeyTrial(p.dataDir);
  assert.match(keys()[1], /准許驗一次，到 \d\d:\d\d 為止/);
  passKeyTrial(p.dataDir);
  assert.match(keys()[1], /驗過了/);
  assert.match(keys('close')[1], /不准用/);
  assert.equal(readKeyGate(p.dataDir).kind, 'closed');
  createKeyGate(p.dataDir).close(true);
  for (const text of [keys()[1], keys('close')[1], keys()[1]]) assert.match(text, /不准用。上次看到下單鎖沒開.*作廢/);
  assert.equal(keys('open')[0], 2);
  assert.equal(keys('allow', '--yes')[0], 2);
  // 真的終端機：打錯不開，打對才開。
  const typed = (answer: string) => spawnSync('script', ['-qec', [process.execPath, CLI, ...args, '--', 'keys', 'allow'].join(' '), '/dev/null'], { encoding: 'utf8', input: `${answer}\n`, timeout: 20_000 }).stdout;
  if (spawnSync('script', ['--version']).status !== 0) return;
  assert.match(typed('yes'), /上次看到下單鎖沒開[\s\S]*沒有改/);
  assert.equal(readKeyGate(p.dataDir).kind, 'closed');
  assert.match(typed('allow'), /只勾了行情[\s\S]*check-source/);
  assert.equal(readKeyGate(p.dataDir).kind, 'trial');
});
