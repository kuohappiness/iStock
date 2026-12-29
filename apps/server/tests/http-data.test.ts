// 第 4 段 4-10：K 線歷史與快照的二進位（草案 6.4）解回來和資料庫、記憶體裡的一樣；請求中途取消，伺服器停止送出、
// 背景執行緒的讀取停下（log 記一筆取消）；撤銷之後拿不到。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { decodeBars, decodeSnapshots } from '@istock/model';
import type { Bar } from '@istock/model';
import type { BarRow } from '../src/storage/market-db.ts';
import { acceptsGzip } from '../src/net/http.ts';
import { BAR_TIME_EDGES, within95 } from '../src/net/bar-times.ts';
import { askBarTimes } from '../src/platform/linux/manager/ask-server.ts';
import { at, connectTestAdmin, request, startServer, until } from './server-harness.ts';
import type { TestServer } from './server-harness.ts';

const ID = 'SIM:A001';
const minuteBar = (i: number): Bar => ({
  type: 'bar', v: 0, instrument: ID, source: 'core', ts: at('09:00:00') + i * 60_000_000 + 59_000_000, interval: '1m',
  start: at('09:00:00') + i * 60_000_000, tradingDay: '2026-12-01', open: 100 + i, high: 110 + i, low: 90 + i, close: 105 + i, volume: 1000 + i, turnover: 100_000 + i, final: true,
});
const rows = (n: number): BarRow[] => Array.from({ length: n }, (_, i) => ({ table: 'bar', bar: minuteBar(i) }));
const plain = (bars: readonly Bar[]) => bars.map(({ recvTs: _r, seq: _s, ...rest }) => rest);

/**
 * 下載一次（自己一條連線）；onFirst 在收到第一段、裝置停下不讀時呼叫，回來之後裝置再開始讀。reset 是連線收到 RST
 * （ECONNRESET），不是一般的關閉。最多等 60 秒：伺服器卡住時寫出是哪一個下載。
 */
const download = (s: TestServer, path: string, cookie: string, onFirst: () => Promise<void>) => new Promise<{ complete: boolean; received: number; reset: boolean }>((resolve, reject) => {
  const timer = setTimeout(() => { req.destroy(); reject(new Error(`下載 ${path} 60 秒內沒有結束`)); }, 60_000);
  let reset = false;
  const req = httpRequest({ host: '127.0.0.1', port: s.port, path, agent: false, headers: { Host: s.host, Cookie: cookie } }, (res) => {
    let received = 0;
    res.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received === chunk.length) { res.pause(); void onFirst().then(() => res.resume()); }
    });
    res.on('close', () => { clearTimeout(timer); resolve({ complete: res.complete, received, reset }); });
    res.on('error', () => undefined);
  });
  req.on('socket', (socket) => socket.on('error', (error: NodeJS.ErrnoException) => { if (error.code === 'ECONNRESET') reset = true; }));
  req.on('error', () => undefined);
  req.end();
});

/**
 * 整份下載一次當基準，再各下載一次：收到第一段時撤銷那台、或 Funnel 擋下（cutAll），剩下的不能送到。
 * 切斷要送 RST：一般的關閉會把已經交給作業系統的那一段（本機連線上有好幾 MB）照樣送完（第 4 段第二輪審查 R2-N2）。
 */
async function cutHalfway(s: TestServer, path: string, minBytes: number) {
  const whole = await download(s, path, (await s.pair()).cookie, async () => undefined);
  assert.ok(whole.complete && whole.received > minBytes, `整份 ${whole.received} 位元組`);
  assert.equal(whole.reset, false);
  for (const cut of ['revoke', 'funnel'] as const) {
    const { cookie, deviceId } = await s.pair();
    const result = await download(s, path, cookie, async () => {
      if (cut === 'revoke') await s.devices.revoke(deviceId);
      else s.http.cutAll();
    });
    assert.equal(result.complete, false, `${cut}：回應沒有送完`);
    assert.equal(result.reset, true, `${cut}：連線用 RST 切斷，不是一般的關閉`);
    assert.ok(result.received < whole.received, `${cut}：收到 ${result.received} / ${whole.received}`);
  }
}

