// 第 4 段 4a 第 4 點：WebSocket 的第 0 版協定。先後順序、送不出去（測試控制的背壓）、補拿與 reset、上限、自選股、ping。
// 對真的伺服器用真的連線測；時鐘與計時器是手動的。
import { test } from 'node:test';
import type { AnalysisCommandResult, AnalysisState, HoldingsState } from '@istock/model';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { at, request, startServer, until, waitUntil, wsConnect } from './server-harness.ts';
import { tempDir } from './harness.ts';
import type { TestServer, WsClient } from './server-harness.ts';

type Message = Record<string, unknown>;
type Position = { generation: string; seq: number };

/**
 * 每條資料流的先後順序：資料之前一定有那個世代的 subscribed 或 reset；資料的世代一定是目前的世代（不跨世代接起來）；
 * 逐筆一筆不少、不重複（流水號連續），狀態的流水號只往前。start 是 resume 帶的位置。回傳每條最後的位置。
 */
function checkOrder(messages: readonly Message[], start: ReadonlyMap<string, Position> = new Map()): Map<string, Position> {
  const current = new Map<string, Position>([...start].map(([k, v]) => [k, { ...v }]));
  for (const m of messages) {
    if (m.type === 'subscribed') for (const e of m.streams as (Position & { stream: string })[]) current.set(e.stream, { generation: e.generation, seq: e.seq });
    if (m.type === 'reset') current.set(m.stream as string, { generation: m.generation as string, seq: m.seq as number });
    if (m.type !== 'data') continue;
    const stream = m.stream as string;
    const seq = (m.data as { seq: number }).seq;
    const at = current.get(stream);
    assert.ok(at, `${stream} 的資料在 subscribed／reset 之前`);
    assert.equal(m.generation, at.generation, `${stream} 跨世代`);
    if (stream.startsWith('trade|')) assert.equal(seq, at.seq + 1, `${stream} 的流水號不連續（${at.seq} → ${seq}）`);
    else assert.ok(seq >= at.seq, `${stream} 的流水號倒退`);
    at.seq = seq;
  }
  return current;
}

const dataOf = (ws: WsClient, stream: string) => ws.messages.filter((m) => m.type === 'data' && m.stream === stream);

async function connected(s: TestServer, cookie: string, autoPong = true) {
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie }, autoPong });
  assert.equal(ws.status, 101);
  await ws.waitFor((m) => m.type === 'hello');
  return ws;
}

async function subscribe(s: TestServer, ws: WsClient, instrument: string, extra: Message = {}) {
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [instrument], ...extra });
  await ws.waitFor((m) => m.type === 'subscribed' && (m.streams as { stream: string }[]).some((e) => e.stream === `trade|${instrument}|regular`) || m.type === 'data');
  await s.settle();
}


/**
 * 逐筆的保留區只留裝置訂過的（記憶體那一串，bus.ts）：用 setDemand 直接向來源訂、沒有裝置的測試，另外掛一個一直訂著的
 * 收的人，代表之前訂過、現在要 resume 的那台裝置（不然補不了，只會收到 reset）。
 */
function retainFor(s: { core: { bus: { attach(): { subscribe(stream: string): unknown } } } }, streams: readonly string[]): void {
  const keeper = s.core.bus.attach();
  for (const stream of streams) keeper.subscribe(stream);
}

test('4a 先後順序：hello 是第一則；每條資料流的 subscribed 在那個世代的第一筆資料之前；逐筆的流水號連續', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  const ws = await connected(s, cookie);
  assert.equal(ws.messages[0]!.type, 'hello');
  assert.ok(!('others' in ws.messages[0]!), '只跑一個市場：和以前一樣，不多寫一欄');
  const other = { market: 'taifex', tradingDay: '2026-12-02', from: 1, to: 2, revision: 3 };
  s.core.marketDays = () => [other];
  assert.deepEqual((await connected(s, cookie)).messages[0]!.others, [other]);
  s.core.marketDays = () => [];
  const id = s.sim.market.instruments[4]!.id;
  await subscribe(s, ws, id);
  await s.advance(60_000);
  await waitUntil(() => dataOf(ws, `trade|${id}|regular`).length > 3, '收到 4 筆以上的成交');
  checkOrder(ws.messages);
  assert.ok(dataOf(ws, `trade|${id}|regular`).length > 3, '收到成交');
  assert.ok(dataOf(ws, `bar|${id}|regular|1m`).length > 0, '收到 K 棒');
  // 看不懂的商品、太多檔、不認得的用途：error，不斷線。
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: ['bad id'] });
  ws.send({ type: 'subscribe', purpose: 'nope', instruments: [id] });
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: Array.from({ length: 201 }, (_, i) => `SIM:${String(i).padStart(4, '0')}`) });
  ws.send({ type: 'whatever' });
  assert.ok(await until(() => ws.messages.filter((m) => m.type === 'error').length === 4));
  assert.equal(ws.isClosed(), false);
  ws.close();
});

test('4-9 送不出去：暫停讀取時每條「狀態」只留最新一筆、收完的 K 棒都在、逐筆一筆不少；恢復後照順序送完', async (t) => {
  // 停住時裝置收不到 ping、也回不了：這個測試不看「多久沒收到訊息」。
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const ws = await connected(s, cookie);
  const id = s.sim.market.instruments[4]!.id;
  await subscribe(s, ws, id);
  await s.advance(5_000);
  const session = s.http.sessions()[0]!;
  await waitUntil(() => session.stats().queued === 0, '暫停之前佇列送完');
  // 佇列空了，送出去的可能還在路上（機器慢時）：問一句、等到回答，前面的就都收到了。不然它們算進恢復之後的，逐筆還沒到齊就往下比。
  ws.send({ type: 'whatever' });
  await ws.waitFor((m) => m.type === 'error');
  const before = ws.messages.length;
  session.hold(true);
  await s.advance(5 * 60_000);
  const stats = session.stats();
  assert.ok(stats.events > 0, '逐筆排在佇列裡');
  session.hold(false);
  await waitUntil(() => session.stats().queued === 0, '恢復之後佇列送完');
  await waitUntil(() => ws.messages.length >= before + stats.queued, '恢復之後收到排著的每一則');
  const after = ws.messages.slice(before);
  checkOrder(ws.messages);
  assert.equal(after.filter((m) => m.type === 'data' && (m.stream as string).startsWith('trade|')).length, stats.events, '逐筆一筆不少');
  assert.equal(after.filter((m) => m.stream === `snapshot|${id}|regular`).length, 1, '快照只留最新一筆');
  assert.ok(after.filter((m) => m.stream === `book|${id}|regular`).length <= 1, '五檔只留最新一筆');
  const starts = after.filter((m) => m.stream === `bar|${id}|regular|1m`).map((m) => (m.data as { start: number }).start);
  assert.equal(new Set(starts).size, starts.length, '每根 K 棒一筆');
  for (let minute = 31; minute <= 34; minute++) assert.ok(starts.includes(at(`09:${minute}:00`)), `09:${minute} 的 K 棒在`);
  ws.close();
});

test('4-9 佇列到上限（逐筆的筆數、或沒送出的位元組）時連線被斷掉（1013），不默默丟掉', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { maxEvents: 5, silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const ws = await connected(s, cookie);
  const id = s.sim.market.instruments[4]!.id;
  await subscribe(s, ws, id);
  s.http.sessions()[0]!.hold(true);
  await s.advance(5 * 60_000);
  assert.equal(await ws.waitClosed('逐筆超過上限時斷線'), 1013);
  assert.equal(s.http.sessions().length, 0);

  const small = await startServer(t, { start: at('09:30:00'), sessionLimits: { maxBytes: 4096 } });
  const other = await small.pair();
  const ws2 = await connected(small, other.cookie);
  small.http.sessions()[0]!.hold(true);
  // 「先送的」佇列（subscribed、最新的一筆、補的那一段）超過 4 KB：一次訂 40 檔。
  ws2.send({ type: 'subscribe', purpose: 'viewing', instruments: small.sim.market.instruments.slice(0, 40).map((i) => i.id) });
  assert.equal(await ws2.waitClosed('沒送出的位元組超過上限時斷線'), 1013);
});

