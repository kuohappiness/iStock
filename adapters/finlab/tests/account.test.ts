// F-7 登入的整個流程：createFinlabAccount 配真的 istock_finlab.py、電腦上的 Python 與假的 finlab 套件。
// - 登入網址交回來、三樣憑證存進保管處、暫時的家目錄刪掉；log 沒有憑證。
// - 一次只有一個子程序；伺服器結束時一起結束；裝 Python 丟例外也有結局。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFinlabAccount, FINLAB_SECRETS, finlabPlatform } from '../src/index.ts';
import type { FinlabAccountOptions } from '../src/index.ts';
import { fakeEnv, readRecord, sampleSpec, SCRIPT, SYSTEM_PYTHON, tempDir } from './support/fake.ts';
import type { FakeSpec } from './support/fake.ts';

function setup(t: { after(fn: () => void): void }, options: { spec?: FakeSpec; over?: Partial<FinlabAccountOptions> } = {}) {
  const dir = tempDir(t);
  const root = join(dir, 'finlab');
  const fake = fakeEnv(dir, options.spec ?? sampleSpec());
  const secrets = new Map<string, string>();
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const spawns: string[] = [];
  const account = createFinlabAccount({
    root, script: SCRIPT, platform: finlabPlatform(),
    secret: (name) => secrets.get(name),
    setSecret: async (name, value) => { secrets.set(name, value); },
    log: { info: (event, fields) => { logs.push({ event, ...(fields ? { fields } : {}) }); }, warn: (event, fields) => { logs.push({ event, ...(fields ? { fields } : {}) }); } },
    systemNow: () => 1_000,
    ensureRuntime: async () => ({ ok: true, python: SYSTEM_PYTHON, installed: false }),
    extraEnv: fake.env,
    spawn: (command: string, args: readonly string[], spawnOptions: SpawnOptions): ChildProcess => { spawns.push(command); return spawn(command, args, spawnOptions); },
    ...options.over,
  });
  t.after(() => { void account.stop(); });
  return { root, secrets, logs, spawns, account, fake };
}

test('登入：回登入網址，三樣憑證存進保管處；暫時的家目錄刪掉；之後就有憑證；log 沒有憑證', async (t) => {
  const session = { refresh_token: 'login-refresh-xyz', session_id: 'login-session-xyz', api_key: 'login-apikey-xyz' }; // leak-ok: 測試用的假值
  const s = setup(t, { spec: sampleSpec({ login: { session } }) });
  assert.equal(s.account.status().credentials, false);
  assert.deepEqual(await s.account.loginStart(), { url: 'https://login.example.invalid/cli?s=fake' });
  assert.deepEqual(await s.account.loginWait(), { result: 'ok' });
  assert.equal(s.secrets.get(FINLAB_SECRETS.refreshToken), 'login-refresh-xyz');
  assert.equal(s.secrets.get(FINLAB_SECRETS.sessionId), 'login-session-xyz');
  assert.equal(s.secrets.get(FINLAB_SECRETS.apiKey), 'login-apikey-xyz');
  const home = String(readRecord(s.fake.record).home);
  assert.ok(home.startsWith(join(s.root, 'login-')));
  assert.equal(existsSync(home), false);
  assert.deepEqual(readdirSync(s.root).filter((n) => n.startsWith('login-')), []);
  assert.equal(s.account.status().credentials, true);
  for (const v of Object.values(session)) assert.ok(!JSON.stringify(s.logs).includes(v));

  const failed = setup(t, { spec: sampleSpec({ login: { ok: false } }) });
  assert.deepEqual(await failed.account.loginStart(), { url: 'https://login.example.invalid/cli?s=fake' });
  assert.equal((await failed.account.loginWait()).result, 'auth');
  assert.equal(failed.secrets.size, 0);
});

test('沒開始登入就等是 notStarted；啟動時清掉殘留的登入資料夾', async (t) => {
  const s = setup(t);
  assert.deepEqual(await s.account.loginWait(), { result: 'notStarted' });
  mkdirSync(join(s.root, 'login-123', '.finlab'), { recursive: true });
  writeFileSync(join(s.root, 'login-123', '.finlab', 'left.json'), '{}');
  mkdirSync(join(s.root, 'venv'), { recursive: true });
  s.account.start();
  assert.equal(existsSync(join(s.root, 'login-123')), false);
  assert.equal(existsSync(join(s.root, 'venv')), true);
});

test('登入卡住時：再叫 loginStart 回同一個網址、不另開子程序；伺服器結束時一起結束', async (t) => {
  const s = setup(t, { spec: sampleSpec({ misbehave: 'hang' }) });
  assert.deepEqual(await s.account.loginStart(), { url: 'https://login.example.invalid/cli?s=fake' });
  assert.equal(s.account.status().running, 'login');
  assert.deepEqual(await s.account.loginStart(), { url: 'https://login.example.invalid/cli?s=fake' });
  assert.equal(s.spawns.length, 1);
  const started = Date.now();
  await s.account.stop();
  assert.notEqual((await s.account.loginWait()).result, 'ok');
  assert.ok(Date.now() - started < 10_000);
  await assert.rejects(s.account.loginStart(), /stopped/);
});

test('登入逾時記 timeout', async (t) => {
  const s = setup(t, { spec: sampleSpec({ misbehave: 'hang' }), over: { loginTimeoutMs: 1_000 } });
  await s.account.loginStart();
  assert.deepEqual(await s.account.loginWait(), { result: 'timeout' });
  assert.equal(s.account.status().running, undefined);
});

test('裝 Python 時丟出例外：登入不會一直等、也沒有沒人接的拒絕', async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  const s = setup(t, { over: { ensureRuntime: async () => { throw new Error('EBUSY'); } } });
  await assert.rejects(s.account.loginStart(), /runtime-other/);
  assert.deepEqual(await s.account.loginWait(), { result: 'runtime-other' });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(unhandled, []);
  assert.equal(s.spawns.length, 0);
});