test('4-10 K 線歷史的二進位解回來和資料庫一樣；超過上限時標出來；參數不對是 400', async (t) => {
  const s = await startServer(t, { start: at('08:30:00'), server: { storage: { flushEveryMs: 5, readMaxRows: 200 } } });
  const { cookie } = await s.pair();
  s.storage.enqueueBars(rows(270));
  await s.storage.flush();
  const query = { instrument: ID, interval: '1m' as const, from: at('09:10:00'), to: at('10:00:00') };
  const res = await request(s.port, { path: `/api/bars?instrument=${ID}&interval=1m&from=${query.from}&to=${query.to}`, headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/octet-stream');
  assert.equal(res.headers['x-istock-truncated'], '0');
  const fromDb = await s.storage.readBars(query);
  assert.ok(fromDb.bars.length > 40);
  assert.deepEqual(plain(decodeBars(new Uint8Array(res.body))), plain(fromDb.bars));
  const all = await request(s.port, { path: `/api/bars?instrument=${ID}&interval=1m`, headers: { Cookie: cookie } });
  assert.equal(all.headers['x-istock-truncated'], '1');
  assert.equal(decodeBars(new Uint8Array(all.body)).length, 200);
  for (const q of ['', `instrument=${ID}&interval=5m`, 'instrument=bad%20id&interval=1m', `instrument=${ID}&from=10&to=1`, `instrument=${ID}&from=abc`]) {
    assert.equal((await request(s.port, { path: `/api/bars?${q}`, headers: { Cookie: cookie } })).status, 400, q);
  }
});

test('K 線多快：只算整包的 1 分 K，從收到要求算到可以送；Linux 主機的管家問得到', async (t) => {
  const s = await startServer(t, { start: at('08:30:00') });
  const { cookie } = await s.pair();
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  const counts = async () => await admin.call('bar-times') as number[];
  const get = (query: string) => request(s.port, { path: `/api/bars?instrument=${ID}&${query}`, headers: { Cookie: cookie } });
  const day = 86_400_000_000;
  const now = at('08:30:00');
  // 自選股的走勢圖、日 K、參數不對的都不算。
  for (const query of [`interval=1m&from=${now - 10 * day}`, 'interval=1d&from=0', 'interval=5m&from=0']) await get(query);
  assert.equal(within95(await counts()), undefined);
  // 讀資料花的時間要算進去，單位是毫秒；記的時候還沒送。
  const read = s.storage.readBarsEncoded.bind(s.storage);
  s.storage.readBarsEncoded = async (...args) => { await new Promise((resolve) => { setTimeout(resolve, 70); }); return read(...args); };
  const asked = performance.now();
  assert.equal((await get(`interval=1m&from=${now - 12 * day}`)).status, 200);
  const elapsed = performance.now() - asked;
  const slow = (await counts()).indexOf(1);
  assert.ok(slow >= BAR_TIME_EDGES.indexOf(80) && BAR_TIME_EDGES[slow - 1]! < elapsed, `第 ${slow} 段，這一邊量到 ${elapsed} 毫秒`);
  // 讀失敗的不算。
  s.storage.readBarsEncoded = async () => { throw new Error('讀不到'); };
  assert.equal((await get('interval=1m&from=0')).status, 500);
  assert.equal((await counts()).reduce((sum, n) => sum + n, 0), 1);
  if (process.platform !== 'linux') return;
  assert.deepEqual(await askBarTimes(s.dir), await counts());
  assert.equal(await askBarTimes(join(s.dir, '沒有伺服器')), undefined);
});

test('4-10 快照（整個市場、單一檔）的二進位解回來和伺服器記憶體裡的一樣；沒有這一檔是 404', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  await s.settle();
  await s.advance(5_000);
  const inMemory = s.core.snapshots.all();
  assert.ok(inMemory.length > 0);
  const res = await request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.deepEqual(decodeSnapshots(new Uint8Array(res.body)), inMemory);
  const one = inMemory[3]!;
  const single = await request(s.port, { path: `/api/snapshot/${encodeURIComponent(one.instrument)}`, headers: { Cookie: cookie } });
  assert.deepEqual(decodeSnapshots(new Uint8Array(single.body)), [one]);
  assert.equal((await request(s.port, { path: '/api/snapshot/SIM:ZZZZ', headers: { Cookie: cookie } })).status, 404);
});

test('加快打開 App：Accept-Encoding 照 RFC 9110 判斷收不收得了 gzip（有寫 gzip 照它，沒寫看 *；q 寫錯的那一項不算）', () => {
  const cases: [string | undefined, boolean][] = [
    [undefined, false], ['', false], ['identity', false], ['br', false],
    ['gzip', true], ['GZIP', true], ['br;q=1, gzip;q=0.8', true], ['gzip;q=0', false], ['gzip; q=0.000', false], ['gzip;q=0.001', true],
    ['*', true], ['*;q=0.5', true], ['*;q=0', false], ['gzip;q=0, *;q=1', false], ['*;q=0, gzip', true],
    ['gzip;q=2', false], ['gzip;q=1.5', false], ['gzip;q=0.1234', false], ['gzip;q=abc', false], ['gzip;q=2, *;q=1', true], ['gzip;q =0', false], ['gzip;q=1;q=0', false], ['gzip;foo=1', false],
  ];
  for (const [header, expected] of cases) assert.equal(acceptsGzip(header), expected, String(header));
  assert.equal(acceptsGzip(['br', 'gzip']), true, '好幾行的標頭');
});

test('加快打開 App：商品清單與全市場快照，裝置收得了 gzip 就壓縮，解開和沒壓縮的一樣；沒說收得了、q=0 的不壓', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sim: { instruments: 300 } });
  const { cookie } = await s.pair();
  await s.settle();
  await s.advance(5_000);
  for (const path of ['/api/snapshot', '/api/instruments']) {
    const raw = await request(s.port, { path, headers: { Cookie: cookie } });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers['content-encoding'], undefined, `${path}：沒說收得了 gzip 不壓`);
    assert.ok(raw.body.length >= 8 * 1024, `${path} 有 ${raw.body.length} 位元組（要比壓縮的門檻大才測得到）`);
    const zipped = await request(s.port, { path, headers: { Cookie: cookie, 'Accept-Encoding': 'br;q=1, gzip;q=0.8' } });
    assert.equal(zipped.headers['content-encoding'], 'gzip', path);
    assert.equal(zipped.headers.vary, 'Accept-Encoding');
    assert.equal(Number(zipped.headers['content-length']), zipped.body.length);
    assert.ok(zipped.body.length < raw.body.length / 2, `${path}：${raw.body.length} → ${zipped.body.length} 位元組`);
    assert.deepEqual(gunzipSync(zipped.body), raw.body, `${path}：解開和沒壓縮的一樣`);
    const refused = await request(s.port, { path, headers: { Cookie: cookie, 'Accept-Encoding': 'gzip;q=0' } });
    assert.equal(refused.headers['content-encoding'], undefined, `${path}：gzip;q=0 不壓`);
  }
  // 比門檻小的不壓（單一檔的快照）
  const one = s.core.snapshots.all()[0]!;
  const small = await request(s.port, { path: `/api/snapshot/${encodeURIComponent(one.instrument)}`, headers: { Cookie: cookie, 'Accept-Encoding': 'gzip' } });
  assert.equal(small.status, 200);
  assert.equal(small.headers['content-encoding'], undefined);
  assert.deepEqual(decodeSnapshots(new Uint8Array(small.body)), [one]);
});

