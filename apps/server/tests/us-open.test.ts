// 美股第 3 段 3c（docs/tasks/us-stocks.md）：正式的啟動路徑打開美股。伺服器用 run.ts 的 sinopacSource（正式的那一份來源、市場與管理指令）
// 加 runServer，只把 shioaji 換成假的。驗：加得進 SPY、收得到、重開還在；美股出錯、一直不回時台股、指數、台指期照常；怎麼關掉。
// 價格、量都是自編的。台北 2026-12-02（三）10:30 台股盤中，美股剛開 12-02 的夜盤（冬令 10:00 起）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INDEXES, SHIOAJI_VERSION, sinopacPlatform, SINOPAC_SECRETS } from '@istock/adapter-sinopac';
import { decodeBars } from '@istock/model';
import type { Venue } from '@istock/model';
import { sha256 } from '../../../adapters/sinopac/src/binary.ts';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { sinopacSource } from '../src/run.ts';
import { createMemoryVault } from '../src/vault/vault.ts';
import { tempDir } from './harness.ts';
import { request, serveJson, startServer, waitUntil, wsConnect } from './server-harness.ts';
import type { TestServer } from './server-harness.ts';
import { startFakeShioaji } from './support/fake-shioaji.ts';
import { usSource } from './support/us-source.ts';

const SPY = 'US:SPY';
const TX = 'TAIFEX:TXFR1';
const TAIEX = INDEXES[0]!.instrument;
const STOCK = ['TWSE', 'A001'].join(':');
const DAY = '2026-12-02';
const tw = (time: string) => Date.parse(`${DAY}T${time}+08:00`) * 1000;
/** 來源的時間文字（UTC）。 */
const utc = (micros: number) => new Date(micros / 1000).toISOString().slice(0, 19).replace('T', ' ');
const GROUP = 'g-us';

type T = Parameters<typeof startServer>[0];

/** 假的 shioaji：台股、加權、台指期照常，美股照 us。hang：美股的要求一個都不回。 */
async function source(t: T, start = tw('10:30:00')) {
  const fake = await startFakeShioaji({ start, day: DAY, instruments: 6 });
  const state = { hang: false, waiting: [] as (() => void)[], release() { state.hang = false; for (const go of state.waiting.splice(0)) go(); } };
  t.after(async () => { state.release(); await fake.close(); assert.deepEqual(fake.violations, [], '沒有清單外的請求'); });
  const { us, answer } = usSource(() => fake.clock.now());
  us.session = 'Overnight';
  fake.us = async (path, query) => { if (state.hang) await new Promise<void>((resolve) => { state.waiting.push(resolve); }); return answer(path, query); };
  fake.indexes = {
    contracts: [], info: { IX0001: { code: 'IX0001', exchange: 'TSE', dataset: 'TW/IND', name: '加權', reference: 20_000, update_date: DAY.replaceAll('-', '/') } },
    snapshots: [],
  };
  fake.futures = {
    contracts: [], info: { TXFR1: { code: 'TXFR1', exchange: 'TAIFEX', dataset: 'TW/FUT', name: '台指期', reference: 30_000, limit_up: 33_000, limit_down: 27_000, update_date: '2026/12/02', target_code: 'TXFL6' } },
    snapshots: [],
  };
  return { fake, us, state };
}
type Source = Awaited<ReturnType<typeof source>>;

/** 用正式的那一份來源開伺服器。沒給 otherVenues 就是正式打開的那幾個市場。 */
async function open(t: T, { fake }: Source, dir: string, otherVenues?: readonly Venue[]) {
  const platform = currentPlatform();
  platform.preparePrivateDir(dir);
  const bin = join(dir, 'shioaji', 'bin', SHIOAJI_VERSION);
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  platform.preparePrivateDir(join(dir, 'shioaji'));
  const program = 'not really a program';
  writeFileSync(join(bin, 'shioaji-fake'), program);
  const [apiKey, secretKey] = fake.auth.split(':') as [string, string];
  const vault = createMemoryVault();
  await vault.set(SINOPAC_SECRETS.apiKey, apiKey);
  await vault.set(SINOPAC_SECRETS.secretKey, secretKey);
  let child: ChildProcess | undefined;
  const calendar = createCalendar(holidayTables());
  const real = sinopacSource({
    dataDir: dir, platform, production: false, port: fake.port, systemNow: () => fake.clock.now(), scanRoots: { home: dir, temp: dir },
    source: {
      pin: { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(Buffer.from(program)) }, listenerPollMs: 20,
      platform: { ...sinopacPlatform(), listeners: async () => (child ? [{ pid: child.pid!, address: '127.0.0.1' }] : []) },
      spawn: (_file, args, options) => {
        if (args[0] === 'utils') return nodeSpawn(process.execPath, ['-e', ''], options);
        return child = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
      },
    },
  }, calendar, ...(otherVenues ? [otherVenues] as const : []));
  const s = await startServer(t, {
    dir, start: fake.clock.now(), realSource: true, query: (port) => ({ kind: 'ok', stdout: serveJson(port) }),
    platform: { createVault: () => vault }, server: { ...real, calendar },
  });
  return s;
}

