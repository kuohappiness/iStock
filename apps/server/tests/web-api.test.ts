// 第 5 段網頁 App 用到的伺服器路徑（docs/tasks/skeleton.md 5b、5c）：除權息、推播的公鑰與測試通知、效能紀錄的上傳與 istock-admin perf，
// 以及模擬行情的時鐘控制（e2e 用）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { PERF_FORMAT } from '@istock/model';
import type { PerfReport } from '@istock/model';
import { PUSH_TEST_DELAY_MS } from '../src/server.ts';
import { at, connectTestAdmin, request, startServer, waitUntil, wsConnect } from './server-harness.ts';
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

test('台指期第 5 段：期貨近月的除權息多帶每一次換月（商品清單還沒有它也一樣），沒有價差的是 null；別的商品沒有', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  await s.storage.setMarketMeta('futures.rolls', JSON.stringify({ 'TAIFEX:TXFR1': { '2026-11-18': { spread: 135 } } }));
  const body = JSON.parse((await json(s, cookie, '/api/actions?instrument=TAIFEX:TXFR1')).body.toString()) as { actions: unknown[]; rolls: unknown[] };
  assert.deepEqual(body.actions, []);
  assert.deepEqual(body.rolls.slice(-2), [{ tradingDay: '2026-10-22', spread: null }, { tradingDay: '2026-11-19', spread: 135 }]);
  assert.equal(body.rolls.length, 11, '2026 年 1～11 月；12 月的還沒到');
  assert.equal('rolls' in JSON.parse((await json(s, cookie, '/api/actions?instrument=SIM:A001')).body.toString()), false);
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
  const admin = await connectTestAdmin(s);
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
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  // 測試的伺服器用的是手動的時鐘：不能停、不能跳。
  await assert.rejects(admin.call('sim.clock', { action: 'pause' }), /不能控制/);
  const real = await startServer(t, { realSource: true });
  const realAdmin = await connectTestAdmin(real);
  t.after(() => realAdmin.close());
  await assert.rejects(realAdmin.call('sim.clock', { action: 'pause' }), /真的來源/);
});

test('5a 商品清單：名稱與小數位數；連上 WebSocket 時 hello 帶來源與市場的狀態，來源斷線時推 source', async (t) => {
  const s = await startServer(t, { start: at('10:29:50'), sim: { disconnect: { at: '10:30:00', seconds: 30 } } });
  const { cookie } = await s.pair();
  const list = JSON.parse((await json(s, cookie, '/api/instruments')).body.toString()) as { tradingDay: string; instruments: { instrument: string; name: string; priceDecimals: number }[] };
  assert.equal(list.tradingDay, '2026-12-01');
  assert.equal(list.instruments.length, 41, '40 檔股票加模擬指數');
  const a1 = list.instruments.find((i) => i.instrument === 'SIM:A001')!;
  assert.deepEqual(Object.keys(a1).sort(), ['instrument', 'kind', 'name', 'priceDecimals', 'symbol', 'tickRule']);
  assert.equal(a1.priceDecimals, 2);
  assert.ok(a1.name.length > 0);
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  const hello = await ws.waitFor((m) => m.type === 'hello');
  // 模擬行情一開始不回報來源的狀態（斷線時才有）：還沒回報是 null，裝置照「市場正常」顯示。
  assert.deepEqual([hello.source, hello.market], [null, 'normal']);
  await s.advance(15_000);
  const down = await ws.waitFor((m) => m.type === 'source' && m.state !== 'connected');
  await s.advance(40_000);
  assert.ok(ws.messages.indexOf(down) < ws.messages.findLastIndex((m) => m.type === 'source' && m.state === 'connected'), '斷線之後又推了 connected');
  ws.close();
});