test('4-9 重連時帶 resume：世代相同、在保留範圍內的補齊、沒有重複；補的時候到的新成交排在後面', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  const id = s.sim.market.instruments[4]!.id;
  const stream = `trade|${id}|regular`;
  const first = await connected(s, cookie);
  await subscribe(s, first, id);
  await s.advance(30_000);
  await waitUntil(() => dataOf(first, stream).length > 2, '斷線之前收到 3 筆以上的成交');
  const positions = checkOrder(first.messages);
  const last = positions.get(stream)!;
  first.close();
  await first.waitClosed('裝置關掉連線');
  // 斷線的時候：還有別的裝置要這一檔（不然退訂），成交照樣進匯流排。
  s.core.setDemand('keeper', 'viewing', [id]);
  await s.advance(30_000);
  const missed = s.core.bus.stream(stream)!.seq - last.seq;
  assert.ok(missed > 0, '斷線時有成交');

  const second = await connected(s, cookie);
  const session = s.http.sessions().find((x) => x.stats().streams === 0)!;
  session.hold(true);
  second.send({ type: 'resume', purpose: 'viewing', instruments: [id], streams: [{ stream, generation: last.generation, seq: last.seq }] });
  await waitUntil(() => session.stats().streams > 0, 'resume 訂下去');
  // 補的那一段排好之後、送出去之前，又到了新的成交。
  await s.advance(20_000);
  const newer = s.core.bus.stream(stream)!.seq - last.seq - missed;
  assert.ok(newer > 0, '補的時候到了新的成交');
  session.hold(false);
  await waitUntil(() => dataOf(second, stream).length >= missed + newer, '補的與新的成交都收到');
  checkOrder(second.messages, new Map([[stream, last]]));
  const seqs = dataOf(second, stream).map((m) => (m.data as { seq: number }).seq);
  assert.deepEqual(seqs, Array.from({ length: missed + newer }, (_, i) => last.seq + 1 + i), '補的在前、新的在後，不重複不漏');
  assert.ok(!second.messages.some((m) => m.type === 'reset'));
  // 補完之後有一則 subscribed，位置是補到的最後一筆，排在新的成交前面（裝置靠它知道訂上了：第 5 段第一輪審查 R1-M1）
  const streamMessages = second.messages.filter((m) => m.stream === stream || (m.type === 'subscribed' && (m.streams as { stream: string }[]).some((e) => e.stream === stream)));
  const where = streamMessages.findIndex((m) => m.type === 'subscribed');
  assert.equal(where, missed, 'subscribed 在補的那一段之後、新的之前');
  assert.deepEqual((streamMessages[where]!.streams as { stream: string; seq: number }[]).find((e) => e.stream === stream)!.seq, last.seq + missed);
  second.close();
});

test('重連時 resume、斷線期間一筆成交都沒有：照樣收到 subscribed（第 5 段第一輪審查 R1-M1）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  const id = s.sim.market.instruments[4]!.id;
  const stream = `trade|${id}|regular`;
  const first = await connected(s, cookie);
  await subscribe(s, first, id);
  await s.advance(30_000);
  await waitUntil(() => dataOf(first, stream).length > 0, '斷線之前收到成交');
  const last = checkOrder(first.messages).get(stream)!;
  first.close();
  await first.waitClosed('裝置關掉連線');
  s.core.setDemand('keeper', 'viewing', [id]);
  await s.settle();
  assert.equal(s.core.bus.stream(stream)!.seq, last.seq, '斷線期間沒有成交');
  const second = await connected(s, cookie);
  second.send({ type: 'resume', purpose: 'viewing', instruments: [id], streams: [{ stream, generation: last.generation, seq: last.seq }] });
  const m = await second.waitFor((x) => x.type === 'subscribed' && (x.streams as { stream: string }[]).some((e) => e.stream === stream));
  assert.deepEqual((m.streams as { stream: string; generation: string; seq: number }[]).find((e) => e.stream === stream), { stream, generation: last.generation, seq: last.seq });
  assert.equal(dataOf(second, stream).length, 0);
  second.close();
});

test('4-9 要補的加起來超過上限的一半：放不下的那幾條改送 reset、連線不斷，之後每條都跟上最新的成交（R1-M2）', async (t) => {
  // 上限 24 KB：預算 12 KB，一則逐筆約 300 多位元組，一條補不了幾十筆。
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { maxBytes: 24 * 1024, silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const ids = [4, 5, 6].map((i) => s.sim.market.instruments[i]!.id);
  const streams = ids.map((id) => `trade|${id}|regular`);
  const first = await connected(s, cookie);
  first.send({ type: 'subscribe', purpose: 'viewing', instruments: ids });
  await s.settle();
  await s.advance(10_000);
  await waitUntil(() => streams.every((st) => dataOf(first, st).length > 0), '三檔都收到成交');
  const positions = checkOrder(first.messages);
  first.close();
  await first.waitClosed('裝置關掉連線');
  s.core.setDemand('keeper', 'viewing', ids);
  // 斷線的時候漏了很多筆：三條加起來遠超過預算。
  await s.advance(180_000);
  const missed = streams.map((st, i) => s.core.bus.stream(st)!.seq - positions.get(st)!.seq);
  assert.ok(missed.every((n) => n > 0));

  const second = await connected(s, cookie);
  second.send({ type: 'resume', purpose: 'viewing', instruments: ids, streams: streams.map((stream) => ({ stream, ...positions.get(stream)! })) });
  await s.settle();
  await s.advance(5_000);
  await waitUntil(() => streams.every((st) => dataOf(second, st).length > 0 || second.messages.some((m) => m.type === 'reset' && m.stream === st)), '每一條補了或收到 reset');
  assert.equal(second.isClosed(), false, '連線沒被斷掉');
  checkOrder(second.messages, positions);
  const resets = streams.filter((st) => second.messages.some((m) => m.type === 'reset' && m.stream === st));
  assert.ok(resets.length > 0, '放不下的改送 reset');
  for (const st of streams) {
    if (resets.includes(st)) continue;
    // 補了的那一條從斷線的位置一筆不漏地接上（checkOrder 已經驗連續）。
    assert.equal((dataOf(second, st)[0]!.data as { seq: number }).seq, positions.get(st)!.seq + 1);
  }
  // 再過一段時間：每一條都照常收到新資料，跟上匯流排的最新一筆（模擬行情有的檔 20 秒只成交一兩筆，不看筆數）。
  await s.advance(20_000);
  const lastSeq = (st: string) => (dataOf(second, st).at(-1)?.data as { seq: number } | undefined)?.seq;
  assert.ok(streams.every((st, i) => s.core.bus.stream(st)!.seq > positions.get(st)!.seq + missed[i]!), '斷線之後每一條都有新的成交');
  await waitUntil(() => streams.every((st) => lastSeq(st) === s.core.bus.stream(st)!.seq), '每一條都收到匯流排上最新的成交');
  checkOrder(second.messages, positions);
  second.close();
});

test('一種用途超過上限的 subscribe 整則拒絕：原本訂著的不動（R1-S3）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { maxInstruments: 2, silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const ws = await connected(s, cookie);
  const [a, b, c] = [4, 5, 6].map((i) => s.sim.market.instruments[i]!.id);
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [a, b] });
  await s.settle();
  const session = s.http.sessions()[0]!;
  const streams = session.stats().streams;
  assert.ok(streams > 0);
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [b, c] });
  await ws.waitFor((m) => m.type === 'error' && m.code === 'tooMany');
  // 再送一則不改什麼的訂閱：會重算要收哪些資料流。原本的 a、b 都還在。
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [a] });
  await s.settle();
  assert.equal(session.stats().streams, streams);
  await s.advance(10_000);
  await waitUntil(() => dataOf(ws, `trade|${b}|regular`).length > 0, '原本訂著的 b 照樣收到成交');
  assert.equal(dataOf(ws, `trade|${c}|regular`).length, 0);
  ws.close();
});