/** 時鐘走到 time（兩邊一起），跑計時器與 tick。 */
async function go(s: TestServer, { fake }: Source, micros: number) {
  for (let now = fake.clock.now(); now < micros;) {
    now = Math.min(micros, now + 1_000_000);
    s.clock.set(now);
    fake.advance(now);
    s.fire();
    await s.core.tick();
    // 推播走真的連線：等一下讓它送到，時鐘才不會跑在前面
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
/** 等條件成立；每等一下就 tick 一次（時鐘不動）。 */
const settle = (s: TestServer, cond: () => boolean, what: string) => waitUntil(async () => { s.fire(); await s.core.tick(); return cond(); }, what, 15_000);
const get = async (s: TestServer, cookie: string, path: string) => request(s.port, { path, headers: { Cookie: cookie } });
const json = async (s: TestServer, cookie: string, path: string) => JSON.parse((await get(s, cookie, path)).body.toString()) as Record<string, unknown>;
const searched = async (s: TestServer, cookie: string, q: string) => ((await json(s, cookie, `/api/search?q=${q}`)).instruments as { instrument: string }[]).map((i) => i.instrument);

let sent = 0;
async function command(ws: Awaited<ReturnType<typeof wsConnect>>, body: object) {
  const opId = `op-${++sent}`;
  ws.send({ type: 'watchlist.command', opId, command: body });
  const answer = await ws.waitFor((m) => m.type === 'watchlist.result' && m.opId === opId);
  assert.equal((answer.result as { ok: boolean }).ok, true, JSON.stringify(answer));
}
/** 配對一台裝置、連上，自選股放這幾檔。 */
async function withList(s: TestServer, items: readonly string[]) {
  const { cookie } = await s.pair();
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  const hello = await ws.waitFor((m) => m.type === 'hello');
  await command(ws, { op: 'createGroup', groupId: GROUP, name: '測試' });
  for (const instrument of items) await command(ws, { op: 'add', groupId: GROUP, instrument });
  return { cookie, ws, hello };
}
const items = async (s: TestServer) => (await s.core.watchlist.get()).groups.flatMap((g) => g.items);

const usTick = (ts: number, price: string, total: number) => ({ code: 'SPY', exchange_datetime: ts, price, volume: 100, total_volume: total, total_amount: '0', tick_type: 1, odd_lot: false, updates_last: false, trade_cond: 0, ext_trade_cond: 0, session: 'Overnight' });

/** 台股、加權、台指期都正常：訂得到、推得到、今天的 1 分 K 有、快照與歷史 K 查得到，查詢沒有停掉。 */
async function taiwanWorks(s: TestServer, from: Source, cookie: string) {
  const { fake } = from;
  await settle(s, () => fake.subscribed.has('A001|tick') && fake.indexSubscribed.size > 0 && fake.futuresSubscribed.size > 0, '台股、加權、台指期都訂到');
  const before = s.core.snapshots.get(STOCK)?.volume ?? 0;
  const now = fake.clock.now();
  await go(s, from, now + 125_000_000);
  await settle(s, () => (s.core.snapshots.get(STOCK)?.volume ?? 0) > before, '台股的成交推得到');
  assert.ok(s.core.bars.liveBars(STOCK).length >= 2, '台股的 1 分 K 照樣合');
  assert.ok(s.core.instrument(TAIEX) && s.core.instrument(TX), '加權與台指期在清單裡');
  const status = s.core.status();
  assert.deepEqual([status.source, status.market, status.scheduler?.halted], ['connected', 'normal', undefined]);
  const bars = await s.core.adapter.historyBars({ instrument: STOCK, interval: '1m', start: DAY, end: DAY });
  assert.ok(bars.ok && bars.value.length > 0, '台股的歷史 K 查得到');
  assert.ok((await s.core.adapter.snapshots([STOCK])).ok, '台股的快照查得到');
  const list = (await json(s, cookie, '/api/instruments')).instruments as { instrument: string }[];
  assert.ok(list.some((i) => i.instrument === STOCK), '台股的清單在');
}

test('正式的啟動路徑：搜尋得到 SPY、加進自選股就訂、收得到報價與 1 分 K；重開後還在', async (t) => {
  const from = await source(t);
  const { fake, us } = from;
  const dir = tempDir(t);
  // 歷史：前一個正規盤最後兩分鐘，和今天夜盤剛開的兩分鐘
  const at = [Date.parse('2026-12-01T20:59:00Z') * 1000, Date.parse('2026-12-01T21:00:00Z') * 1000, tw('10:01:00'), tw('10:02:00')];
  const fill = (v: number) => at.map(() => v);
  us.kbars = { datetime: at.map(utc), Open: fill(600), High: fill(601), Low: fill(599), Close: fill(600.5), Volume: fill(120), Amount: fill(72_000), Session: [2, 2, 4, 4] };
  us.snapshot = { trade_date: DAY, open: 0, high: 0, low: 0, close: 600, change_price: 0, ext_close: 601, total_volume: 900 };
  let s = await open(t, from, dir);
  await settle(s, () => s.core.search('SPY').length > 0, '美股的清單');
  const { cookie, ws, hello } = await withList(s, [STOCK, TAIEX, TX, SPY]);
  assert.deepEqual((hello.others as { market: string }[] | undefined)?.map((o) => o.market), ['taifex', 'us'], '裝置看這個才會去問美股');
  assert.deepEqual(await searched(s, cookie, 'spy'), [SPY]);
  await settle(s, () => us.subscribed.includes('SPY|Tick') && s.core.instrument(SPY)?.name === 'FAKE SPY', '訂到、名稱查到');
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [SPY] });
  await settle(s, () => us.subscribed.includes('SPY|BidAsk'), '正在看的多訂買賣價');
  fake.send('tick_stk_us', usTick(fake.clock.now(), '603.25', 1000));
  await settle(s, () => s.core.snapshots.get(SPY)?.last === 6_032_500, '報價');
  assert.equal(s.core.snapshots.get(SPY)!.referencePrice, 6_000_000);
  await go(s, from, tw('10:32:05'));
  await settle(s, () => us.asked.kbars.length > 0 && s.core.bars.bars(SPY).some((b) => b.start === tw('10:00:00')), '今天開盤以來的補回來');
  assert.deepEqual(s.core.bars.liveBars(SPY).map((b) => [b.start, b.close, b.tradingDay]), [[tw('10:30:00'), 6_032_500, DAY]]);
  await s.storage.flush();
  const stored = async (server: TestServer, key: string) => decodeBars(new Uint8Array((await get(server, key, `/api/bars?instrument=${SPY}&interval=1m&from=${tw('10:00:00')}`)).body)).map((b) => b.start);
  const minutes = await stored(s, cookie);
  assert.ok([tw('10:00:00'), tw('10:01:00'), tw('10:30:00')].every((x) => minutes.includes(x)), '1 分 K 送得到裝置');
  await taiwanWorks(s, from, cookie);
  ws.close();
  await s.stop('test');

  // 重開：自選股、最新價、1 分 K 都在，不用等來源；接著收
  fake.restart();
  us.subscribed.length = 0;
  s = await open(t, from, dir);
  assert.deepEqual(await items(s), [STOCK, TAIEX, TX, SPY]);
  assert.deepEqual(await stored(s, cookie), minutes);
  assert.equal(s.core.snapshots.get(SPY)?.last !== undefined, true, '重開馬上有價格');
  assert.deepEqual(await searched(s, cookie, 'spy'), [SPY]);
  await settle(s, () => us.subscribed.includes('SPY|Tick'), '重新訂');
  fake.send('tick_stk_us', usTick(fake.clock.now(), '604.5', 1100));
  await settle(s, () => s.core.snapshots.get(SPY)?.last === 6_045_000, '接著收');
});