test('4-10 請求中途取消：伺服器停止送出、背景執行緒的讀取停下，log 記一筆取消；撤銷之後拿不到', async (t) => {
  const gate = new SharedArrayBuffer(8);
  const view = new Int32Array(gate);
  const s = await startServer(t, { start: at('08:30:00'), server: { storage: { flushEveryMs: 5, readChunkRows: 50, readerGate: gate } } });
  const { cookie, deviceId } = await s.pair();
  s.storage.enqueueBars(rows(270));
  await s.storage.flush();
  // 送出請求；讀取停在第一段之後（關卡），用戶端放棄。
  const req = httpRequest({ host: '127.0.0.1', port: s.port, path: `/api/bars?instrument=${ID}&interval=1m`, headers: { Host: s.host, Cookie: cookie } });
  let gotResponse = false;
  req.on('response', () => { gotResponse = true; });
  req.on('error', () => undefined);
  req.end();
  assert.ok(await until(() => Atomics.load(view, 1) === 1), '讀取停在關卡');
  req.destroy();
  await new Promise((r) => setTimeout(r, 50));
  Atomics.store(view, 0, 1);
  Atomics.notify(view, 0);
  assert.ok(await until(() => s.storage.readerConnections === 0), '讀取停下、連線放掉');
  assert.equal(gotResponse, false, '沒有送出回應');
  const logs = () => readdirSync(join(s.dir, 'logs')).map((f) => readFileSync(join(s.dir, 'logs', f), 'utf8')).join('');
  assert.ok(await until(async () => { await s.log.flush(); return logs().includes('"http.bars-cancelled"'); }), 'log 記一筆取消');
  // 撤銷之後拿不到。
  await s.devices.revoke(deviceId);
  assert.equal((await request(s.port, { path: `/api/bars?instrument=${ID}&interval=1m`, headers: { Cookie: cookie } })).status, 401);
  assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 401);
});