test('退訂時「先送的」佇列裡那條還沒送的一起丟掉：同一條連線退訂之後再 resume 不重複（R1-S4）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const id = s.sim.market.instruments[4]!.id;
  const stream = `trade|${id}|regular`;
  s.core.setDemand('keeper', 'viewing', [id]);
  await s.settle();
  retainFor(s, [stream]);
  await s.advance(10_000);
  const from = { generation: s.core.bus.stream(stream)!.generation, seq: 0 };
  await s.advance(10_000);
  const ws = await connected(s, cookie);
  const session = s.http.sessions()[0]!;
  session.hold(true);
  const resume = { type: 'resume', purpose: 'viewing', instruments: [id], streams: [{ stream, ...from }] };
  ws.send(resume);
  await waitUntil(() => session.stats().frontBytes > 0, '補的那一段排進「先送的」佇列');
  ws.send({ type: 'unsubscribe', purpose: 'viewing', instruments: [id] });
  await waitUntil(() => session.stats().streams === 0, '退訂生效');
  assert.equal(session.stats().frontBytes, 0, '退掉的那條還沒送的丟掉了');
  ws.send(resume);
  await waitUntil(() => session.stats().streams > 0, '再 resume 訂下去');
  session.hold(false);
  const total = s.core.bus.stream(stream)!.seq;
  await waitUntil(() => dataOf(ws, stream).length >= total, '補的成交都收到');
  checkOrder(ws.messages, new Map([[stream, from]]));
  ws.close();
});

test('4-9 超出範圍的 resume（世代不同、流水號比現在還新）收到 reset，之後的資料是新的世代', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  const id = s.sim.market.instruments[4]!.id;
  const stream = `trade|${id}|regular`;
  s.core.setDemand('keeper', 'viewing', [id]);
  await s.settle();
  await s.advance(20_000);
  const now = s.core.bus.stream(stream)!;
  for (const from of [{ generation: 'ffffffff.1', seq: 1 }, { generation: now.generation, seq: now.seq + 100 }, { generation: now.generation, seq: -1 }]) {
    const ws = await connected(s, cookie);
    ws.send({ type: 'resume', purpose: 'viewing', instruments: [id], streams: [{ stream, ...from }] });
    const reset = await ws.waitFor((m) => m.type === 'reset' && m.stream === stream);
    assert.equal(reset.generation, now.generation);
    await s.advance(10_000);
    checkOrder(ws.messages);
    ws.close();
  }
});

test('4-9 四種換世代（保留時間過了又重訂、來源斷線後重連、換日、伺服器重開）都收到 reset，從來不會跨世代接起來', async (t) => {
  // 時鐘一步走 60 秒（裝置的 pong 來不及在下一步之前到）：這個測試不看「多久沒收到訊息」。
  const s = await startServer(t, { start: at('10:28:00'), sim: { disconnect: { at: '10:30:30', seconds: 60 } }, core: { retentionMicros: 60_000_000 }, sessionLimits: { silenceMs: 48 * 3600_000 } });
  const { cookie } = await s.pair();
  const id = s.sim.market.instruments[4]!.id;
  const stream = `trade|${id}|regular`;
  const ws = await connected(s, cookie);
  await subscribe(s, ws, id);
  await s.advance(60_000);
  const g1 = checkOrder(ws.messages).get(stream)!;
  // 保留時間過了又重訂：同一條連線退訂、等過保留時間再訂，拿到新的世代；用舊的位置 resume 是 reset。
  ws.send({ type: 'unsubscribe', purpose: 'viewing', instruments: [id] });
  await s.advance(2 * 60_000, 2000);
  await s.settle();
  ws.send({ type: 'resume', purpose: 'viewing', instruments: [id], streams: [{ stream, generation: g1.generation, seq: g1.seq }] });
  const reset1 = await ws.waitFor((m) => m.type === 'reset' && m.stream === stream && m.generation !== g1.generation);
  // 來源斷線後重連（10:30:30 起 60 秒）：開著的連線收到 reset。
  await s.advance(3 * 60_000, 2000);
  await ws.waitFor((m) => m.type === 'reset' && m.stream === stream && m.generation !== reset1.generation);
  // 換日（隔天 08:00）：收到 reset。
  const beforeRoll = ws.messages.filter((m) => m.type === 'reset').length;
  s.clock.set(at('13:40:00'));
  await s.advance(at('08:00:30', '2026-12-02') - s.clock.now() > 0 ? (at('08:00:30', '2026-12-02') - s.clock.now()) / 1000 : 0, 60_000);
  await s.settle();
  assert.ok(ws.messages.filter((m) => m.type === 'reset').length > beforeRoll, '換日收到 reset');
  assert.equal(ws.isClosed(), false);
  await s.advance(at('09:01:00', '2026-12-02') - s.clock.now() > 0 ? (at('09:01:00', '2026-12-02') - s.clock.now()) / 1000 : 0, 5000);
  const last = checkOrder(ws.messages).get(stream)!;
  ws.close();
  await ws.waitClosed('裝置關掉連線');
  // 伺服器重開：用重開前的位置 resume 是 reset。
  const dir = s.dir;
  await s.stop('test');
  const again = await startServer(t, { dir, start: at('09:02:00', '2026-12-02') });
  const ws2 = await connected(again, cookie);
  ws2.send({ type: 'resume', purpose: 'viewing', instruments: [id], streams: [{ stream, generation: last.generation, seq: last.seq }] });
  const reset4 = await ws2.waitFor((m) => m.type === 'reset' && m.stream === stream);
  assert.notEqual((reset4.generation as string).split('.')[0], last.generation.split('.')[0]);
  await again.advance(10_000);
  checkOrder(ws2.messages);
  ws2.close();
});

test('4-11 裝置送來超過 64 KB 的訊息（宣告的長度一超過就斷）、二進位、沒有遮罩、看不懂的 JSON、不合法的 UTF-8 都讓連線斷掉', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const cases: [string, (ws: WsClient) => void, number][] = [
    ['超過 64 KB', (ws) => ws.sendFrame(1, Buffer.alloc(64 * 1024 + 1, 0x20)), 1009],
    ['宣告超過、還沒送完', (ws) => ws.sendFrame(1, Buffer.alloc(10, 0x20), { declaredLength: 1 << 20 }), 1009],
    ['分段加起來超過', (ws) => { ws.sendFrame(1, Buffer.alloc(40 * 1024, 0x20), { fin: false }); ws.sendFrame(0, Buffer.alloc(40 * 1024, 0x20)); }, 1009],
    ['二進位', (ws) => ws.sendFrame(2, Buffer.from([1, 2, 3])), 1003],
    ['沒有遮罩', (ws) => ws.sendFrame(1, Buffer.from('{}'), { mask: false }), 1002],
    ['看不懂的 JSON', (ws) => ws.sendFrame(1, Buffer.from('not json')), 1008],
    // JSON 看得懂、但不是物件（第一輪審查：拿掉 null 的檢查，送 null 會讓整個伺服器關機）。
    ...['null', '[]', '1', '"x"', 'true'].map((text): [string, (ws: WsClient) => void, number] => [`JSON 不是物件：${text}`, (ws) => ws.sendFrame(1, Buffer.from(text)), 1008]),
    ['不合法的 UTF-8', (ws) => ws.sendFrame(1, Buffer.from([0x7b, 0xff, 0x7d])), 1007],
    ['控制框太長', (ws) => ws.sendFrame(9, randomBytes(126)), 1002],
  ];
  for (const [what, send, code] of cases) {
    const ws = await connected(s, cookie);
    send(ws);
    assert.equal(await ws.waitClosed(what), code, what);
  }
  // 64 KB 以內照常。
  const ok = await connected(s, cookie);
  ok.send({ type: 'ping', t: 1, pad: 'x'.repeat(60 * 1024) });
  assert.deepEqual(await ok.waitFor((m) => m.type === 'pong'), { type: 'pong', t: 1, now: s.clock.now() });
  // 上限是一則訊息的，不是整條連線累計的：同一條連線再送三則 30 KB（加起來超過 64 KB）照常。
  for (let i = 2; i <= 4; i++) ok.send({ type: 'ping', t: i, pad: 'x'.repeat(30_000) });
  await ok.waitFor((m) => m.type === 'pong' && m.t === 4);
  assert.equal(ok.isClosed(), false);
  ok.close();
});

