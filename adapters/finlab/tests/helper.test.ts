// F-6、F-7：真的 istock_finlab.py，配電腦上的 Python 與假的 finlab 套件（不連 FinLab、不用憑證）。
// - 登入：先送登入網址，成功後送三樣憑證。
// - 套件自己印到標準輸出的東西進標準錯誤，不會變成訊息。
// - 出錯只送種類；當掉、卡住都有結局。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runHelper } from '../src/index.ts';
import type { HelperOutcome } from '../src/index.ts';
import { fakeEnv, helperEnv, readRecord, sampleSpec, SCRIPT, SYSTEM_PYTHON, tempDir } from './support/fake.ts';
import type { FakeSpec } from './support/fake.ts';

const LEAKED = 'leaked-fake-credential-0123456789'; // leak-ok: 假套件故意印出來的假值
const SESSION = { refresh_token: 'r-token-fake', session_id: 's-id-fake', api_key: 'a-key-fake' }; // leak-ok: 測試用的假值

async function run(t: { after(fn: () => void): void }, spec: FakeSpec, input: Record<string, unknown>, timeoutMs = 20_000) {
  const dir = tempDir(t);
  const fake = fakeEnv(dir, spec);
  const messages: Record<string, unknown>[] = [];
  const outcome: HelperOutcome = await runHelper({
    python: SYSTEM_PYTHON, script: SCRIPT, env: helperEnv(join(dir, 'home'), fake.env), input, timeoutMs,
    onMessage: (m) => { messages.push(m); },
  });
  return { outcome, messages, record: readRecord(fake.record), dir };
}

test('登入：先送登入網址，成功後送三樣憑證；家目錄是給的那一個；登入失敗是 auth、少一樣憑證是 package', async (t) => {
  const r = await run(t, sampleSpec({ login: { session: SESSION } }), { job: 'login' });
  assert.deepEqual(r.messages, [
    { type: 'loginUrl', url: 'https://login.example.invalid/cli?s=fake' },
    { type: 'credentials', refreshToken: 'r-token-fake', sessionId: 's-id-fake', apiKey: 'a-key-fake' },
  ]);
  assert.equal(r.record.home, join(r.dir, 'home'));
  const failed = await run(t, sampleSpec({ login: { ok: false } }), { job: 'login' });
  assert.deepEqual(failed.outcome.kind === 'error' && failed.outcome.error, 'auth');
  const noKey = await run(t, sampleSpec({ login: { session: { refresh_token: 'r', session_id: 's' } } }), { job: 'login' });
  assert.deepEqual(noKey.outcome.kind === 'error' && noKey.outcome.error, 'package');
});

test('套件自己印到標準輸出的東西（這裡故意印憑證）不會變成訊息，只算進標準錯誤的位元組數', async (t) => {
  const r = await run(t, sampleSpec({ misbehave: 'leak', login: { session: SESSION } }), { job: 'login' });
  assert.deepEqual(r.messages.map((m) => m.type), ['loginUrl', 'credentials']);
  assert.ok(r.outcome.stderrBytes > 0);
  assert.ok(!JSON.stringify(r.messages).includes(LEAKED));
});

test('出錯只送種類：額度用完是 quota、連線斷掉是 network（原文帶著憑證，不送）', async (t) => {
  for (const [misbehave, kind] of [['quota', 'quota'], ['network', 'network']] as const) {
    const r = await run(t, sampleSpec({ misbehave }), { job: 'login' });
    assert.deepEqual([r.outcome.kind, r.outcome.kind === 'error' ? r.outcome.error : ''], ['error', kind]);
    assert.ok(!JSON.stringify(r.messages).includes(LEAKED));
  }
});

test('子程序當掉是 crashed，卡住是 timeout（結束它，不等）', async (t) => {
  const crashed = await run(t, sampleSpec({ misbehave: 'crash' }), { job: 'login' });
  assert.equal(crashed.outcome.kind, 'crashed');
  const started = Date.now();
  const hung = await run(t, sampleSpec({ misbehave: 'hang' }), { job: 'login' }, 1_500);
  assert.equal(hung.outcome.kind, 'timeout');
  assert.ok(Date.now() - started < 15_000);
});

test('不認得的工作是 other（不是當掉）；以前的補資料（sync）也是', async (t) => {
  for (const job of ['nope', 'sync']) {
    const r = await run(t, sampleSpec(), { job });
    assert.deepEqual(r.outcome.kind === 'error' && r.outcome.error, 'other');
  }
});
