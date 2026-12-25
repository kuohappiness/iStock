// 推播的兩種讀法（adapters/sinopac/src/client.ts 的 batchMs；docs/tasks/us-stocks.md 第 2 段第 6 點）：來一段讀一段，與停幾毫秒把累積的一次讀。
// 同一個劇本兩種都跑：收到的事件、段數、開與關要一樣，只差叫醒幾次。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createShioajiClient } from '@istock/adapter-sinopac';
import type { ClientError } from '@istock/adapter-sinopac';

const PATH = '/api/v1/stream/data';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function open(t: TestContext, batchMs: number | undefined, answer: (res: ServerResponse) => void, onEvent: (data: string) => void = () => {}, headersTimeoutMs = 60_000) {
  const asked: { url?: string | undefined; authorization?: string | undefined }[] = [];
  const server = createServer((req, res) => { asked.push({ url: req.url, authorization: req.headers.authorization }); answer(res); });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const got = { events: [] as [string, string][], chunks: 0, opened: 0, closed: [] as (ClientError | undefined)[], asked, turns: 0, close: () => {} };
  let turn = false;
  const client = createShioajiClient({ port: (server.address() as AddressInfo).port, auth: () => 'k:s', batchMs, headersTimeoutMs });
  got.close = client.stream(PATH, (e) => {
    got.events.push([e.event, e.data]);
    if (!turn) { turn = true; got.turns++; setImmediate(() => { turn = false; }); }
    onEvent(e.data);
  }, (error) => got.closed.push(error), () => { got.opened++; }, () => { got.chunks++; });
  const until = async (check: () => boolean, what: string) => { for (const end = Date.now() + 10_000; !check(); await wait(2)) if (Date.now() > end) throw new Error(`等太久：${what}`); };
  return { got, until };
}
const stream = (res: ServerResponse) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders(); };