test('WebSocket 的上限：一則訊息超過 1,024 段（空的接續框也算）用 1009 關掉；送不出去的超過上限時不再回 pong、關掉連線（R1-S5）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { maxBytes: 64 * 1024, silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  // 剛好 1,024 段（第一段、1,022 個空的接續框、最後一段）照常；1,025 段用 1009 關掉（R2-N2：釘住邊界）。
  const text = JSON.stringify({ type: 'ping', t: 1 });
  const send = (ws: Awaited<ReturnType<typeof connected>>, frames: number) => {
    ws.sendFrame(1, Buffer.from(text.slice(0, 1)), { fin: false });
    for (let i = 0; i < frames - 2; i++) ws.sendFrame(0, Buffer.alloc(0), { fin: false });
    ws.sendFrame(0, Buffer.from(text.slice(1)), { fin: true });
  };
  const ok = await connected(s, cookie);
  send(ok, 1024);
  await ok.waitFor((m) => m.type === 'pong');
  ok.close();
  const frag = await connected(s, cookie);
  send(frag, 1025);
  // 自己帶時限：上限被改大時，這裡是「沒關掉」而不是等到整個測試逾時。
  assert.equal(await frag.waitClosed('1,025 段的訊息'), 1009);

  // 裝置不讀、一直送 ping：回的 pong 塞在伺服器那邊，超過上限就斷，不無限排隊。
  const flood = await connected(s, cookie);
  flood.pause();
  const before = s.http.sessions().length;
  const payload = Buffer.alloc(125, 1);
  for (let round = 0; round < 400 && s.http.sessions().length === before; round++) {
    for (let i = 0; i < 500; i++) flood.sendFrame(0x9, payload);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(await until(() => s.http.sessions().length < before, 10_000), '連線被關掉');
  // 關閉框排在塞住的 pong 後面送不到，1 秒後直接切斷：裝置那邊只看到連線斷了。
  flood.resume();
  await flood.waitClosed('塞住的連線被切斷');
});

test('自選股：WebSocket 的指令帶 op_id 回結果，改好之後推給所有連著的裝置；ping 有回應，30 秒沒收到任何訊息就斷線', async (t) => {
  const s = await startServer(t);
  const a = await s.pair();
  const b = await s.pair();
  const wsA = await connected(s, a.cookie, false);
  const wsB = await connected(s, b.cookie, false);
  const id = s.sim.market.instruments[2]!.id;
  const groupId = 'g-test';
  wsA.send({ type: 'watchlist.command', opId: 'op-0', command: { op: 'createGroup', groupId, name: '測試' } });
  await wsA.waitFor((m) => m.type === 'watchlist.result' && m.opId === 'op-0');
  wsA.send({ type: 'watchlist.command', opId: 'op-1', command: { op: 'add', groupId, instrument: id } });
  const result = await wsA.waitFor((m) => m.type === 'watchlist.result' && m.opId === 'op-1');
  assert.equal(result.opId, 'op-1');
  assert.equal((result.result as { ok: boolean }).ok, true, JSON.stringify(result));
  await wsB.waitFor((m) => m.type === 'watchlist.change');
  // ping：每 15 秒一次；裝置一直沒回，30 秒就斷線。
  wsA.send({ type: 'ping', t: 42 });
  assert.deepEqual(await wsA.waitFor((m) => m.type === 'pong'), { type: 'pong', t: 42, now: s.clock.now() }, 'pong 帶行情時鐘');
  await s.advance(15_000);
  await wsB.waitFor((m) => m.type === 'ping');
  wsB.send({ type: 'pong', t: 0 });
  await s.advance(15_000);
  await s.advance(15_000);
  assert.equal(await wsA.waitClosed('30 秒沒收到 A 的訊息'), 1001, '30 秒沒收到 A 的訊息');
  assert.equal(wsB.isClosed(), false, 'B 有回，還開著');
  wsB.close();
});


// ---- 第 4 段第一輪審查 R1-S10、第二輪 R2-N2：改壞了沒有測試在看的地方 ----

/** 一則 data 訊息送出去的位元組（協定的格式：{type:'data', stream, generation, data}）。 */
const dataBytes = (d: { stream: string; generation: string; data: unknown }) => Buffer.byteLength(JSON.stringify({ type: 'data', stream: d.stream, generation: d.generation, data: d.data }));

test('新訂的「狀態」資料流（快照、五檔、K 棒）：subscribed 之後馬上先送最新的一筆，不等下一筆（R1-S10）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  const id = s.sim.market.instruments[4]!.id;
  s.core.setDemand('keeper', 'viewing', [id]);
  await s.settle();
  await s.advance(10_000);
  await s.settle();
  const streams = [`snapshot|${id}|regular`, `book|${id}|regular`, `bar|${id}|regular|1m`];
  const latest = streams.map((stream) => s.core.bus.latest(stream));
  for (const [i, l] of latest.entries()) assert.ok(l, `${streams[i]} 已經有資料`);
  const ws = await connected(s, cookie);
  // 之後時鐘不走：沒有新的資料，收到的只能是訂的時候先送的那一筆。
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [id] });
  for (const [i, stream] of streams.entries()) {
    const m = await ws.waitFor((x) => x.type === 'data' && x.stream === stream);
    assert.equal((m.data as { seq: number }).seq, latest[i]!.seq, `${stream} 是最新的那一筆`);
    assert.equal(m.generation, latest[i]!.generation);
  }
  checkOrder(ws.messages);
  assert.equal(dataOf(ws, `trade|${id}|regular`).length, 0, '逐筆不補舊的（沒帶 resume）');
  ws.close();
});

test('歷史 K 補好前面幾分鐘之後才新訂：先送的 K 棒是形成中的那一根（還沒寫進資料庫），不是剛補的舊的那一根；流水號不倒退', async (t) => {
  // 時鐘走得比裝置回 pong 快：這個測試不看「多久沒收到訊息」，那一台被斷線的話盤中就不補了。
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const id = s.sim.market.instruments[4]!.id;
  const stream = `bar|${id}|regular|1m`;
  // 直接看匯流排推了什麼、照什麼順序：裝置收到的會晚到，拿它決定時鐘要不要再走，會多走出一筆形成中的。
  const pushed = s.core.bus.attach();
  pushed.subscribe(stream);
  const seen: { start: number; source: string }[] = [];
  const collect = () => { for (const item of pushed.take()) if (item.type === 'data') seen.push(item.data as { start: number; source: string }); };
  // 先開一台看著：09:30 才開始收，09:00～09:30 是缺口，09:31:02 用歷史 K 補（補的那幾根在形成中的那一根之後才推）
  const watcher = await connected(s, cookie);
  await subscribe(s, watcher, id);
  await s.advance(62_000);
  // 歷史 K 存好帳才查，要等真的時間；時鐘停著等，中間不會有新的成交。
  await waitUntil(() => { collect(); return seen.some((b) => b.source !== 'core'); }, '前面幾分鐘用歷史 K 補了');
  assert.notEqual(seen.at(-1)!.source, 'core', '最後推的是歷史 K（較舊的那一根）');
  const newest = Math.max(...seen.map((b) => b.start));
  assert.equal(newest, at('09:31:00'), '形成中的那一根已經推過');
  assert.ok(seen.at(-1)!.start < newest);
  // 時鐘不再走：沒有下一筆成交。新訂的這台先拿到的要是 start 最晚的那一根。
  const ws = await connected(s, cookie);
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [id] });
  const first = await ws.waitFor((x) => x.type === 'data' && x.stream === stream);
  assert.equal((first.data as { start: number }).start, newest, '先送的是形成中的那一根');
  checkOrder(ws.messages);
  watcher.close();
  ws.close();
});

test('一種用途的上限：重訂已經訂著的不算新的一檔，不會被拒（R2-N2）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { maxInstruments: 2, silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const ws = await connected(s, cookie);
  const [a, b, c] = [4, 5, 6].map((i) => s.sim.market.instruments[i]!.id);
  // 先有人訂著、時間往前走：快照、五檔、K 棒都有最新的一筆，重訂時才有東西可以重送（第二輪審查）。
  s.core.setDemand('keeper', 'viewing', [a!, b!]);
  await s.settle();
  await s.advance(60_000);
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [a, b] });
  ws.send({ type: 'ping', t: 0 });
  await ws.waitFor((m) => m.type === 'pong' && m.t === 0);
  assert.ok(ws.messages.some((m) => m.type === 'data'), '前提：第一次訂閱有收到最新一筆');
  const before = ws.messages.length;
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [a, b] });
  ws.send({ type: 'ping', t: 1 });
  await ws.waitFor((m) => m.type === 'pong' && m.t === 1);
  // 重訂已經訂著的：那幾條不再送一次 subscribed 與最新一筆（裝置不會收到重複的）。
  const again = ws.messages.slice(before).filter((m) => m.type === 'subscribed' || m.type === 'data');
  assert.deepEqual(again.map((m) => m.type === 'data' ? `data ${String(m.stream)}` : 'subscribed'), [], '重訂之後沒有重送');
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [b] });
  // 別的用途各自算：preload 也可以訂 2 檔。
  ws.send({ type: 'subscribe', purpose: 'preload', instruments: [b, c] });
  ws.send({ type: 'ping', t: 2 });
  await ws.waitFor((m) => m.type === 'pong' && m.t === 2);
  assert.deepEqual(ws.messages.filter((m) => m.type === 'error'), [], '沒有被拒');
  // 真的多一檔才拒絕。
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [c] });
  await ws.waitFor((m) => m.type === 'error' && m.code === 'tooMany');
  ws.close();
});