test('金鑰收不到美股（清單、商品資料、快照、歷史 K、訂閱都被拒）：台股、加權、台指期照常', async (t) => {
  const from = await source(t);
  const { fake, us } = from;
  us.status = { contracts: 403, info: 403, snapshots: 403, kbars: 403 };
  us.subscribeStatus = 403;
  const s = await open(t, from, tempDir(t));
  const { cookie, ws } = await withList(s, [SPY, STOCK, TAIEX, TX]);
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [SPY] });
  const refused = (path: string) => fake.requests.some((r) => r.path.endsWith(path) && r.query?.region === 'US');
  await settle(s, () => refused('/contracts') && refused('/SPY/info'), '美股問過、被拒');
  await taiwanWorks(s, from, cookie);
  assert.deepEqual(await searched(s, cookie, 'spy'), []);
  assert.deepEqual(us.subscribed, []);
  assert.deepEqual(await items(s), [SPY, STOCK, TAIEX, TX], '自選股裡的美股留著');
});

test('美股的要求一個都不回（第一次抓清單很慢）：台股、加權、台指期不等它', async (t) => {
  const from = await source(t);
  from.state.hang = true;
  const s = await open(t, from, tempDir(t));
  const { cookie } = await withList(s, [SPY, STOCK, TAIEX, TX]);
  await taiwanWorks(s, from, cookie);
  assert.deepEqual(await searched(s, cookie, 'spy'), []);
  from.state.release();
  await settle(s, () => s.core.search('SPY').length > 0 && from.us.subscribed.includes('SPY|Tick'), '晚到的清單照用，SPY 自己訂上');
});

