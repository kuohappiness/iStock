// F-2、F-6、F-7：真的 istock_finlab.py，配電腦上的 Python 與假的 finlab 套件（不連 FinLab、不用憑證）。
// - 送出來的訊息照規格：一檔一則 bars（缺收盤價的日子不送、開高低量缺的算 skipped）、事件的代號從「代號 名稱」拆出來、最後一則 done。
// - 憑證只從標準輸入進去；套件自己印到標準輸出的東西進標準錯誤，不會變成訊息。
// - 出錯只送種類；當掉、卡住都有結局。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runHelper } from '../src/index.ts';
import type { HelperOutcome } from '../src/index.ts';
import { fakeEnv, helperEnv, readRecord, sampleSpec, SCRIPT, SYSTEM_PYTHON, tempDir } from './support/fake.ts';
import type { FakeSpec } from './support/fake.ts';

const CREDS = { refreshToken: 'fake-refresh-0123456789', sessionId: 'fake-session-0123456789', apiKey: 'fake-apikey-0123456789' }; // leak-ok: 測試用的假值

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

test('補資料：一檔一則 bars、事件、最後 done；缺收盤價的日子不送，開高低量缺的算 skipped', async (t) => {
  const r = await run(t, sampleSpec(), { job: 'sync', credentials: CREDS, cacheDir: 'CACHE', check: true });
  assert.equal(r.outcome.kind, 'done');
  const bars = r.messages.filter((m) => m.type === 'bars');
  assert.deepEqual(bars.map((m) => m.code), ['000011', '000022', '000099']);
  // 還原比值是最早那天的比值除以最後那天的（FinLab 以最早那天為準往後調），浮點數只比到小數 12 位。
  const { check, ...first } = bars[0] as { check: { day: string; ratio: number } };
  assert.deepEqual(first, {
    type: 'bars', code: '000011', days: ['2026-11-02', '2026-11-04', '2026-11-05'], open: [100, 101, 99.5], high: [102, 102, 100], low: [99, 98, 99],
    close: [101, 99, 99.5], volume: [1000, 3000, 4000], turnover: [101000, 297000, 398000],
  });
  assert.equal(check.day, '2026-11-02');
  assert.ok(Math.abs(check.ratio - 99 / 101) < 1e-12);
  assert.deepEqual(bars[1]?.days, ['2026-11-03', '2026-11-04', '2026-11-05']);
  assert.deepEqual(bars[1]?.check, { day: '2026-11-03', ratio: 0.5 });
  const events = r.messages.filter((m) => m.type === 'event').map((m) => [m.code, m.day, m.prevClose, m.referencePrice, m.kind]);
  assert.deepEqual(events, [
    ['000011', '2026-10-01', 90, 90, 'dividend'], ['000011', '2026-11-04', 101, 99, 'dividend'], ['000099', '2026-11-04', 10, 9, 'dividend'],
    ['000011', '2026-09-15', 80, 100, 'capitalReduction'], ['000022', '2026-11-03', 50, 60, 'capitalReduction'],
  ]);
  assert.deepEqual(r.messages.at(-1), { type: 'done', bars: 10, events: 5, derived: 0, skipped: 1, lastDay: '2026-11-05' });
  // 下載的資料放在指定的資料夾；憑證到了套件那邊（從標準輸入進去，子程序自己設成環境變數）。
  assert.equal(r.record.storagePath, 'CACHE');
  assert.deepEqual(r.record.finlabEnv, { FINLAB_REFRESH_TOKEN: CREDS.refreshToken, FINLAB_SESSION_ID: CREDS.sessionId, FINLAB_API_KEY: CREDS.apiKey });
});

test('遞增：價格表從 since 起拿，事件表整張拿、只送 since 以後的；不核對時不拿還原收盤價', async (t) => {
  const r = await run(t, sampleSpec(), { job: 'sync', credentials: CREDS, cacheDir: 'CACHE', since: '2026-11-03' });
  assert.equal(r.outcome.kind, 'done');
  const requests = r.record.requests as [string, string | null][];
  assert.ok(requests.filter(([n]) => n.startsWith('price:')).every(([, start]) => start === '2026-11-03'));
  assert.ok(requests.filter(([n]) => !n.startsWith('price:')).every(([, start]) => start === null));
  assert.ok(!requests.some(([n]) => n === 'etl:adj_close'));
  assert.deepEqual(r.messages.filter((m) => m.type === 'bars').map((m) => (m.days as string[])[0]), ['2026-11-04', '2026-11-03', '2026-11-03']);
  assert.ok(r.messages.every((m) => m.check === undefined));
  assert.deepEqual(r.messages.filter((m) => m.type === 'event').map((m) => m.day), ['2026-11-04', '2026-11-04', '2026-11-03']);
});