test('resume 補的預算是上限的一半、幾條加起來算：第一條放得下照樣補，加上第二條超過就改送 reset（R2-N2）', async (t) => {
  // 上限 128 KB、預算 64 KB。第一條要補的約 56 KB（上限的 0.44）、第二條約 14 KB（0.11）：第一條放得下；
  // 兩條加起來約 70 KB（0.55），超過預算。預算改成上限的 0.4 第一條就放不下，改成 0.66、整個上限，或每條各算不累計，
  // 第二條就會補：這幾種改壞都讓這個測試失敗（第一輪審查：原本兩條各 22 KB，只把預算夾在 0.35～0.69 之間）。
  const MAX = 128 * 1024;
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { maxBytes: MAX, silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const ids = [4, 5].map((i) => s.sim.market.instruments[i]!.id).sort();
  const streams = ids.map((id) => `trade|${id}|regular`);
  const targets = [Math.round(0.44 * MAX), Math.round(0.11 * MAX)];
  s.core.setDemand('keeper', 'viewing', ids);
  await s.settle();
  retainFor(s, streams);
  // 保留的成交要夠補（每條一筆約 300 多位元組）。
  for (let i = 0; i < 60 && !streams.every((st, k) => retainedBytes(st) > targets[k]! + 4096); i++) await s.advance(30_000);
  function retainedBytes(stream: string) {
    const now = s.core.bus.stream(stream);
    const replay = now && s.core.bus.replay(stream, now.generation, 0);
    return replay?.ok ? replay.items.reduce((sum, d) => sum + dataBytes(d), 0) : 0;
  }
  // 每條從「後面加起來剛好超過目標」的那一筆開始補。
  const from = new Map<string, Position>();
  const sizes: number[] = [];
  streams.forEach((stream, k) => {
    const now = s.core.bus.stream(stream)!;
    const replay = s.core.bus.replay(stream, now.generation, 0);
    assert.ok(replay.ok, `${stream} 從頭補得到（保留的還沒被擠掉）`);
    let bytes = 0;
    let at = replay.items.length;
    while (at > 0 && bytes < targets[k]!) bytes += dataBytes(replay.items[--at]!);
    from.set(stream, { generation: now.generation, seq: replay.items[at]!.seq - 1 });
    sizes.push(bytes);
  });
  // 前提：第一條加上其他先送的訊息（幾 KB）放得下預算、超過上限的 0.4；兩條加起來超過預算、不到上限的 0.66。
  const [s1, s2] = sizes as [number, number];
  assert.ok(s1 > 0.4 * MAX && s1 + 6 * 1024 <= MAX / 2, `第一條 ${s1} 位元組`);
  assert.ok(s1 + s2 > MAX / 2 && s1 + s2 + 6 * 1024 < 0.66 * MAX, `兩條 ${s1 + s2} 位元組`);

  const ws = await connected(s, cookie);
  ws.send({ type: 'resume', purpose: 'viewing', instruments: ids, streams: streams.map((stream) => ({ stream, ...from.get(stream)! })) });
  const [first, second] = streams as [string, string];
  const end = (stream: string) => s.core.bus.stream(stream)!.seq;
  await ws.waitFor((m) => m.type === 'subscribed' && (m.streams as { stream: string }[]).some((e) => e.stream === first));
  await ws.waitFor((m) => m.type === 'reset' && m.stream === second);
  checkOrder(ws.messages, from);
  assert.deepEqual(dataOf(ws, first).map((m) => (m.data as { seq: number }).seq), Array.from({ length: end(first) - from.get(first)!.seq }, (_, i) => from.get(first)!.seq + 1 + i), '第一條整段補齊');
  assert.equal(dataOf(ws, second).length, 0, '第二條沒有補');
  const reset = ws.messages.find((m) => m.type === 'reset' && m.stream === second)!;
  assert.equal(reset.seq, end(second), 'reset 帶目前的流水號');
  assert.equal(ws.isClosed(), false);
  ws.close();
});

test('退訂其中一條：「先送的」佇列只丟那一條的，別條與不屬於資料流的（pong）留著、順序不變，位元組照實扣（R2-N2）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const [a, b] = [4, 5].map((i) => s.sim.market.instruments[i]!.id).sort() as [string, string];
  const [sa, sb] = [`trade|${a}|regular`, `trade|${b}|regular`];
  s.core.setDemand('keeper', 'viewing', [a, b]);
  await s.settle();
  retainFor(s, [sa, sb]);
  await s.advance(10_000);
  const from = new Map<string, Position>([sa, sb].map((st) => [st, { generation: s.core.bus.stream(st)!.generation, seq: 0 }]));
  await s.advance(10_000);
  const total = s.core.bus.stream(sb)!.seq;
  assert.ok(total > 0 && s.core.bus.stream(sa)!.seq > 0, '兩條都有成交');
  const ws = await connected(s, cookie);
  const session = s.http.sessions()[0]!;
  session.hold(true);
  ws.send({ type: 'resume', purpose: 'viewing', instruments: [a, b], streams: [sa, sb].map((stream) => ({ stream, ...from.get(stream)! })) });
  ws.send({ type: 'ping', t: 7 });
  await waitUntil(() => session.stats().streams === 8, '兩檔的 8 條資料流都訂下去');
  ws.send({ type: 'unsubscribe', purpose: 'viewing', instruments: [a] });
  await waitUntil(() => session.stats().streams === 4, '退掉 a 的 4 條');
  session.hold(false);
  await waitUntil(() => dataOf(ws, sb).length >= total && ws.messages.some((m) => m.type === 'pong'), 'b 補的成交與 pong 都收到');
  // a 的什麼都沒送（補的、subscribed、最新一筆都丟了）。
  const mentionsA = (m: Message) => String(m.stream ?? '').includes(`|${a}|`) || (m.type === 'subscribed' && (m.streams as { stream: string }[]).some((e) => e.stream.includes(`|${a}|`)));
  assert.deepEqual(ws.messages.filter(mentionsA), [], 'a 的都丟掉了');
  // b 的照順序一筆不少；pong 在 b 補的那一段之後（排的順序沒變）。
  checkOrder(ws.messages, new Map([[sb, from.get(sb)!]]));
  assert.deepEqual(dataOf(ws, sb).map((m) => (m.data as { seq: number }).seq), Array.from({ length: total }, (_, i) => i + 1));
  const lastB = ws.messages.lastIndexOf(dataOf(ws, sb).at(-1)!);
  assert.ok(ws.messages.findIndex((m) => m.type === 'pong') > lastB, 'pong 照原本的位置，在 b 補的那一段之後');
  await waitUntil(() => session.stats().frontBytes === 0, '送完之後「先送的」佇列的位元組歸零（丟掉的那幾則照實扣掉）');
  ws.close();
});