test('美股第 1 段第 6 點：搜尋清單留在伺服器的市場，商品清單裡沒有它們；沒打字、超過 40 個字是 400', async (t) => {
  const symbols = ['SPYG', 'SPY', ...Array.from({ length: 30 }, (_, i) => `Q${String.fromCharCode(65 + (i % 26))}${i < 26 ? '' : 'X'}`)];
  const s = await startServer(t, { server: {
    otherVenues: ['US'],
    createAdapter: (emit) => Object.assign(createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: 5 }, clock: createClock({ kind: 'manual', day: '2026-12-01' }), emit }), {
      catalog: async () => ({ ok: true as const, value: symbols.map((symbol) => ({ symbol, exchange: 'NYSE' })) }),
      details: async (list: readonly { instrument: string }[]) => ({ ok: true as const, value: { days: [], instruments: list.map(({ instrument }) => ({ type: 'instrument' as const, v: 0 as const, source: 'x', ts: 0, instrument, symbol: 'SPY', venue: 'US', name: '虛構基金', kind: 'etf' as const, currency: 'USD', priceDecimals: 4, lotSize: 1, tickRule: 'us-stock' })) } }),
    }),
  } });
  const { cookie } = await s.pair();
  await s.core.tick();
  await waitUntil(() => s.core.search('SPY').length > 0, '美股的清單');
  const search = async (q: string) => JSON.parse((await json(s, cookie, `/api/search?q=${encodeURIComponent(q)}`)).body.toString()) as { instruments: { instrument: string }[] };
  assert.deepEqual(await search('spy'), { instruments: ['SPY', 'SPYG'].map((symbol) => ({ instrument: `US:${symbol}`, symbol, name: symbol, kind: 'stock', priceDecimals: 4, tickRule: 'us-stock' })) });
  assert.equal((await search('Q')).instruments.length, 20);
  assert.deepEqual(await search('A001'), { instruments: [] }, '裝置自己有整份清單的市場不在這裡找');
  const list = JSON.parse((await json(s, cookie, '/api/instruments')).body.toString()) as { instruments: { instrument: string }[] };
  assert.ok(list.instruments.length > 0 && list.instruments.every((i) => !i.instrument.startsWith('US:')));
  for (const bad of ['/api/search', '/api/search?q=', `/api/search?q=${'A'.repeat(41)}`]) assert.equal((await json(s, cookie, bad)).status, 400, bad);
  assert.equal((await json(s, cookie, `/api/search?q=${'A'.repeat(40)}`)).status, 200);
  // 一次問幾個代號：只回完全一樣的；超過 100 個、有一個太長是 400
  const codes = async (list: string[]) => (JSON.parse((await json(s, cookie, `/api/search?codes=${encodeURIComponent(list.join())}`)).body.toString()) as { instruments: { instrument: string }[] }).instruments.map((i) => i.instrument);
  assert.deepEqual(await codes(['QA', 'NOPE', 'spy', 'A001']), ['US:QA', 'US:SPY']);
  assert.deepEqual(await codes(['']), []);
  assert.deepEqual(await codes(Array.from({ length: 100 }, () => 'SPY')), ['US:SPY']);
  assert.deepEqual((JSON.parse((await json(s, cookie, '/api/search?q=A&codes=SPY')).body.toString()) as { instruments: { instrument: string }[] }).instruments.map((i) => i.instrument), ['US:SPY'], '兩個都給：照 codes');
  for (const bad of [Array.from({ length: 101 }, () => 'A'), ['SPY', 'A'.repeat(41)]]) assert.equal((await json(s, cookie, `/api/search?codes=${bad.join()}`)).status, 400);
  // 有人要的那一檔查到了，推給連著的裝置
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  await ws.waitFor((m) => m.type === 'hello');
  s.core.setDemand('d1', 'watchlist', ['US:SPY']);
  await s.core.tick();
  const pushed = await ws.waitFor((m) => m.type === 'instrument');
  assert.deepEqual(pushed.instrument, { instrument: 'US:SPY', symbol: 'SPY', name: '虛構基金', kind: 'etf', priceDecimals: 4, tickRule: 'us-stock' });
  assert.deepEqual((await search('虛構')).instruments, [pushed.instrument], '查過的用名稱也找得到');
  ws.close();
});

test('轉接器還不會美股的清單（沒有 catalog、details）：找不到、查不到，台股照常', async (t) => {
  const s = await startServer(t, { server: { otherVenues: ['US'] } });
  const { cookie } = await s.pair();
  s.core.setDemand('d1', 'watchlist', ['US:SPY']);
  await s.advance(3_000);
  assert.deepEqual(JSON.parse((await json(s, cookie, '/api/search?q=SPY')).body.toString()), { instruments: [] });
  assert.equal(s.core.status().scheduler?.halted, undefined);
  assert.equal(s.core.instrumentList().length, 41);
});

test('5-9 快照刷新的時段：/api/snapshot 的標頭與 snapshot.version 帶最近一次成功的時段；快照查詢失敗（sim.snapshots）時不前進', async (t) => {
  const s = await startServer(t, { start: at('09:00:00') });
  const { cookie } = await s.pair();
  await s.settle();
  await waitUntil(() => s.core.snapshots.refreshedAt !== undefined, '第一次快照刷新完成');
  const first = await request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie } });
  assert.equal(first.headers['x-istock-refreshed-at'], String(at('08:45:00')));
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  await ws.waitFor((m) => m.type === 'hello');
  await s.advance(5 * 60_000 + 1000, 5000);
  await s.settle();
  const v = await ws.waitFor((m) => m.type === 'snapshot.version');
  assert.equal(v.refreshedAt, at('09:05:00'));
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  assert.deepEqual(await admin.call('sim.snapshots', { result: 'rateLimited' }), { result: 'rateLimited' });
  await s.advance(31 * 60_000, 5000);
  await s.settle();
  assert.equal(s.core.snapshots.refreshedAt, at('09:05:00'), '09:35 那一次失敗：還是 09:05');
  await assert.rejects(admin.call('sim.snapshots', { result: 'bad' }), /result/);
  ws.close();
});

test('來源混在一起時：/api/bars 與 /api/snapshot 照樣回（交給裝置的 source 寫 core）', async (t) => {
  const s = await startServer(t, { start: at('10:00:00') });
  const { cookie } = await s.pair();
  const bar = (start: number, source: string) => ({ type: 'bar' as const, v: 0 as const, instrument: 'SIM:A001', source, interval: '1m', start, ts: start + 59_000_000, tradingDay: '2026-11-30', open: 100, high: 100, low: 100, close: 100, volume: 1, final: true });
  s.storage.enqueueBars([{ table: 'bar', bar: bar(at('09:00:00', '2026-11-30'), 'sim') }, { table: 'bar', bar: bar(at('09:01:00', '2026-11-30'), 'core') }]);
  await s.storage.flush();
  const res = await request(s.port, { path: `/api/bars?instrument=SIM:A001&interval=1m&from=${at('00:00:00', '2026-11-30')}`, headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  const { decodeBars, decodeSnapshots } = await import('@istock/model');
  const bars = decodeBars(new Uint8Array(res.body));
  assert.deepEqual(bars.map((b) => b.source), ['core', 'core']);
  // 快照：有的檔成交過（核心合的），有的只有刷新回來的。
  await s.advance(30_000);
  await s.settle();
  const snap = await request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie } });
  assert.equal(snap.status, 200);
  assert.equal(decodeSnapshots(new Uint8Array(snap.body)).length, 41, '40 檔股票加模擬指數');
});