test('套件自己印到標準輸出的東西（這裡故意印憑證）不會變成訊息，只算進標準錯誤的位元組數', async (t) => {
  const r = await run(t, sampleSpec({ misbehave: 'leak' }), { job: 'sync', credentials: CREDS, cacheDir: 'CACHE' });
  assert.equal(r.outcome.kind, 'done');
  assert.ok(r.outcome.stderrBytes > 0);
  const all = JSON.stringify(r.messages);
  for (const value of Object.values(CREDS)) assert.ok(!all.includes(value));
});

test('出錯只送種類：額度用完是 quota、連線斷掉是 network（原文帶著憑證，不送）', async (t) => {
  for (const [misbehave, kind] of [['quota', 'quota'], ['network', 'network']] as const) {
    const r = await run(t, sampleSpec({ misbehave }), { job: 'sync', credentials: CREDS, cacheDir: 'CACHE' });
    assert.deepEqual([r.outcome.kind, r.outcome.kind === 'error' ? r.outcome.error : ''], ['error', kind]);
    assert.ok(!JSON.stringify(r.messages).includes(CREDS.apiKey));
  }
});

test('子程序當掉是 crashed，卡住是 timeout（結束它，不等）', async (t) => {
  const crashed = await run(t, sampleSpec({ misbehave: 'crash' }), { job: 'sync', credentials: CREDS, cacheDir: 'CACHE' });
  assert.equal(crashed.outcome.kind, 'crashed');
  const started = Date.now();
  const hung = await run(t, sampleSpec({ misbehave: 'hang' }), { job: 'sync', credentials: CREDS, cacheDir: 'CACHE' }, 1_500);
  assert.equal(hung.outcome.kind, 'timeout');
  assert.ok(Date.now() - started < 15_000);
});

test('沒有憑證的補資料是 other（不是當掉）；不認得的工作也是 other', async (t) => {
  const missing = await run(t, sampleSpec(), { job: 'sync', cacheDir: 'CACHE' });
  assert.deepEqual(missing.outcome.kind === 'error' && missing.outcome.error, 'other');
  const unknown = await run(t, sampleSpec(), { job: 'nope', credentials: CREDS });
  assert.deepEqual(unknown.outcome.kind === 'error' && unknown.outcome.error, 'other');
});

test('登入：先送登入網址，成功後送三樣憑證；家目錄是給的那一個', async (t) => {
  const session = { refresh_token: 'r-token-fake', session_id: 's-id-fake', api_key: 'a-key-fake' }; // leak-ok: 測試用的假值
  const r = await run(t, sampleSpec({ login: { session } }), { job: 'login' });
  assert.deepEqual(r.messages, [
    { type: 'loginUrl', url: 'https://login.example.invalid/cli?s=fake' },
    { type: 'credentials', refreshToken: 'r-token-fake', sessionId: 's-id-fake', apiKey: 'a-key-fake' },
  ]);
  assert.equal(r.record.home, join(r.dir, 'home'));
  const failed = await run(t, sampleSpec({ login: { ok: false } }), { job: 'login' });
  assert.deepEqual(failed.outcome.kind === 'error' && failed.outcome.error, 'auth');
});

test('還原價反推事件：還原價跳了、事件表附近沒有的才補，不寫 kind；事件表附近有的（000011）、倍數一樣的（000022，表上差 34 天）不重複補', async (t) => {
  const spec = sampleSpec();
  // 000099 在事件表裡拿掉，還原價在 11-04 從原始價的一半跳回一樣（像 1 拆 2 的分割）。
  spec.tables['dividend_tse:除權息前收盤價']!.values['000099 不明'] = [null, null];
  spec.tables['dividend_tse:除權息參考價']!.values['000099 不明'] = [null, null];
  spec.tables['etl:adj_close']!.values['000099'] = [null, 5, 5, 10, 10];
  // 000022 的減資表放在 34 天前、倍數和還原價 11-04 跳的一樣（0.5）：日子差得遠，但倍數一樣，當成同一件事。
  spec.tables['capital_reduction_otc:最後交易之收盤價格'] = { days: ['2026-10-01'], columns: ['000022 乙公司'], values: { '000022 乙公司': [50] } };
  spec.tables['capital_reduction_otc:減資恢復買賣開始日參考價格'] = { days: ['2026-10-01'], columns: ['000022 乙公司'], values: { '000022 乙公司': [25] } };
  const r = await run(t, spec, { job: 'sync', credentials: CREDS, cacheDir: 'CACHE', check: true });
  assert.equal(r.outcome.kind, 'done');
  const events = r.messages.filter((m) => m.type === 'event' && m.kind === undefined);
  assert.deepEqual(events, [{ type: 'event', code: '000099', day: '2026-11-04', prevClose: 10, referencePrice: 5 }]);
  const done = r.messages.find((m) => m.type === 'done');
  assert.equal(done?.derived, 1);
  // 不核對（遞增）時不拿還原價，也不反推。
  const again = await run(t, spec, { job: 'sync', credentials: CREDS, cacheDir: 'CACHE', since: '2026-11-03' });
  assert.equal(again.messages.filter((m) => m.type === 'event' && m.kind === undefined).length, 0);
});