test('WebSocket 的 ping：送不出去（背壓）但還沒到上限時照常回 pong，不斷線（R2-N2）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const ws = await connected(s, cookie);
  const session = s.http.sessions()[0]!;
  ws.pause();
  // 一直送 ping、自己不讀：伺服器回的 pong 塞住。每送一批就排一則控制訊息，排不出去（留在「先送的」佇列）就是背壓了。
  const payload = Buffer.alloc(125, 1);
  let sent = 0;
  let probes = 0;
  // 最多送 20 秒（真實時間）：機器快慢不同，數輪數的話慢的機器可能還沒塞住就停了。
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && session.stats().frontBytes === 0 && !ws.isClosed()) {
    for (let i = 0; i < 200; i++) { ws.sendFrame(0x9, payload); sent++; }
    await new Promise((resolve) => setTimeout(resolve, 5));
    session.sendControl({ type: 'probe' });
    probes++;
  }
  assert.ok(session.stats().frontBytes > 0, '伺服器那邊送不出去了');
  assert.equal(ws.isClosed(), false, '背壓還沒到上限：沒斷線');
  // 背壓中再送幾個 ping。
  for (let i = 0; i < 10; i++) { ws.sendFrame(0x9, payload); sent++; }
  await new Promise((resolve) => setTimeout(resolve, 50));
  ws.resume();
  await waitUntil(() => ws.pongs === sent || ws.isClosed(), `收到 ${sent} 個 pong`, 15_000);
  assert.equal(ws.closeCode(), undefined, '伺服器沒有送關閉框');
  assert.equal(ws.pongs, sent, '每個 ping 都回了 pong');
  await waitUntil(() => ws.messages.filter((m) => m.type === 'probe').length === probes, '排著的控制訊息都送到');
  ws.close();
});

test('WebSocket 關閉：裝置不回關閉框時伺服器 1 秒後直接切斷；送出關閉框之後收到的框一律不處理（R1-S10）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00'), sessionLimits: { silenceMs: 3600_000 } });
  const { cookie } = await s.pair();
  const id = s.sim.market.instruments[4]!.id;
  const demanded: string[] = [];
  const setDemand = s.core.setDemand.bind(s.core);
  s.core.setDemand = (device, purpose, instruments) => { if (instruments.length > 0) demanded.push(device); setDemand(device, purpose, instruments); };
  const subscribeFrame = Buffer.from(JSON.stringify({ type: 'subscribe', purpose: 'viewing', instruments: [id] }));

  // 伺服器先關（裝置送了二進位）：裝置不回關閉框、自己這邊也不關，之後還一直送訂閱。
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie }, answerClose: false });
  await ws.waitFor((m) => m.type === 'hello');
  ws.sendFrame(2, Buffer.from([1]));
  await waitUntil(() => ws.closeCode() !== undefined, '收到伺服器的關閉框');
  assert.equal(ws.closeCode(), 1003);
  const sentAt = Date.now();
  const keepSending = setInterval(() => { if (!ws.isClosed()) ws.sendFrame(1, subscribeFrame); }, 50);
  t.after(() => clearInterval(keepSending));
  await ws.waitClosed('裝置不回關閉框：伺服器 1 秒後切斷', 3000);
  clearInterval(keepSending);
  assert.ok(Date.now() - sentAt < 2500, `${Date.now() - sentAt} 毫秒才切斷`);
  assert.deepEqual(demanded, [], '關閉框之後送來的訂閱沒有處理');

  // 裝置先關：關閉框和一則訂閱在同一段送到，關閉框後面的那則不處理。
  const ws2 = await wsConnect(s.port, { headers: { Cookie: cookie } });
  await ws2.waitFor((m) => m.type === 'hello');
  const frames: Buffer[] = [];
  const capture = ws2.socket.write.bind(ws2.socket);
  ws2.socket.write = ((chunk: Buffer) => { frames.push(Buffer.from(chunk)); return true; }) as typeof ws2.socket.write;
  ws2.sendFrame(8, Buffer.from([0x03, 0xe8]));
  ws2.sendFrame(1, subscribeFrame);
  ws2.socket.write = capture;
  ws2.socket.write(Buffer.concat(frames));
  assert.equal(await ws2.waitClosed('裝置送了關閉框'), 1000, '伺服器照抄關閉代碼');
  assert.deepEqual(demanded, [], '同一段裡關閉框後面的訂閱沒有處理');

  // 對照：同樣的訂閱在正常的連線上會被處理，上面的「沒有處理」不是因為記錄的方式沒接上。
  const ws3 = await connected(s, cookie);
  ws3.sendFrame(1, subscribeFrame);
  await waitUntil(() => demanded.length > 0, '對照：正常的連線送同樣的訂閱有處理');
  ws3.close();
});

test('到價提醒（第一批 4a）：WebSocket 的指令帶 op_id 回結果、推給所有連著的裝置；GET /api/alerts 拿得到', async (t) => {
  const s = await startServer(t);
  const a = await s.pair();
  const b = await s.pair();
  const wsA = await connected(s, a.cookie, false);
  const wsB = await connected(s, b.cookie, false);
  const id = s.sim.market.instruments[2]!.id;
  // 漲幅 9%：模擬行情一開始碰不到。
  const command = { op: 'create', alertId: 'alert-1', instrument: id, condition: 'change.gte', value: 900, daily: true };
  wsA.send({ type: 'alert.command', opId: 'op-a1', command });
  const result = await wsA.waitFor((m) => m.type === 'alert.result' && m.opId === 'op-a1');
  assert.equal((result.result as { ok: boolean }).ok, true, JSON.stringify(result));
  const change = await wsB.waitFor((m) => m.type === 'alert.change');
  assert.deepEqual((change.change as { alerts: { id: string }[] }).alerts.map((x) => x.id), ['alert-1']);
  // 同一個 op_id 再送一次：回一樣的結果，不再推一次變動。
  wsA.send({ type: 'alert.command', opId: 'op-a1', command });
  const again = await wsA.waitFor((m) => m.type === 'alert.result' && m.opId === 'op-a1' && m !== result);
  assert.deepEqual(again.result, result.result);
  const response = await request(s.port, { path: '/api/alerts', headers: { Cookie: a.cookie } });
  assert.equal(response.status, 200);
  const body = JSON.parse(response.body.toString()) as { alerts: { id: string; instrument: string }[]; events: unknown[] };
  assert.deepEqual(body.alerts.map((x) => [x.id, x.instrument]), [['alert-1', id]]);
  assert.deepEqual(body.events, []);
  // 壞掉的指令：回拒絕的原因，連線不斷。
  wsA.send({ type: 'alert.command', opId: 'op-a2', command: { op: 'delete', alertId: 'alert-1', revision: 9 } });
  const stale = await wsA.waitFor((m) => m.type === 'alert.result' && m.opId === 'op-a2');
  assert.deepEqual(stale.result, { ok: false, code: 'staleRevision' });
  wsA.close();
  wsB.close();
});

test('到價提醒（第一批 4b）：觸發的推播帶紀錄的編號、tag、個股頁的網址；手機交回收到的時間換成伺服器的時鐘，各段的時間照順序（B1-4-10）', async (t) => {
  const delivered: { deviceId: string; payload: Record<string, unknown> }[] = [];
  const s = await startServer(t, {
    server: {
      pushTransport: async (subscription, payload) => {
        delivered.push({ deviceId: subscription.deviceId, payload: JSON.parse(Buffer.from(payload).toString('utf8')) as Record<string, unknown> });
        return 'sent';
      },
    },
  });
  const a = await s.pair();
  const keys = { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) };
  const sub = await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: a.cookie }, body: JSON.stringify({ endpoint: 'https://web.push.apple.com/phone', keys }) });
  assert.equal(sub.status, 200);
  const ws = await connected(s, a.cookie, false);
  const id = s.sim.market.instruments[2]!.id;
  const reference = s.core.snapshots.get(id)!.referencePrice;
  const level = reference + 1_000_000; // 碰不到的價位：成交由測試直接交給提醒
  ws.send({ type: 'alert.command', opId: 'op-1', command: { op: 'create', alertId: 'a1', instrument: id, condition: 'price.gte', value: level, daily: false } });
  const created = await ws.waitFor((m) => m.type === 'alert.result' && m.opId === 'op-1');
  const result = created.result as { ok: boolean; alert?: { value: number }; notes?: string[] };
  assert.ok(result.ok && !result.notes?.includes('noPushDevice'), JSON.stringify(result));
  const value = result.alert!.value;
  const ts = s.clock.now();
  s.clock.set(ts + 300_000);
  s.core.alerts.onTrade({ type: 'trade', v: 0, source: 'sim', ts, recvTs: ts + 200_000, instrument: id, price: value, size: 1, side: 'buy' });
  await s.core.alerts.idle();
  const event = (await ws.waitFor((m) => m.type === 'alert.event')).event as { id: number };
  assert.equal(delivered.length, 1);
  const payload = delivered[0]!.payload;
  assert.equal(payload.kind, 'alert');
  assert.equal(payload.eventId, event.id);
  assert.equal(payload.tag, `alert:a1:${s.core.tradingDay}`);
  assert.equal(payload.url, `/?instrument=${encodeURIComponent(id)}`);
  // 手機在送出這則的 2 秒前收到推播（裝置的時鐘和伺服器差多少都沒關係），ping 來回 100 毫秒。
  s.clock.set(ts + 5_000_000);
  ws.send({ type: 'alert.received', now: 9_000_000, rtt: 100, receipts: [{ eventId: event.id, at: 8_998_000 }, { eventId: 'x', at: 1 }] });
  await waitUntil(() => s.core.alerts.timings()[0]?.devices[0]?.receivedAt !== undefined, '收到的時間交回了');
  const timing = s.core.alerts.timings()[0]!;
  const device = timing.devices[0]!;
  assert.equal(device.deviceId, a.deviceId);
  assert.equal(device.receivedAt, ts + 5_000_000 - 2_000_000 - 50_000);
  const order = [timing.tradeTs!, timing.recvTs, timing.judgedAt, device.handedAt!, device.respondedAt!, device.receivedAt!];
  assert.deepEqual([...order].sort((x, y) => x - y), order, JSON.stringify(order));
  ws.close();
});