test('台北 10:00 台股盤中美股換日、重抓清單：台股的 1 分 K、快照與資料流不動，裝置的主要交易日不變', async (t) => {
  const from = await source(t, tw('09:58:30'));
  const { fake, us } = from;
  // 夜盤還沒開（沒有盤的那一小時）：來源還是前一天的
  us.session = 'AfterHours';
  us.reference_date = '2026-11-30';
  us.snapshot = { trade_date: '2026-12-01', ext_close: 601 };
  const s = await open(t, from, tempDir(t));
  const { ws } = await withList(s, [SPY, STOCK]);
  await settle(s, () => us.subscribed.includes('SPY|Tick') && fake.subscribed.has('A001|tick') && s.core.search('SPY').length > 0, '訂到');
  assert.equal(s.core.marketDays().find((m) => m.market === 'us')?.tradingDay, '2026-12-01');
  await go(s, from, tw('09:59:30'));
  const generation = () => s.core.bus.stream(`trade|${STOCK}|regular`)?.generation;
  const before = [generation(), us.asked.list.length];
  assert.ok(before[0]);
  await go(s, from, tw('10:02:05'));
  await settle(s, () => us.asked.list.length > (before[1] as number), '美股換日，清單再問一次');
  assert.equal(s.core.marketDays().find((m) => m.market === 'us')?.tradingDay, DAY);
  assert.deepEqual([generation(), s.core.tradingDay], [before[0], DAY]);
  const bars = s.core.bars.liveBars(STOCK);
  assert.deepEqual(['09:59:00', '10:00:00', '10:01:00'].map((time) => bars.some((b) => b.start === tw(time) && !b.incomplete)), [true, true, true], '跨過 10:00 的每一分鐘都是完整的');
  assert.ok(ws.messages.filter((m) => m.type === 'tradingDay').every((m) => m.tradingDay === DAY));
});

test('怎麼關：自選股裡沒有美股就不再查、不再訂；整個拿掉美股市場時，自選股裡的美股留著、台股照常，再打開就回來', async (t) => {
  const from = await source(t);
  const { fake, us } = from;
  us.snapshot = { ext_close: 601 };
  const dir = tempDir(t);
  let s = await open(t, from, dir);
  const { cookie, ws } = await withList(s, [SPY, STOCK, TAIEX, TX]);
  await settle(s, () => us.subscribed.includes('SPY|Tick') && us.asked.snapshots.length > 0, '訂到');
  await command(ws, { op: 'remove', groupId: GROUP, instrument: SPY });
  await go(s, from, fake.clock.now() + 310_000_000);
  await settle(s, () => us.subscribed.length === 0, '退訂');
  const count = () => Object.entries(us.asked).map(([kind, list]) => [kind, list.length]);
  const before = count();
  await go(s, from, fake.clock.now() + 600_000_000);
  assert.deepEqual(count(), before, '之後十分鐘一次都沒問');
  await command(ws, { op: 'add', groupId: GROUP, instrument: SPY });
  ws.close();
  await s.stop('test');

  fake.restart();
  us.subscribed.length = 0;
  for (const list of Object.values(us.asked)) list.length = 0;
  s = await open(t, from, dir, ['TAIFEX']);
  await taiwanWorks(s, from, cookie);
  assert.deepEqual(count().filter(([, n]) => n !== 0), [], '完全不碰美股');
  const again = await wsConnect(s.port, { headers: { Cookie: cookie } });
  const hello = await again.waitFor((m) => m.type === 'hello');
  assert.deepEqual((hello.others as { market: string }[]).map((o) => o.market), ['taifex']);
  assert.deepEqual([await items(s), await searched(s, cookie, 'spy'), s.core.snapshots.get(SPY)], [[STOCK, TAIEX, TX, SPY], [], undefined]);
  again.close();
  await s.stop('test');

  fake.restart();
  s = await open(t, from, dir);
  await settle(s, () => us.subscribed.includes('SPY|Tick') && s.core.snapshots.get(SPY)?.last !== undefined, '再打開就回來');
});