for (const batchMs of [undefined, 20]) {
  const name = batchMs ? `停 ${batchMs} 毫秒一起讀` : '來一段讀一段';

  test(`${name}：一筆一筆送的照順序收到、一筆不少；只有心跳的那一段分得出來；一個字切在兩段中間也讀得對；帶著金鑰`, async (t) => {
    let out!: ServerResponse;
    const { got, until } = await open(t, batchMs, (res) => { stream(res); out = res; });
    await until(() => got.opened === 1, '連上');
    // 同一輪裡寫的會被 Node 併成一段：一輪寫一筆
    const started = Date.now();
    for (let i = 0; i < 300; i++) { out.write(`event: tick\ndata: ${i}\n\n`); await wait(1); }
    await until(() => got.events.length === 300, '300 筆');
    assert.deepEqual(got.events.map(([, d]) => Number(d)), Array.from({ length: 300 }, (_, i) => i));
    assert.equal(got.chunks, 300, '一段算一次，不因為一起讀就併起來');
    // 照實際送了多久算：Windows 的計時器一格約 15 毫秒，送得比較久。
    if (batchMs) assert.ok(got.turns <= (Date.now() - started) / batchMs + 5, `叫醒 ${got.turns} 次`);
    out.write(': ping\n\n');
    await until(() => got.chunks === 301, '心跳');
    assert.equal(got.events.length, 300);
    const text = Buffer.from('event: tick\ndata: 台積\n\n');
    out.write(text.subarray(0, 19)); await wait(5); out.write(text.subarray(19));
    await until(() => got.events.length === 301, '切開的字');
    assert.deepEqual(got.events.at(-1), ['tick', '台積']);
    assert.deepEqual(got.asked, [{ url: PATH, authorization: 'Bearer k:s' }]);
    assert.deepEqual(got.closed, []);
  });

  test(`${name}：很大的一段（超過一次讀得完的）收得齊`, async (t) => {
    const { got, until } = await open(t, batchMs, (res) => { stream(res); for (let i = 0; i < 300; i++) res.write(`data: ${i}${'x'.repeat(1000)}\n\n`); });
    await until(() => got.events.length === 300, '300 KB');
    assert.ok(got.events.every(([event, d], i) => event === 'message' && d === `${i}${'x'.repeat(1000)}`));
  });

  test(`${name}：一秒 12 MB 的量也跟得上，不會越來越晚`, async (t) => {
    let out!: ServerResponse;
    let late = 0;
    const { got, until } = await open(t, batchMs, (res) => { stream(res); out = res; }, (d) => { late = Math.max(late, Date.now() - Number(d.slice(0, 13))); });
    await until(() => got.opened === 1, '連上');
    // 每輪把時間到了該送的補齊：送的人被耽擱時也是這個速度
    const [start, blocks, pad] = [Date.now(), 1000, 'x'.repeat(12_000)];
    for (let sent = 0; sent < blocks; await wait(5)) for (const due = Math.min(blocks, Date.now() - start); sent < due; sent++) out.write(`data: ${Date.now()}${pad}\n\n`);
    await until(() => got.events.length === blocks, '12 MB');
    assert.ok(late < 1_000, `最晚 ${late} 毫秒`);
  });

  test(`${name}：對方關掉、連不上、回錯誤、自己關掉，各說一次原因；轉址不跟；處理時出錯當成斷線`, async (t) => {
    let out!: ServerResponse;
    const ended = await open(t, batchMs, (res) => { stream(res); out = res; });
    await ended.until(() => ended.got.opened === 1, '連上');
    out.write('data: 1\n\n');
    out.end('data: 2\n\n');
    await ended.until(() => ended.got.closed.length > 0, '對方關掉');
    assert.deepEqual([ended.got.events.map(([, d]) => d), ended.got.closed], [['1', '2'], [{ kind: 'network' }]], '關掉之前送的都收到');

    const cut = await open(t, batchMs, (res) => { stream(res); res.write('data: 1\n\n'); setTimeout(() => res.destroy(), 30); });
    await cut.until(() => cut.got.closed.length > 0, '連線斷了');
    assert.deepEqual(cut.got.closed, [{ kind: 'network' }]);

    const refused = await open(t, batchMs, (res) => { res.writeHead(503); res.end('data: x\n\n'); });
    await refused.until(() => refused.got.closed.length > 0, '503');
    assert.deepEqual([refused.got.closed, refused.got.opened, refused.got.events], [[{ kind: 'http', status: 503 }], 0, []]);

    const moved = await open(t, batchMs, (res) => { res.writeHead(302, { Location: '/api/v1/info' }); res.end(); });
    await moved.until(() => moved.got.closed.length > 0, '轉址');
    assert.deepEqual([moved.got.asked.length, moved.got.opened, moved.got.closed.length], [1, 0, 1]);

    const own = await open(t, batchMs, (res) => { stream(res); out = res; });
    await own.until(() => own.got.opened === 1, '連上');
    own.got.close();
    assert.deepEqual(own.got.closed, [undefined]);
    out.write('data: 晚到\n\n');
    await wait(60);
    assert.deepEqual([own.got.events, own.got.closed], [[], [undefined]], '自己關掉之後不再送、也只說一次');

    const thrown = await open(t, batchMs, (res) => { stream(res); res.write('data: 1\n\n'); }, () => { throw new Error('test'); });
    await thrown.until(() => thrown.got.closed.length > 0, '處理時出錯');
    assert.deepEqual(thrown.got.closed, [{ kind: 'network' }]);
  });

  test(`${name}：沒有人在聽`, async () => {
    const closed = await new Promise((r) => { createShioajiClient({ port: 1, auth: () => '', batchMs }).stream(PATH, () => {}, r); });
    assert.deepEqual(closed, { kind: 'network' });
  });
}

test('停著一起讀：一直等不到回應的標頭，時間到了算斷線；連上之後那個時間不再算', async (t) => {
  const silent = await open(t, 20, () => {}, undefined, 50);
  await silent.until(() => silent.got.closed.length > 0, '時間到');
  assert.deepEqual([silent.got.closed, silent.got.opened], [[{ kind: 'network' }], 0]);
  let out!: ServerResponse;
  const live = await open(t, 20, (res) => { stream(res); out = res; }, undefined, 50);
  await live.until(() => live.got.opened === 1, '連上');
  await wait(120);
  out.write('data: 1\n\n');
  await live.until(() => live.got.events.length === 1, '還連著');
  assert.deepEqual(live.got.closed, []);
});