/** 配對一台、訂推播、連上，在一檔碰不到的價位設一條提醒（成交由測試直接交給提醒）。 */
async function alertSetup(s: TestServer, alertId = 'a1') {
  const a = await s.pair();
  const sub = await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: a.cookie }, body: JSON.stringify({ endpoint: `https://web.push.apple.com/${a.deviceId}`, keys: { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) } }) });
  assert.equal(sub.status, 200);
  const ws = await connected(s, a.cookie); // 會回 pong：測試的時鐘一次走好幾十秒，不回會被當成沒聲音斷線
  const id = s.sim.market.instruments[3]!.id;
  const value = s.core.snapshots.get(id)!.referencePrice + 1_000_000;
  ws.send({ type: 'alert.command', opId: `op-${alertId}`, command: { op: 'create', alertId, instrument: id, condition: 'price.gte', value, daily: false } });
  const created = await ws.waitFor((m) => m.type === 'alert.result' && m.opId === `op-${alertId}`);
  const result = created.result as { ok: boolean; alert: { value: number } };
  assert.ok(result.ok, JSON.stringify(created));
  const fire = () => {
    const ts = s.clock.now();
    s.core.alerts.onTrade({ type: 'trade', v: 0, source: 'sim', ts, recvTs: ts, instrument: id, price: result.alert.value, size: 1, side: 'buy' });
  };
  return { a, ws, id, fire };
}

test('到價提醒（第一批 4b）接上伺服器：推播服務一直失敗，照排定的間隔重送，到觸發後 5 分鐘停、紀錄是沒送到', async (t) => {
  const tries: number[] = [];
  let start = 0;
  const s = await startServer(t, { server: { pushTransport: async () => { tries.push(Math.round((s.clock.now() - start) / 1_000_000)); return 'failed'; } } });
  const { ws, fire } = await alertSetup(s);
  start = s.clock.now();
  fire();
  await waitUntil(() => tries.length === 1, '第一次送');
  // 一秒一步，每步等推播佇列送完再走：重送前查訂閱要等背景執行緒，機器忙的時候不等，時鐘會一路走到底，
  // 那次重送就落在 5 分鐘之後（CI 上出現過 [0,7,19,41,83,320]）。
  for (let i = 0; i < 320; i++) {
    await s.advance(1_000);
    await s.push.idle();
  }
  await s.core.alerts.idle();
  // 時鐘一步走 1 秒，實際的間隔只會比排定的長（準確的間隔在 push.test.ts 驗）：
  // 這裡驗接線：有重送（帶了期限）、間隔不比 5、10、20、40 秒短、到觸發後 5 分鐘就停。
  const expected = [5, 10, 20, 40];
  assert.equal(tries[0], 0);
  assert.ok(tries.length >= 6, JSON.stringify(tries));
  tries.slice(1).forEach((at, i) => assert.ok(at - tries[i]! >= expected[Math.min(i, 3)]!, JSON.stringify(tries)));
  assert.ok(tries.at(-1)! <= 300, JSON.stringify(tries));
  const count = tries.length;
  await s.advance(60_000);
  assert.equal(tries.length, count, '5 分鐘後不再送');
  assert.equal((await s.core.alerts.events())[0]!.push, 'failed');
  ws.close();
});

test('到價提醒（第一批 4b）接上伺服器：拿不到即時訂閱 60 秒，推「改用快照」、推 alert.mode、/api/alerts 標出來', async (t) => {
  const delivered: Record<string, unknown>[] = [];
  const s = await startServer(t, { server: { pushTransport: async (_sub, payload) => { delivered.push(JSON.parse(Buffer.from(payload).toString('utf8')) as Record<string, unknown>); return 'sent'; } } });
  const { a, ws, id } = await alertSetup(s);
  await s.settle();
  s.core.subscriptions.setLimit(0);
  await s.advance(62_000);
  const mode = await ws.waitFor((m) => m.type === 'alert.mode');
  assert.deepEqual(mode.snapshotMode, [id]);
  await waitUntil(() => delivered.some((p) => p.kind === 'notice'), '改用快照的通知');
  assert.equal(delivered.find((p) => p.kind === 'notice')!.tag, `alert-mode:${s.core.tradingDay}`);
  const response = await request(s.port, { path: '/api/alerts', headers: { Cookie: a.cookie } });
  assert.deepEqual((JSON.parse(response.body.toString()) as { snapshotMode: string[] }).snapshotMode, [id]);
  ws.close();
});

test('到價提醒（第一批 4b）接上伺服器：關機時還在重送的留在待送，5 分鐘內重開補送一次', async (t) => {
  let fail = true;
  const sent: string[] = [];
  const dir = tempDir(t);
  const s = await startServer(t, { dir, server: { pushTransport: async (_sub, payload) => { if (fail) return 'failed'; sent.push(String((JSON.parse(Buffer.from(payload).toString('utf8')) as { tag: string }).tag)); return 'sent'; } } });
  const { ws, fire } = await alertSetup(s);
  fire();
  await s.advance(6_000);
  ws.close();
  await s.stop('test');
  fail = false;
  const again = await startServer(t, { dir, start: s.clock.now() + 60_000_000, server: { pushTransport: async (_sub, payload) => { sent.push(String((JSON.parse(Buffer.from(payload).toString('utf8')) as { tag: string }).tag)); return 'sent'; } } });
  await again.core.alerts.idle();
  await waitUntil(async () => (await again.core.alerts.events())[0]?.push === 'sent', '重開後補送');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^alert:a1:/);
});

test('到價提醒（第一批 4b）接上伺服器：兩台裝置、一台的推播服務一直失敗，另一台送到時紀錄就是已送（不等那一台重送完）', async (t) => {
  let blocked = '';
  const s = await startServer(t, { server: { pushTransport: async (sub) => (sub.deviceId === blocked ? 'failed' : 'sent') } });
  const other = await s.pair();
  const keys = { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) };
  await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: other.cookie }, body: JSON.stringify({ endpoint: 'https://web.push.apple.com/other', keys }) });
  blocked = other.deviceId;
  const { ws, fire } = await alertSetup(s);
  fire();
  await waitUntil(async () => (await s.core.alerts.events())[0]?.push === 'sent', '一台送到就是已送');
  const timing = s.core.alerts.timings()[0]!;
  assert.equal(timing.devices.filter((d) => d.respondedAt !== undefined).length, 1, '送到的那一台有時間');
  ws.close();
});

