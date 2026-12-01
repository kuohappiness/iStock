// 第 5 段網頁 App 用到的伺服器路徑（docs/tasks/skeleton.md 5b、5c）：除權息、推播的公鑰與測試通知、效能紀錄的上傳與 istock-admin perf，
// 以及模擬行情的時鐘控制（e2e 用）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PERF_FORMAT } from '@istock/model';
import type { PerfReport } from '@istock/model';
import { connectAdmin } from '../src/admin/client.ts';
import { PUSH_TEST_DELAY_MS } from '../src/server.ts';
import { request, startServer } from './server-harness.ts';
import type { TestServer } from './server-harness.ts';

const json = (s: TestServer, cookie: string, path: string, method = 'GET', body?: unknown) =>
  request(s.port, { method, path, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });

const report = (n: number): PerfReport => ({
  format: PERF_FORMAT, type: 'istock.perf', frameMs: 16.7, frames: { spanMs: 10_000, dropped: 3, longestMs: 50, longTasks: null },
  switches: Array.from({ length: n }, (_, i) => ({
    condition: { source: i % 2 ? 'memory' : 'network', interval: '1d', adjusted: false, fromBackground: false, cellular: false, auto: true, rttMs: 20 },
    input: 'auto', repeat: false, priceMs: 5 + i, dataAgeMs: 100, chart1Ms: 20 + i, chart2Ms: 30 + i, interrupted: false,
  })),
});

test('5-22 除權息：要鑰匙；一檔的除權息照日期排好；代碼不對是 400', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const action = { type: 'corporateAction' as const, v: 0 as const, instrument: 'SIM:A001', source: 'core', ts: 1, tradingDay: '2026-08-27', prevClose: 52800, referencePrice: 50800 };
  await s.storage.saveCorporateActions([action, { ...action, tradingDay: '2025-09-03', prevClose: 50800, referencePrice: 46250 }]);
  const res = await json(s, cookie, '/api/actions?instrument=SIM:A001');
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body.toString()) as { actions: { tradingDay: string; referencePrice: number }[] };
  assert.deepEqual(body.actions.map((a) => [a.tradingDay, a.referencePrice]), [['2025-09-03', 46250], ['2026-08-27', 50800]]);
  assert.deepEqual(JSON.parse((await json(s, cookie, '/api/actions?instrument=SIM:A002')).body.toString()), { actions: [] });
  for (const bad of ['/api/actions', '/api/actions?instrument=', '/api/actions?instrument=..%2Fx']) assert.equal((await json(s, cookie, bad)).status, 400, bad);
});

test('5-18 推播的公鑰：有金鑰時給 base64url 的 65 個位元組（未壓縮的 P-256 公鑰）', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const key = JSON.parse((await json(s, cookie, '/api/push/key')).body.toString()) as { enabled: boolean; publicKey: string };
  assert.equal(key.enabled, true);
  const raw = Buffer.from(key.publicKey, 'base64url');
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 4);
});

test('5c 測試通知：10 秒後排進推播，排著的那一則送出前同一台不再排；撤銷之後取消', async (t) => {
  const s = await startServer(t);
  const { cookie, deviceId } = await s.pair();
  const jobs: { deviceId: string; payload: Uint8Array }[] = [];
  const enqueue = s.push.enqueue.bind(s.push);
  s.push.enqueue = (list) => { jobs.push(...list); enqueue(list); };
  const first = JSON.parse((await json(s, cookie, '/api/push/test', 'POST', '')).body.toString());
  assert.deepEqual(first, { ok: true });
  assert.deepEqual(JSON.parse((await json(s, cookie, '/api/push/test', 'POST', '')).body.toString()), { ok: false }, '排著的還沒送');
  await s.advance(PUSH_TEST_DELAY_MS - 1000);
  assert.equal(jobs.length, 0);
  await s.advance(1000);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.deviceId, deviceId);
  assert.deepEqual(JSON.parse(Buffer.from(jobs[0]!.payload).toString()), { title: 'iStock', body: '這是一則測試通知。' });
  // 再排一則，撤銷那台：時間到了也不排。
  assert.deepEqual(JSON.parse((await json(s, cookie, '/api/push/test', 'POST', '')).body.toString()), { ok: true });
  await s.devices.revoke(deviceId);
  await s.advance(PUSH_TEST_DELAY_MS + 1000);
  assert.equal(jobs.length, 1);
});

test('5-13 效能紀錄：上傳存成一台一份；格式不對、帶了文字欄位都是 400；istock-admin perf 的摘要和裝置算的一樣', async (t) => {
  const s = await startServer(t);
  const { cookie, deviceId } = await s.pair();
  assert.equal((await json(s, cookie, '/api/perf', 'POST', report(4))).status, 200);
  assert.equal((await json(s, cookie, '/api/perf', 'POST', report(6))).status, 200, '同一台再傳一次蓋掉');
  assert.deepEqual(readdirSync(join(s.dir, 'perf')), [`${deviceId}.json`]);
  const bad = report(1) as unknown as { switches: Record<string, unknown>[] };
  bad.switches[0]!.instrument = 'SIM:A001';
  for (const body of [bad, { ...report(1), format: 9 }, 'not json', { ...report(1), extra: 1 }]) {
    assert.equal((await json(s, cookie, '/api/perf', 'POST', body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.doesNotMatch(readFileSync(join(s.dir, 'perf', `${deviceId}.json`), 'utf8'), /SIM:/);
  // 太大是 413。
  assert.equal((await json(s, cookie, '/api/perf', 'POST', 'x'.repeat(1024 * 1024 + 1))).status, 413);
  const admin = await connectAdmin(s.admin.endpoint, Buffer.from(readFileSync(s.admin.keyFile, 'utf8'), 'hex'));
  t.after(() => admin.close());
  const out = await admin.call('perf') as { device: string; switches: number; summary: { key: string; total: number; price: { median: number; p95: number } }[] }[];
  assert.equal(out.length, 1);
  assert.equal(out[0]!.device, deviceId);
  assert.equal(out[0]!.switches, 6);
  // 6 筆：network 是 i=0,2,4（價格 5,7,9）、memory 是 i=1,3,5（6,8,10）。最近排名法：中位數第 2 個、p95 第 3 個。
  assert.deepEqual(out[0]!.summary.map((g) => [g.key, g.total, g.price.median, g.price.p95]), [
    ['memory｜1d｜前景｜一般網路｜自動', 3, 8, 10],
    ['network｜1d｜前景｜一般網路｜自動', 3, 7, 9],
  ]);
});

test('模擬行情的時鐘控制（sim.clock）：只在模擬行情的時候能用；不是 session 時鐘就拒絕', async (t) => {
  const s = await startServer(t);
  const admin = await connectAdmin(s.admin.endpoint, Buffer.from(readFileSync(s.admin.keyFile, 'utf8'), 'hex'));
  t.after(() => admin.close());
  // 測試的伺服器用的是手動的時鐘：不能停、不能跳。
  await assert.rejects(admin.call('sim.clock', { action: 'pause' }), /不能控制/);
  const real = await startServer(t, { realSource: true });
  const realAdmin = await connectAdmin(real.admin.endpoint, Buffer.from(readFileSync(real.admin.keyFile, 'utf8'), 'hex'));
  t.after(() => realAdmin.close());
  await assert.rejects(realAdmin.call('sim.clock', { action: 'pause' }), /真的來源/);
});