test('單一檔的快照：壞掉的百分比編碼是 400、不認得的代碼是 404（R1-N1）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  for (const path of ['/api/snapshot/%zz', '/api/snapshot/%E0%A4%A']) assert.equal((await request(s.port, { path, headers: { Cookie: cookie } })).status, 400, path);
  assert.equal((await request(s.port, { path: '/api/snapshot/SIM%3AZZZZ', headers: { Cookie: cookie } })).status, 404);
});

test('4-10 主體送到一半時撤銷那台、或 Funnel 擋下：剩下的不送（R1-M3）', async (t) => {
  // 一份夠大的 K 線歷史：裝置收到第一段就停下不讀，這時切斷。要比本機連線兩端的緩衝區加起來大很多。
  // 伺服器一次整份交出去的時候，Windows 上切斷之前整份就到了（CI 抓到的）；所以主體改成分段送（`http.ts` 的 sendBody）。
  // 43 MB 是為了看得到「還在伺服器手上的不送」這個機制，不是真實的大小：預設上限的一份（約 3.6 MB）切斷之前多半已經整份交給作業系統。
  const ROWS = 600_000; // 約 43 MB
  const s = await startServer(t, { start: at('08:30:00'), server: { storage: { flushEveryMs: 5, readMaxRows: ROWS } } });
  for (let k = 0; k < ROWS; k += 5_000) { s.storage.enqueueBars(Array.from({ length: 5_000 }, (_, i) => ({ table: 'bar' as const, bar: minuteBar(k + i) }))); await s.storage.flush(); }
  await cutHalfway(s, `/api/bars?instrument=${ID}&interval=1m`, 40_000_000);
});

test('4-10 快照送到一半時撤銷那台、或 Funnel 擋下：剩下的不送（快照也登記成正在送的回應：R1-S10）', async (t) => {
  // 和上一個測試一樣要夠大（約 44 MB）：把整個市場的快照換成 38 萬檔（同一筆換代碼）。
  // 主體一次整份交出去、不等 drain 的改壞只有 Windows 的 CI 看得到（Windows 整份收下、Node 當成送完了）：
  // 在 Linux 上改那一段，這裡照樣通過，要看 Windows 的 CI（第 4 段第二輪審查 R2-N2）。
  const s = await startServer(t, { start: at('09:30:00') });
  await s.settle();
  await s.advance(5_000);
  const one = s.core.snapshots.all()[0];
  assert.ok(one, '有一筆快照');
  const many = Array.from({ length: 380_000 }, (_, i) => ({ ...one, instrument: `SIM:${String(i).padStart(6, '0')}` }));
  s.core.snapshots.all = () => many;
  await cutHalfway(s, '/api/snapshot', 40_000_000);
});

test('4-10 讀取還停在關卡時撤銷那台：回應不送、讀取停下', async (t) => {
  const gate = new SharedArrayBuffer(8);
  const view = new Int32Array(gate);
  const s = await startServer(t, { start: at('08:30:00'), server: { storage: { flushEveryMs: 5, readChunkRows: 50, readerGate: gate } } });
  const { cookie, deviceId } = await s.pair();
  s.storage.enqueueBars(rows(270));
  await s.storage.flush();
  const outcome = new Promise<string>((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port: s.port, path: `/api/bars?instrument=${ID}&interval=1m`, headers: { Host: s.host, Cookie: cookie } }, (res) => {
      res.on('data', () => undefined);
      res.on('end', () => resolve(`回應 ${res.statusCode}`));
      res.on('error', () => resolve('中止'));
    });
    req.on('error', () => resolve('中止'));
    req.end();
  });
  assert.ok(await until(() => Atomics.load(view, 1) === 1));
  await s.devices.revoke(deviceId);
  Atomics.store(view, 0, 1);
  Atomics.notify(view, 0);
  assert.equal(await outcome, '中止');
  assert.ok(await until(() => s.storage.readerConnections === 0));
});