test('庫存：連上時送一份（沒有的是 null，先清畫面），變了送給每一台；按「更新」、取消交給伺服器；撤銷的那台馬上斷線，之後的收不到（AC-3-7）', async (t) => {
  const calls: string[] = [];
  let push: (state: HoldingsState | null) => void = () => {};
  const empty: HoldingsState = { accounts: [], positions: [], notCovered: [], collecting: true, refresh: { state: 'idle', last: null, blocked: null } };
  const s = await startServer(t, { server: { commands: (host) => {
    host.holdings({ state: () => empty, onChange: (fn) => { push = fn; }, refresh: () => { calls.push('refresh'); }, cancel: () => { calls.push('cancel'); }, close() {} });
    return {};
  } } });
  const [a, b] = [await s.pair(), await s.pair()];
  const [first, second] = [await connected(s, a.cookie), await connected(s, b.cookie)];
  const states = (ws: WsClient) => ws.messages.filter((m) => m.type === 'holdings').map((m) => m.state);
  await waitUntil(() => states(first).length === 1 && states(second).length === 1, '連上時各送一份');
  assert.deepEqual(states(first), [empty]);
  first.send({ type: 'holdings.refresh' });
  first.send({ type: 'holdings.cancel' });
  await waitUntil(() => calls.length === 2, '伺服器收到');
  assert.deepEqual(calls, ['refresh', 'cancel']);
  await s.devices.revoke(a.deviceId);
  push(null);
  await first.waitClosed('撤銷的那台斷線');
  await waitUntil(() => states(second).length === 2, '沒撤銷的照收');
  assert.deepEqual([states(first).length, states(second)[1]], [1, null]);
  // 沒有接帳務的伺服器：也送，重新連上的裝置才會清掉
  const plain = await startServer(t);
  const ws = await connected(plain, (await plain.pair()).cookie);
  await waitUntil(() => states(ws).length === 1, '沒有帳務的');
  assert.deepEqual(states(ws), [null]);
});

const ANALYSIS: AnalysisState = { revision: 'r1', computing: false, through: '2026-12-01', since: '2026-01-02', dividendsThrough: null, accounts: [], feePlans: [] };

test('交易分析：連上時送狀態，變了送給每一台；回答只給問的那一台；撤銷的收不到；沒有這個功能的伺服器不送，問了回 notReady', async (t) => {
  let push: (state: AnalysisState) => void = () => {};
  const asked: unknown[] = [];
  const s = await startServer(t, { server: { commands: (host) => {
    host.analysis({
      state: () => ANALYSIS, onChange: (fn) => { push = fn; }, commands: {}, close: async () => {},
      query: async (revision, query) => { asked.push([revision, query]); return '{"ok":true,"value":null}'; },
      command: async (command): Promise<AnalysisCommandResult> => { asked.push(command); if (command === 'boom') throw new Error('boom'); return { ok: true }; },
    });
    return {};
  } } });
  const [a, b] = [await s.pair(), await s.pair()];
  const [first, second] = [await connected(s, a.cookie), await connected(s, b.cookie)];
  const of = (ws: WsClient, type: string) => ws.messages.filter((m) => m.type === type);
  await waitUntil(() => of(first, 'analysis').length === 1 && of(second, 'analysis').length === 1, '連上時各送一份');
  assert.deepEqual(of(first, 'analysis')[0], { type: 'analysis', state: ANALYSIS });

  const mark = { op: 'mark', instrument: 'TWSE:000011', mark: null };
  first.send({ type: 'analysis.query', id: 7, revision: 'r1', query: { kind: 'episode', id: 3 } });
  first.send({ type: 'analysis.query', revision: 'r1', query: {} });
  first.send({ type: 'analysis.command', opId: 'op-1', command: mark });
  first.send({ type: 'analysis.command', opId: 'op-2', command: 'boom' });
  for (const opId of [undefined, '', 5, 'x'.repeat(101)]) first.send({ type: 'analysis.command', opId, command: mark });
  await waitUntil(() => of(first, 'analysis.reply').length === 1 && of(first, 'analysis.result').length === 6 && of(first, 'error').length === 1, '每一則都有回答');
  assert.deepEqual(of(first, 'analysis.reply'), [{ type: 'analysis.reply', id: 7, reply: { ok: true, value: null } }]);
  assert.deepEqual(of(first, 'analysis.result').filter((m) => m.opId !== null), [
    { type: 'analysis.result', opId: 'op-1', result: { ok: true } }, { type: 'analysis.result', opId: 'op-2', result: { ok: false, code: 'internal' } },
  ]);
  assert.deepEqual(new Set(of(first, 'analysis.result').filter((m) => m.opId === null).map((m) => (m.result as { code: string }).code)), new Set(['badOpId']));
  assert.deepEqual(asked, [['r1', { kind: 'episode', id: 3 }], mark, 'boom'], '編號不對的不送過去');
  assert.deepEqual([of(second, 'analysis.reply'), of(second, 'analysis.result')], [[], []], '只給問的那一台');

  await s.devices.revoke(a.deviceId);
  push({ ...ANALYSIS, revision: 'r2' });
  await first.waitClosed('撤銷的那台斷線');
  await waitUntil(() => of(second, 'analysis').length === 2, '沒撤銷的照收');
  assert.deepEqual([of(first, 'analysis').length, (of(second, 'analysis')[1]!.state as AnalysisState).revision], [1, 'r2']);

  const plain = await startServer(t);
  const ws = await connected(plain, (await plain.pair()).cookie);
  ws.send({ type: 'analysis.query', id: 1, revision: null, query: {} });
  ws.send({ type: 'analysis.command', opId: 'op', command: mark });
  await waitUntil(() => of(ws, 'analysis.result').length === 1 && of(ws, 'analysis.reply').length === 1, '也有回答');
  assert.deepEqual([of(ws, 'analysis'), of(ws, 'analysis.reply')[0]!.reply, of(ws, 'analysis.result')[0]!.result], [[], { ok: false, code: 'notReady' }, { ok: false, code: 'notReady' }]);
});

test('交易分析的查詢一次問一則、照順序：前一則還沒送完不問下一則，大的不會把連線撐斷；排太多的回 busy，服務丟例外回 failed；斷線之後不再問', async (t) => {
  const asked: number[] = [];
  let running = 0;
  let most = 0;
  let commands = 0;
  let gate: Promise<void> | undefined;
  const big = 'x'.repeat(300_000);
  const s = await startServer(t, { server: { commands: (host) => {
    host.analysis({
      state: () => ANALYSIS, onChange: () => {}, commands: {}, close: async () => {}, command: async () => { commands++; return { ok: true }; },
      query: async (_revision, query) => {
        const n = (query as { n: number }).n;
        asked.push(n);
        most = Math.max(most, ++running);
        await gate;
        running--;
        if (n === 2) throw new Error('boom');
        return JSON.stringify({ ok: true, value: big });
      },
    });
    return {};
  } }, sessionLimits: { maxBytes: 1_000_000, silenceMs: 3_600_000 } });
  const { cookie } = await s.pair();
  const ws = await connected(s, cookie);
  const replies = () => ws.messages.filter((m) => m.type === 'analysis.reply') as { id: number; reply: { ok: boolean; code?: string } }[];
  const ask = (n: number) => ws.send({ type: 'analysis.query', id: n, revision: 'r1', query: { n } });
  // 停住不送：第一則回來之後排在佇列裡，後面的先不問。
  const session = s.http.sessions()[0]!;
  session.hold(true);
  for (let n = 1; n <= 10; n++) ask(n);
  ws.send({ type: 'analysis.command', opId: 'all-in', command: {} });
  await waitUntil(() => commands === 1, '十則都到了');
  await s.settle();
  assert.deepEqual(asked, [1], '還沒送完：不問第二則');
  session.hold(false);
  await waitUntil(() => replies().length === 10, '十則都回來：合起來 3 MB，比上限多，連線沒斷');
  assert.deepEqual([asked, most], [Array.from({ length: 10 }, (_, i) => i + 1), 1]);
  assert.deepEqual(replies().map((m) => [m.id, m.reply.ok]), Array.from({ length: 10 }, (_, i) => [i + 1, i !== 1]));
  assert.equal(replies()[1]!.reply.code, 'failed');

  let open = (): void => {};
  gate = new Promise((resolve) => { open = resolve; });
  for (let n = 11; n <= 45; n++) ask(n);
  await waitUntil(() => replies().length === 12, '排不下的馬上回');
  assert.deepEqual(replies().slice(10).map((m) => [m.id, m.reply.code]), [[44, 'busy'], [45, 'busy']], '一則在算、32 則在排');
  ws.close();
  await waitUntil(() => s.http.sessions().length === 0, '斷線');
  open();
  await s.settle();
  assert.deepEqual(asked.slice(10), [11], '斷線之後排著的不問');
});
