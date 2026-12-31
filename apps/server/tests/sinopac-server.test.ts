// 第 8 段：永豐的來源接上伺服器（src/sources/sinopac.ts），對假的 `shioaji`（tests/support/fake-shioaji.ts）。
// 「shioaji 程序」是一支什麼都不做的 node（真的 HTTP 是假的 shioaji 在同一個測試程序裡聽）；聽埠的程序換成那支 node 的編號，
// 讓 canSend 照真的流程確認過才送。驗：金鑰從保管處拿、check-source（8-1、8-3 在這台電腦做得到的部分）、
// openapi（握手：格式一樣時沒有差異）、check-secrets 服務那邊（8-2）、usage。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FINLAB_SECRETS } from '@istock/adapter-finlab';
import { ACCOUNTING_SECRETS, accountingDirs, INDEXES, SHIOAJI_VERSION, sinopacPlatform, SINOPAC_SECRETS } from '@istock/adapter-sinopac';
import type { ShioajiPin, SinopacPlatform } from '@istock/adapter-sinopac';
import type { MarketData } from '@istock/sdk';
import { sha256 } from '../../../adapters/sinopac/src/binary.ts';
import type { Core } from '../src/core/core.ts';
import type { Storage } from '../src/storage/storage.ts';
import type { Logger } from '../src/core/log.ts';
import { currentPlatform } from '../src/platform/index.ts';
import type { KeyGate, KeyGateState } from '../src/platform/index.ts';
import type { FuturesFacts } from '../src/sources/futures-facts.ts';
import { countApps, createSinopacServer, judgeKeyGate, skipInScan, taipeiDay } from '../src/sources/sinopac.ts';
import type { UsCheck } from '../src/sources/us-check.ts';
import type { UsProbe } from '../src/sources/us-probe.ts';
import { createMemoryVault } from '../src/vault/vault.ts';
import { addDays, marketDays } from '@istock/model';
import { at, DAY } from './harness.ts';
import type { AnalysisService } from '../src/analysis/service.ts';
import type { AnalysisStatus } from '../src/analysis/status.ts';
import type { CollectStatus } from '../src/accounting/collector.ts';
import { startFakeAccounting } from './support/fake-accounting.ts';
import { startFakeShioaji } from './support/fake-shioaji.ts';

const quietLog: Logger = { info() {}, warn() {}, error() {}, flush: async () => {}, close: async () => {} };

async function until(fn: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('等太久'); await new Promise((r) => setTimeout(r, 20)); }
}

async function setup(t: { after(fn: () => void | Promise<void>): void }, extra: { analysis?: (service: AnalysisService) => void; keyGate?: KeyGate; vaultChecks?: () => { name: string; ok: boolean; detail: string }[]; outsideLog?: string; production?: boolean; waitReady?: boolean; vaultFile?: (dataDir: string) => string; secretChecks?: { capacity: number; refillMs: number; runNeeds: number }; log?: Logger; scanRoots?: { home: string; temp: string }; serviceLogDir?: string; repoRoot?: string; core?: Core; futures?: boolean; us?: boolean; accounting?: Parameters<typeof createSinopacServer>[0]['accounting'] } = {}) {
  const fake = await startFakeShioaji({ start: at('10:00:00'), day: DAY, instruments: 6, simulation: extra.production !== true });
  const dir = mkdtempSync(join(tmpdir(), 'istock-s8srv-'));
  const repo = extra.repoRoot ?? mkdtempSync(join(tmpdir(), 'istock-s8repo-'));
  currentPlatform().preparePrivateDir(dir);
  mkdirSync(join(dir, 'shioaji'), { mode: 0o700 });
  currentPlatform().preparePrivateDir(join(dir, 'shioaji'));
  mkdirSync(join(dir, 'shioaji', 'bin', SHIOAJI_VERSION), { recursive: true });
  const binary = join(dir, 'shioaji', 'bin', SHIOAJI_VERSION, 'shioaji-fake');
  writeFileSync(binary, 'not really a program');
  const pin: ShioajiPin = { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(readFileSync(binary)) };
  let childPid: number | undefined;
  let logouts = 0;
  const stopHooks: (() => Promise<void> | void)[] = [];
  const stoppedHooks: (() => Promise<void> | void)[] = [];
  const platform: SinopacPlatform = { ...sinopacPlatform(), listeners: async () => (childPid ? [{ pid: childPid, address: '127.0.0.1' }] : []) };
  const [apiKey, secretKey] = fake.auth.split(':') as [string, string];
  const vault = createMemoryVault();
  await vault.set(SINOPAC_SECRETS.apiKey, apiKey);
  await vault.set(SINOPAC_SECRETS.secretKey, secretKey);
  const server = createSinopacServer({
    dataDir: dir, platform: { ...currentPlatform(), ...(extra.vaultFile ? { vaultFile: extra.vaultFile } : {}), ...(extra.keyGate ? { keyGate: extra.keyGate } : {}), ...(extra.vaultChecks ? { vaultChecks: extra.vaultChecks } : {}), ...(extra.outsideLog ? { outsideLog: extra.outsideLog } : {}) }, production: extra.production ?? false, port: fake.port, repoRoot: repo, scanRoots: extra.scanRoots ?? { home: repo, temp: dir },
    ...(extra.secretChecks ? { secretChecks: extra.secretChecks } : {}),
    ...(extra.accounting ? { accounting: extra.accounting } : {}),
    ...(extra.futures ? { futures: { days: marketDays('TAIFEX') } } : {}),
    ...(extra.us ? { us: { days: marketDays('US') } } : {}),
    ...(extra.serviceLogDir ? { serviceLogDir: extra.serviceLogDir } : {}),
    source: {
      pin, platform, listenerPollMs: 20, allowedPollMs: 20,
      // 停下時的登出（utils token clean --all）馬上結束；其他的是一直跑的 shioaji。
      spawn: (_file, args, options) => {
        if (args[0] === 'utils') { logouts++; return nodeSpawn(process.execPath, ['-e', ''], options); }
        const c = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options); childPid = c.pid; return c;
      },
    },
  });
  const emitted: MarketData[] = [];
  const adapter = server.createAdapter((d) => emitted.push(d), { secret: (n) => vault.get(n), log: quietLog });
  const commands = server.commands({ core: extra.core ?? {} as Core, vault: () => vault, log: extra.log ?? quietLog, connections: () => 0, storage: { getMarketMeta: async () => undefined } as unknown as Storage, dataDir: dir, dailyHistory() {}, holdings() {}, analysis: extra.analysis ?? (() => {}), onStop: (fn) => { stopHooks.push(fn); }, onStopped: (fn) => { stoppedHooks.push(fn); } });
  t.after(async () => {
    adapter.stop();
    await server.source?.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    rmSync(repo, { recursive: true, force: true });
    assert.deepEqual(fake.violations, [], '沒有清單外的請求');
  });
  adapter.start();
  if (extra.waitReady !== false) await until(() => server.source?.listener.kind === 'ok' && server.source.adapter.mode === 'ok');
  return { childPid: () => childPid, fake, dir, repo, server, adapter, commands, apiKey, secretKey, emitted, vault, logouts: () => logouts, stopHooks, stoppedHooks };
}

test('第 8 段：金鑰從保管處拿、確認聽埠的程序之後才送；check-source 在這台電腦做得到的項目都通過', async (t) => {
  const { fake, commands } = await setup(t);
  const status = await commands['source']!({}) as { state: { kind: string; process?: { kind: string } }; listener: string; adapter: string };
  assert.equal(status.state.kind, 'process');
  assert.equal(status.state.process?.kind, 'running');
  assert.equal(status.listener, 'ok');
  assert.deepEqual(await commands['source-restart']!({}), { requested: true }, '在跑的時候要求再試：只把次數歸零，不另外啟動');
  const usage = await commands['usage']!({});
  assert.ok(usage && typeof (usage as { remainingBytes: unknown }).remainingBytes === 'number');
  assert.ok(fake.requests.some((r) => r.path === '/api/v1/auth/usage' && r.authorized));
  const checks = await commands['check-source']!({}) as { name: string; ok: boolean; detail: string }[];
  const byName = (prefix: string) => checks.find((c) => c.name.startsWith(prefix));
  for (const name of ['shioaji 程式的雜湊', 'shioaji 在跑', '聽那個埠的全部是自己啟動的', '帶金鑰的請求可以送', '沒帶認證的 HTTP', '沒帶認證的 SSE', '別的網站的 Origin', '工作資料夾與上層的資料夾都沒有 .env', '給子程序的環境變數', '/api/v1/info 的模式', 'shioaji 上沒有上傳的網頁程式', 'shioaji 自己的 K 線暫存關著', '權限：伺服器的資料夾', '權限：shioaji 的資料夾']) {
    assert.equal(byName(name)?.ok, true, `${name}：${byName(name)?.detail}`);
  }
  const healthCheck = async () => (await commands['check-source']!({}) as { name: string; ok: boolean; detail: string }[]).find((c) => c.name.startsWith('shioaji 說自己健康'));
  assert.equal(byName('shioaji 說自己健康')?.ok, true);
  fake.unhealthy = true;
  assert.deepEqual(await healthCheck(), { name: 'shioaji 說自己健康（和永豐的連線正常）', ok: false, detail: 'HTTP 503' });
  fake.unhealthy = false;
  // 印出來的不帶金鑰。
  const text = JSON.stringify(checks);
  assert.ok(!text.includes(fake.auth.split(':')[0]!) && !text.includes(fake.auth.split(':')[1]!));
  // 8-1 補做：有上傳的網頁程式、查不到、看不懂回應都不過。
  const appsCheck = async () => (await commands['check-source']!({}) as { name: string; ok: boolean; detail: string }[]).find((c) => c.name.startsWith('shioaji 上沒有上傳的網頁程式'));
  fake.apps = ['dash'];
  assert.deepEqual(await appsCheck(), { name: 'shioaji 上沒有上傳的網頁程式', ok: false, detail: '1 個' });
  fake.apps = [{ name: 'dash' }];
  assert.equal((await appsCheck())?.ok, false);
  fake.apps = [];
  fake.failNext('/api/v1/apps', 404);
  assert.deepEqual(await appsCheck(), { name: 'shioaji 上沒有上傳的網頁程式', ok: false, detail: '查不到：HTTP 404' });
  // K 線暫存（docs/tasks/kbar-cache.md）：開著、看不懂、查不到都不過。
  const storeCheck = async () => {
    const { ok, detail } = (await commands['check-source']!({}) as { name: string; ok: boolean; detail: string }[]).find((c) => c.name === 'shioaji 自己的 K 線暫存關著')!;
    return { ok, detail };
  };
  fake.datastore = { enabled: true, dir: 'x' };
  assert.deepEqual(await storeCheck(), { ok: false, detail: '開著' });
  for (const odd of [{}, { enabled: 'false' }, null, []]) {
    fake.datastore = odd;
    assert.deepEqual(await storeCheck(), { ok: false, detail: '看不懂回應（預期有 enabled）' });
  }
  fake.failNext('/api/v1/datastore/status', 404);
  assert.deepEqual(await storeCheck(), { ok: false, detail: '查不到：HTTP 404' });
});

test('換日後參考價還是前一天的：伺服器包好的轉接器把核心的 relogin() 交給來源，重啟 shioaji', async (t) => {
  const { server, adapter } = await setup(t);
  assert.equal(adapter.relogin?.(), true);
  await until(() => server.source?.state.kind === 'process' && server.source.state.process.kind === 'restarting');
});

test('自選股第 5 段：watchlist-probe 只讀一次永豐 App 的雲端自選股；repo 裡認得的格式才數幾組、幾檔、印欄位名稱，值、其他鍵名、介面說明的其他文字一律不回', async (t) => {
  const { fake, commands } = await setup(t);
  type Probe = { ok: boolean; shape: string; groups?: number; items?: number; topFields: string[]; groupFields: string[]; unknownFields: number; schema: string[]; schemaOthers: number; error?: { kind: string; status: number; code?: string } };
  const probe = async () => await commands['watchlist-probe']!({}) as Probe;
  // admin-cli 只照這份結果印：結果裡沒有，終端機上就沒有
  const secrets = ['虛構甲組', '虛構乙組', '9101', '9103', 'A1234567', 'ZZGROUP', 'secret_note', 'Abc'];
  const clean = (got: Probe) => { const text = JSON.stringify(got); for (const x of secrets) assert.ok(!text.includes(x), `不回 ${x}`); };
  const groups = [{ id: 1, name: '虛構甲組', contracts: [{ code: '9101' }, { code: '9102' }], updated_at: 'x', secret_note: 'y' }, { id: 2, name: '虛構乙組', contracts: [{ code: '9103' }] }];
  fake.watchlists = groups;
  let got = await probe();
  assert.deepEqual([got.ok, got.shape, got.groups, got.items, got.groupFields, got.unknownFields], [true, 'list', 2, 3, ['contracts: array', 'id: number', 'name: string', 'updated_at: string'], 1]);
  assert.deepEqual(got.schema, []);
  clean(got);
  assert.ok(fake.requests.some((r) => r.method === 'GET' && r.path === '/api/v1/watchlist' && r.authorized));
  // 介面說明：認得的欄位才印；鍵名、型別文字是別的（可能是外面寫的任何字）只數個數
  fake.watchlistSchema = { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, ZZGROUP: { type: 'string' }, contracts: { type: 'array', items: { type: 'object', properties: { code: { type: 'string' } } } }, sort: { type: 'Abc' } } } };
  got = await probe();
  assert.deepEqual([got.schema, got.schemaOthers], [['[].id: integer', '[].name: string', '[].contracts[].code: string'], 2]);
  clean(got);
  // 每組多一個認得名稱的陣列、或陣列裡不像股票：看不出哪一欄是股票，不數檔數
  fake.watchlists = [{ id: 1, contracts: [{ code: '9101' }], codes: ['9102'] }];
  assert.equal((await probe()).items, undefined);
  fake.watchlists = [{ id: 1, items: [{ note: 1 }, { note: 2 }] }];
  assert.equal((await probe()).items, undefined);
  fake.watchlists = [{ id: 1, items: ['', '虛構甲組'] }];
  assert.equal((await probe()).items, undefined, '空字串、不像代號的字不算股票');
  fake.watchlists = [{ id: 1, items: [{ code: '虛構甲組' }] }];
  assert.equal((await probe()).items, undefined, '物件的 code 不像代號也不算');
  // 看不懂的格式：就算鍵名剛好在清單裡（可能是拿群組名稱當鍵）也不印，只數個數（獨立查核第 3 輪 1）
  fake.watchlists = { data: 'x', name: { 虛構甲組: ['9101'] } };
  got = await probe();
  assert.deepEqual([got.shape, got.topFields, got.unknownFields], ['unknown', [], 2]);
  // 拿群組名稱、帳號當鍵的物件：看不懂，鍵名不印
  fake.watchlists = { 虛構甲組: ['9101'], A1234567: { 虛構乙組: ['9103'] } };
  got = await probe();
  assert.deepEqual([got.ok, got.shape, got.groups, got.items, got.topFields, got.unknownFields], [true, 'unknown', undefined, undefined, [], 2]);
  clean(got);
  // 包在一個認得名稱的陣列裡的看得懂；包的欄位名稱不認得的看不懂
  fake.watchlists = { watchlists: [{ name: '虛構甲組', contracts: [] }] };
  got = await probe();
  assert.deepEqual([got.shape, got.groups, got.items, got.topFields], ['wrapped', 1, 0, ['watchlists: array']]);
  fake.watchlists = { ZZGROUP: [{ name: '虛構甲組', contracts: [] }] };
  got = await probe();
  assert.deepEqual([got.shape, got.groups, got.topFields, got.unknownFields], ['unknown', undefined, [], 1]);
  clean(got);
  // 叫不到：狀態碼與列過的錯誤碼；其他的錯誤碼（可能是帳號、群組名稱）寫 other
  fake.failNext('/api/v1/watchlist', 403, 'FORBIDDEN');
  got = await probe();
  assert.deepEqual([got.ok, got.error], [false, { kind: 'http', status: 403, code: 'FORBIDDEN' }]);
  for (const code of ['A1234567', 'ZZGROUP']) {
    fake.failNext('/api/v1/watchlist', 403, code);
    got = await probe();
    assert.deepEqual(got.error, { kind: 'http', status: 403, code: 'other' });
    clean(got);
  }
  assert.deepEqual(fake.violations, [], '只送允許清單裡的');
});

type FuturesProbe = {
  connected: boolean;
  mode: string;
  contracts: { ok: boolean; total?: number; pages: number; truncated: boolean; found: Record<string, { target: string | null; exchange: string }>; monthCodes: string[]; monthCount: number; fields: string[]; error?: unknown };
  info: { ok: boolean; code: string; dataset?: string; fields: string[]; others: number; error?: { kind: string; status?: number; code?: string } };
  bars: { ok: boolean; count: number; unparsed: number; first?: string; last?: string; days: number; byHour: number[]; outOfRange: Record<string, number>; zones: Record<string, number> };
  stream: { skipped?: string; subscribed: Record<string, { ok: boolean; error?: { kind: string; status?: number; code?: string }; success?: boolean }>; unsubscribed: Record<string, { ok: boolean; notNeeded?: boolean }>; events: Record<string, number>; fields: Record<string, string[]>; matched: number };
};
/** 期貨清單：TXFR1 放在第二頁（要一頁一頁找），另外有幾個月份代號。 */
const futuresList = (txfr1: Record<string, unknown> = { code: 'TXFR1', exchange: 'TAIFEX', region: 'TW', security_type: 'FUT', target_code: 'TXFL6' }) => [
  ...Array.from({ length: 700 }, (_, i) => ({ code: `ZZF${String.fromCharCode(65 + (i % 26))}${i % 10}x`, exchange: 'TAIFEX', region: 'TW', security_type: 'FUT', target_code: null })),
  { code: 'TXFL6', exchange: 'TAIFEX', region: 'TW', security_type: 'FUT', target_code: null },
  { code: 'TXFA7', exchange: 'TAIFEX', region: 'TW', security_type: 'FUT', target_code: null },
  txfr1,
  { code: 'TXFR2', exchange: '虛構市場', region: 'TW', security_type: 'FUT', target_code: '虛構月份' },
];

/** 像身分證字號的鍵（執行時才組出來、不合檢查碼）：不該被當成欄位名稱回出去。 */
const ID_LIKE = ['B', '9876', '54321'].join('');

test('台指期第 0 段：futures-probe 找到 TXFR1 的月份代號、帶著它訂成交與五檔並退訂；只回個數、時間與欄位名稱，價格、量與外來的字不回', async (t) => {
  const lines: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const log: Logger = { ...quietLog, info: (event, fields) => { lines.push({ event, fields }); }, warn: (event, fields) => { lines.push({ event, fields }); } };
  const { fake, commands } = await setup(t, { log });
  // 日期跟著今天走：試讀查最近 7 天，範圍外的時間不回
  const d0 = addDays(taipeiDay(), -4);
  const d1 = addDays(taipeiDay(), -3);
  fake.futures = {
    contracts: futuresList(),
    info: { TXFR1: { code: 'TXFR1', exchange: 'TAIFEX', dataset: 'TW/FUT', name: '虛構期貨名', reference: 87654, limit_up: 96419, 虛構欄位: 1, [ID_LIKE]: 'x' } },
    kbars: { datetime: [`${d0} 15:01:00`, `${d1} 04:59:00`, `${d1}T13:45:00+08:00`, '虛構時間', `${d1} 99:00:00`, '8765-04-21 09:00:00'], Open: [87654, 1, 1, 1, 1, 1], High: [87660, 1, 1, 1, 1, 1], Low: [1, 1, 1, 1, 1, 1], Close: [87659, 1, 1, 1, 1, 1], Volume: [321, 1, 1, 1, 1, 1], Amount: [0, 0, 0, 0, 0, 0] },
  };
  const running = commands['futures-probe']!({ seconds: 1 }) as Promise<FuturesProbe>;
  await until(() => fake.futuresSubscribed.has('TXFR1|tick@TXFL6') && fake.futuresSubscribed.has('TXFR1|bidask@TXFL6'));
  // 同一時間只跑一個
  await assert.rejects(Promise.resolve(commands['futures-probe']!({ seconds: 1 })), /還在跑/);
  fake.send('tick_fop', { code: 'TXFL6', close: '87654', volume: 3 });
  fake.send('bidask_fop', { code: 'TXFR1', bid_price: ['87653'] });
  fake.send('TickFOPv1', { code: 'TXFL6' });
  fake.send(ID_LIKE, { code: 'TXFL6' });
  const got = await running;
  assert.deepEqual([got.connected, got.mode], [true, 'ok']);
  assert.deepEqual([got.contracts.ok, got.contracts.total, got.contracts.pages, got.contracts.truncated], [true, 704, 2, false]);
  assert.deepEqual(got.contracts.found, { TXFR1: { target: 'TXFL6', exchange: 'TAIFEX' }, TXFR2: { target: 'other', exchange: 'other' } });
  assert.deepEqual([got.contracts.monthCodes, got.contracts.monthCount], [['TXFA7', 'TXFL6'], 2]);
  assert.ok(got.contracts.fields.includes('target_code: null'));
  assert.deepEqual([got.info.ok, got.info.code, got.info.dataset, got.info.others], [true, 'TXFR1', 'TW/FUT', 2]);
  assert.ok(got.info.fields.includes('reference: number') && got.info.fields.includes('name: string'));
  assert.deepEqual([got.bars.count, got.bars.unparsed, got.bars.first, got.bars.last, got.bars.days], [6, 2, `${d0} 15:01`, `${d1} 13:45`, 2]);
  assert.deepEqual(got.bars.outOfRange, { before: 0, after: 1 });
  assert.deepEqual([got.bars.byHour.length, got.bars.byHour[15], got.bars.byHour[4], got.bars.byHour[13]], [24, 1, 1, 1]);
  assert.deepEqual(got.bars.zones, { none: 2, utc: 0, taipei: 1, otherOffset: 0 });
  const kbar = fake.futuresKbarRequests[0] as { contract: Record<string, unknown>; start: string; end: string };
  assert.deepEqual(kbar.contract, { code: 'TXFR1', exchange: 'TAIFEX', security_type: 'FUT', region: 'TW', target_code: 'TXFL6' });
  assert.equal(kbar.start, addDays(kbar.end, -7), '查最近 7 天');
  assert.deepEqual(got.stream.subscribed, { Tick: { ok: true, success: true }, BidAsk: { ok: true, success: true } });
  assert.deepEqual(got.stream.unsubscribed, { Tick: { ok: true, success: true }, BidAsk: { ok: true, success: true } });
  assert.deepEqual(got.stream.events, { tick_fop: 1, bidask_fop: 1, TickFOPv1: 1, other: 1 });
  assert.deepEqual(got.stream.fields.tick_fop, ['close: string', 'code: string', 'volume: number']);
  assert.equal(got.stream.matched, 4);
  assert.equal(fake.futuresSubscribed.size, 0, '時間到退訂');
  const text = JSON.stringify(got);
  for (const x of ['87654', '87653', '96419', '321', '8765', '虛構期貨名', '虛構欄位', '虛構月份', '虛構市場', '虛構時間', ID_LIKE]) assert.ok(!text.includes(x), `不回 ${x}`);
  // log：只有這幾個布林與個數
  const entry = lines.find((l) => l.event === 'sinopac.futures-probe');
  assert.deepEqual(Object.keys(entry?.fields ?? {}).sort(), ['bars', 'bidask', 'contractsOk', 'events', 'found', 'infoOk', 'matched', 'monthCount', 'skipped', 'tick', 'unsubscribed']);
  assert.ok(Object.values(entry?.fields ?? {}).every((v) => typeof v === 'boolean' || typeof v === 'number'));
  assert.deepEqual(fake.violations, [], '只送允許清單裡的');
  // 跑完可以再跑；秒數超過上限是錯誤
  await assert.rejects(Promise.resolve(commands['futures-probe']!({ seconds: 301 })), /秒數/);
  await assert.rejects(Promise.resolve(commands['futures-probe']!({ seconds: 0 })), /秒數/);
});

test('台指期第 3 段：轉接器正在訂台指期時，futures-probe 不自己訂、不退掉它的，只看它收到的；另外核對參考價與成交的時間，價格與量不回', async (t) => {
  const { fake, server, adapter, commands } = await setup(t, { futures: true });
  const now = new Date(Date.now() + 8 * 3_600_000).toISOString();
  const [today, clock] = [now.slice(0, 10), now.slice(11, 19)];
  fake.futures = {
    contracts: futuresList(), info: { TXFR1: { code: 'TXFR1', exchange: 'TAIFEX', dataset: 'TW/FUT', reference: 87654, target_code: 'TXFL6', update_date: `${addDays(today, -1).replaceAll('-', '/')}` } },
    snapshots: [{ region: 'TW', code: 'TXFR1', exchange: 'TAIFEX', datetime: `${today}T${clock}`, close: 87664, change_price: 10, total_volume: 0, total_amount: 0 }],
  };
  adapter.start();
  await until(() => server.source?.adapter.mode === 'ok');
  assert.ok((await adapter.subscribe('TAIFEX:TXFR1', 'trade')).ok);
  const running = commands['futures-probe']!({ seconds: 1 }) as Promise<FuturesProbe & { facts: FuturesFacts }>;
  await until(() => fake.futuresKbarRequests.length === 1);
  await new Promise((r) => setTimeout(r, 100));
  const tick = { code: 'TXFL6', date: today, close: '87700', price_chg: '46', chg_type: 2, volume: 1, total_volume: 1 };
  fake.send('tick_fop', { ...tick, time: clock, simtrade: true });
  fake.send('tick_fop', { ...tick, date: addDays(today, 1), time: clock, simtrade: true });
  const got = await running;
  assert.deepEqual([got.stream.skipped, got.stream.subscribed, got.stream.unsubscribed], ['轉接器正在訂台指期', {}, {}]);
  assert.deepEqual([...fake.futuresSubscribed], ['TXFR1|tick@TXFL6'], '核心訂的還在');
  assert.deepEqual([got.facts.reference.snapshot, got.facts.reference.updatedDaysAgo], ['same', 1]);
  assert.deepEqual([got.facts.ticks.count, got.facts.ticks.trial, got.facts.ticks.ahead], [2, 2, 1]);
  const text = JSON.stringify(got);
  for (const x of ['87654', '87664', '87700']) assert.ok(!text.includes(x), `不回 ${x}`);
  // 試讀途中轉接器才訂的：試讀結束也不退
  await adapter.unsubscribe('TAIFEX:TXFR1', 'trade');
  await until(() => fake.futuresSubscribed.size === 0);
  const second = commands['futures-probe']!({ seconds: 1 }) as Promise<FuturesProbe>;
  await until(() => fake.futuresSubscribed.size === 2);
  assert.ok((await adapter.subscribe('TAIFEX:TXFR1', 'trade')).ok);
  assert.deepEqual((await second).stream.skipped, undefined);
  assert.ok(fake.futuresSubscribed.has('TXFR1|tick@TXFL6'));
});

test('台指期第 0 段：futures-probe 收不到或出錯時照樣兩種都送退訂（被拒的那一種標成多半沒訂上），錯誤只回狀態碼與列過的錯誤碼', async (t) => {
  const { fake, server, commands } = await setup(t);
  const run = async () => await commands['futures-probe']!({ seconds: 1 }) as FuturesProbe;
  // 金鑰收不到期貨：清單空的、資料 404；沒有月份代號就不帶 target_code，兩種照樣送退訂
  let got = await run();
  assert.deepEqual([got.contracts.ok, got.contracts.found, got.contracts.monthCount, got.info.ok, got.info.error, got.bars.count], [true, {}, 0, false, { kind: 'http', status: 404, code: '404' }, 0]);
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/unsubscribe').length, 2);
  assert.equal(fake.futuresSubscribed.size, 0);
  // 成交訂不到（429，列過的錯誤碼）：五檔照訂，兩種都送退訂
  fake.futures = { contracts: futuresList(), info: { TXFL6: { code: 'TXFL6', dataset: '虛構', name: '虛構期貨名' } } };
  fake.failNext('/api/v1/stream/subscribe', 429, 'RATE_LIMITED');
  got = await run();
  assert.deepEqual(got.stream.subscribed.Tick, { ok: false, error: { kind: 'http', status: 429, code: 'RATE_LIMITED' } });
  assert.equal(got.stream.subscribed.BidAsk?.ok, true);
  // 429 不算被拒（前一次留下的分不出來）：退訂成功就是成功，不標 notNeeded
  assert.deepEqual([got.stream.unsubscribed.Tick, got.stream.unsubscribed.BidAsk?.ok], [{ ok: true, success: true }, true]);
  assert.equal(fake.futuresSubscribed.size, 0);
  // TXFR1 查不到資料：改查月份代號那一檔，dataset 不像格式的不回
  assert.deepEqual([got.info.ok, got.info.code, got.info.dataset, got.info.error], [true, 'TXFL6', undefined, { kind: 'http', status: 404, code: '404' }]);
  // 沒列過的錯誤碼寫 other；退訂第一次失敗會再送一次
  fake.failNext('/api/v1/stream/subscribe', 400, 'ZZCODE');
  fake.failNext('/api/v1/stream/unsubscribe', 500, 'INTERNAL_ERROR');
  got = await run();
  assert.deepEqual(got.stream.subscribed.Tick?.error, { kind: 'http', status: 400, code: 'other' });
  assert.deepEqual(got.stream.unsubscribed.Tick, { ok: true, success: true, notNeeded: true }, '第二次退訂成功；訂閱被拒的標 notNeeded');
  assert.equal(fake.futuresSubscribed.size, 0);
  assert.ok(!JSON.stringify(got).includes('虛構') && !JSON.stringify(got).includes('ZZCODE'));
  // 200 但 success 是 false：不算訂到、不等
  fake.futures = { contracts: futuresList(), subscribeSuccess: false };
  got = await run();
  assert.deepEqual(got.stream.subscribed.Tick, { ok: false, success: false });
  // 轉接器的模式不對：不訂，寫出原因
  fake.simulation = false;
  fake.restart();
  await until(() => server.source?.adapter.mode === 'mismatch');
  const before = fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length;
  got = await run();
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length, before, '沒有送訂閱');
  assert.deepEqual([got.mode, got.stream.skipped, got.stream.subscribed], ['mismatch', '轉接器的模式是 mismatch', {}]);
  assert.deepEqual(fake.violations, []);
});

type IndexProbe = {
  connected: boolean;
  mode: string;
  contracts: { ok: boolean; rows: number; codes: string[]; codeCount: number; otherCodes: number; byExchange: Record<string, number>; listed: Record<string, { exchange: string; target: boolean }>; found: Record<string, { code: string; exchange: string; target: boolean }> };
  targets: { key: string; code: string; exchange: string; fromList: boolean; others: string[] }[];
  info: Record<string, { ok: boolean; dataset?: string; name?: string; reference: string; fields: string[]; others: number; error?: unknown }>;
  bars: Record<string, { ok: boolean; count: number; returned: number; first?: string; last?: string; byHour: number[]; zones: Record<string, number> }>;
  sameSeries: Record<string, string>;
  depth: Record<string, { daysAgo: number; ok: boolean; count: number }[]>;
  snapshots: Record<string, { ok: boolean; rows: number; fields: string[]; nonZero: string[] }>;
  kbarsRequest: { ok: boolean; path: boolean; extra: string[]; params: string[] };
  subscribeRequest: { ok: boolean; path: boolean; extra: string[]; params: string[] };
  quoteTypes: { ok: boolean; values: string[] };
  otherStream: { skipped?: string; subscribed: Record<string, { ok: boolean; success?: boolean }>; unsubscribed: Record<string, { ok: boolean; notNeeded?: boolean; kept?: string }>; matched: number };
  stream: { skipped?: string; subscribed: Record<string, { ok: boolean; success?: boolean; error?: unknown }>; unsubscribed: Record<string, { ok: boolean; notNeeded?: boolean; kept?: string }>; events: Record<string, number>; fields: Record<string, string[]>; flags: Record<string, Record<string, { count: number; volume: boolean; amount: boolean; simtrade: boolean; volumeNonZero: boolean; amountNonZero: boolean; simtradeTrue: number }>>; matched: number; byKey: Record<string, unknown> };
};
const indexList = () => [
  { code: '001', exchange: 'TSE', region: 'TW', security_type: 'IND', target_code: null },
  { code: '101', exchange: 'OTC', region: 'TW', security_type: 'IND', target_code: null },
  ...Array.from({ length: 30 }, (_, i) => ({ code: `ZZ${i}`, exchange: 'TSE', region: 'TW', security_type: 'IND', target_code: null })),
  { code: 'IX0001', exchange: 'TSE', region: 'TW', security_type: 'IND', target_code: null },
  { code: ID_LIKE, exchange: '虛構市場', region: 'TW', security_type: 'IND', target_code: null },
];

test('大盤指數第 0 段：index-probe 照優先順序挑寫法（加權 IX0001、櫃買清單只有 101），每種寫法各查資料、歷史 K、快照、比對是不是同一串，推播分兩段訂並退訂；只回個數、時間、代號與欄位名稱，點數、量與外來的字不回', async (t) => {
  const lines: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const log: Logger = { ...quietLog, info: (event, fields) => { lines.push({ event, fields }); }, warn: (event, fields) => { lines.push({ event, fields }); } };
  const { fake, commands } = await setup(t, { log });
  const d0 = addDays(taipeiDay(), -3);
  fake.indexes = {
    contracts: indexList(),
    info: {
      IX0001: { code: 'IX0001', exchange: 'TSE', dataset: 'TW/IND', name: '發行量加權股價指數', reference: 23456.78, 虛構欄位: 1, [ID_LIKE]: 'x' },
      '101': { code: '101', exchange: 'OTC', dataset: 'TW/IND', name: '虛構<名稱>', reference: null },
    },
    // 最近 7 天：加權兩種寫法回一樣的（看時間寫法），櫃買沒有；比對（到昨天）：加權兩種寫法一樣；往前查：只有 30 天前那一段有
    kbars: ({ code, start, end }) => {
      if (end === addDays(taipeiDay(), -1)) return code === 'IX0001' || code === '001' ? { datetime: [`${d0} 09:01:00`], Close: [23456.78] } : { datetime: [] };
      // 加權另外多回一根明天的（指數沒有夜盤：算範圍外）與一個看不懂的時間
      if (end === taipeiDay()) return code === 'IX0001' || code === '001' ? { datetime: [`${d0} 09:01:00`, `${d0}T13:30:00+08:00`, '虛構時間', `${addDays(taipeiDay(), 1)} 09:01:00`], Close: [23456.78, 1, 1, 1], Volume: [0, 0, 0, 0], Amount: [98765, 1, 1, 1] } : { datetime: [] };
      return start === addDays(taipeiDay(), -30) ? { datetime: [`${start} 09:01:00`] } : { datetime: [] };
    },
    snapshots: [{ code: 'IX0001', exchange: 'TSE', close: 23456.78, change_price: 12.5, total_amount: 0 } as { code: string }],
  };
  const running = commands['index-probe']!({ seconds: 1 }) as Promise<IndexProbe>;
  await until(() => ['IX0001|quote', 'IX0001|tick', '101|quote', '101|tick'].every((k) => fake.indexSubscribed.has(k)));
  assert.ok(!fake.indexSubscribed.has('001|quote') && !fake.indexSubscribed.has('IX0043|quote'), '其他寫法等第二段才訂');
  // 同一時間只跑一個試讀（index-probe、futures-probe 都算）
  await assert.rejects(Promise.resolve(commands['index-probe']!({ seconds: 1 })), /還在跑/);
  await assert.rejects(Promise.resolve(commands['futures-probe']!({ seconds: 1 })), /還在跑/);
  fake.send('quote_idx', { code: 'IX0001', close: '23456.78', amount: '98765', amount_sum: '87654321', vol_sum: 0 });
  fake.send('quote_idx', { code: '101', close: '234.56' });
  fake.send('quote_idx', { code: '虛構代號' });
  fake.send('heartbeat', { connection_id: 'x', timestamp: 1, type: 'heartbeat' });
  fake.send(ID_LIKE, { code: 'IX0001' });
  const got = await running;
  assert.deepEqual([got.connected, got.mode], [true, 'ok']);
  assert.deepEqual([got.contracts.ok, got.contracts.rows, got.contracts.codeCount, got.contracts.otherCodes], [true, 34, 33, 1]);
  assert.deepEqual(got.contracts.listed, { '001': { exchange: 'TSE', target: false }, '101': { exchange: 'OTC', target: false }, IX0001: { exchange: 'TSE', target: false } });
  assert.deepEqual(got.contracts.found, { TSE: { code: 'IX0001', exchange: 'TSE', target: false }, OTC: { code: '101', exchange: 'OTC', target: false } });
  assert.deepEqual(got.contracts.byExchange, { TSE: 32, OTC: 1, other: 1 });
  assert.deepEqual(got.targets.map((x) => [x.code, x.others, x.fromList]), [['IX0001', ['001'], true], ['101', ['IX0043'], true]]);
  assert.deepEqual([got.info['TSE.IX0001']?.dataset, got.info['TSE.IX0001']?.name, got.info['TSE.IX0001']?.reference, got.info['TSE.IX0001']?.others], ['TW/IND', '發行量加權股價指數', 'number', 2]);
  assert.deepEqual([got.info['TSE.001']?.ok, got.info['TSE.001']?.error], [false, { kind: 'http', status: 404, code: '404' }]);
  assert.deepEqual([got.info['OTC.101']?.name, got.info['OTC.101']?.reference, got.info['OTC.IX0043']?.ok], [undefined, 'null', false]);
  const tse = got.bars['TSE.IX0001'];
  assert.deepEqual([tse?.count, tse?.returned, tse?.first, tse?.last, tse?.byHour[9], tse?.byHour[13]], [2, 4, `${d0} 09:01`, `${d0} 13:30`, 1, 1], 'count 只算範圍裡看得懂的');
  assert.deepEqual(tse?.zones, { none: 1, utc: 0, taipei: 1, otherOffset: 0 });
  assert.deepEqual([got.bars['TSE.001']?.count, got.bars['OTC.101']?.count, got.bars['OTC.IX0043']?.count], [2, 0, 0]);
  assert.deepEqual(got.sameSeries, { 'TSE.IX0001=TSE.001': 'same', 'OTC.101=OTC.IX0043': 'unknown', 'TSE.IX0001=OTC.101': 'unknown' });
  assert.deepEqual(got.depth.TSE?.map((d) => [d.daysAgo, d.count]), [[30, 1], [180, 0], [365, 0], [730, 0], [1095, 0], [1825, 0], [2555, 0]]);
  assert.equal(fake.indexKbarRequests.length, 22, '四種寫法各 1 次最近 7 天、比對 4 次（同一種寫法只查一次）、兩檔各 7 段往前');
  assert.ok(fake.indexKbarRequests.every((r) => r.exchange === (['IX0001', '001'].includes(r.code) ? 'TSE' : 'OTC')));
  assert.deepEqual(Object.entries(got.snapshots).map(([k, v]) => [k, v.ok, v.rows]), [['TSE.IX0001', true, 1], ['TSE.001', true, 0], ['OTC.101', true, 0], ['OTC.IX0043', true, 0]]);
  assert.deepEqual(got.snapshots['TSE.IX0001']?.nonZero, ['change_price', 'close']);
  assert.deepEqual(got.kbarsRequest, { ok: true, path: true, extra: [], params: [] });
  assert.deepEqual([got.subscribeRequest.ok, got.subscribeRequest.path, got.quoteTypes.ok], [true, true, true]);
  assert.deepEqual([Object.keys(got.otherStream.subscribed), got.otherStream.matched], [['TSE.001.Quote', 'OTC.IX0043.Quote'], 0]);
  assert.ok(Object.values(got.otherStream.unsubscribed).every((r) => r.ok));
  assert.ok(Object.values(got.stream.subscribed).every((r) => r.ok));
  assert.ok(Object.values(got.stream.unsubscribed).every((r) => r.ok));
  assert.deepEqual(got.stream.events, { quote_idx: 3, heartbeat: 1, other: 1 });
  assert.deepEqual(got.stream.fields.quote_idx, ['amount: string', 'amount_sum: string', 'close: string', 'code: string', 'vol_sum: number']);
  assert.deepEqual(got.stream.flags, {
    // 名稱像身分證字號的事件算 other（名稱不回）
    'TSE.IX0001': { quote_idx: { count: 1, volume: true, amount: true, simtrade: false, volumeNonZero: false, amountNonZero: true, simtradeTrue: 0 }, other: { count: 1, volume: false, amount: false, simtrade: false, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 } },
    'OTC.101': { quote_idx: { count: 1, volume: false, amount: false, simtrade: false, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 } },
  });
  assert.equal(got.stream.matched, 3);
  assert.equal(fake.indexSubscribed.size, 0, '時間到退訂');
  const text = JSON.stringify(got);
  for (const x of ['23456', '234.56', '98765', '87654321', '12.5', '虛構', ID_LIKE]) assert.ok(!text.includes(x), `不回 ${x}`);
  const entry = lines.find((l) => l.event === 'sinopac.index-probe');
  assert.deepEqual(Object.keys(entry?.fields ?? {}).sort(), ['bars', 'contractsOk', 'events', 'found', 'infoOk', 'kept', 'matched', 'otherEvents', 'otherMatched', 'otherSubscribed', 'rows', 'skipped', 'subscribed', 'unsubscribed']);
  assert.ok(Object.values(entry?.fields ?? {}).every((v) => typeof v === 'boolean' || typeof v === 'number'));
  assert.deepEqual(fake.violations, [], '只送允許清單裡的');
  await assert.rejects(Promise.resolve(commands['index-probe']!({ seconds: 301 })), /秒數/);
  await assert.rejects(Promise.resolve(commands['index-probe']!({ seconds: 1.5 })), /秒數/);
});

test('大盤指數第 0 段：index-probe 金鑰收不到指數時照官方套件的寫法試、對照舊寫法，兩段六筆都送退訂；轉接器的模式不對就不訂', async (t) => {
  const { fake, server, commands } = await setup(t);
  // 清單空的、資料 404、訂閱回 success false：不等、照樣送退訂，被拒的標 notNeeded
  fake.indexes = { contracts: [], subscribeSuccess: false };
  let got = await commands['index-probe']!({ seconds: 1 }) as IndexProbe;
  assert.deepEqual(got.targets.map((x) => [x.code, x.exchange, x.fromList, x.others]), [['IX0001', 'TSE', false, ['001']], ['IX0043', 'OTC', false, ['101']]]);
  assert.deepEqual([got.info['TSE.IX0001']?.ok, got.info['TSE.IX0001']?.error], [false, { kind: 'http', status: 404, code: '404' }]);
  assert.deepEqual(Object.values(got.snapshots).map((v) => [v.ok, v.rows]), [[true, 0], [true, 0], [true, 0], [true, 0]]);
  assert.ok(Object.values(got.stream.subscribed).every((r) => !r.ok && r.success === false));
  assert.deepEqual([Object.keys(got.stream.unsubscribed).length, Object.keys(got.otherStream.unsubscribed).length], [4, 2]);
  assert.ok([...Object.values(got.stream.unsubscribed), ...Object.values(got.otherStream.unsubscribed)].every((r) => r.notNeeded === true));
  assert.equal(fake.indexSubscribed.size, 0);
  fake.simulation = false;
  fake.restart();
  await until(() => server.source?.adapter.mode === 'mismatch');
  const before = fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length;
  got = await commands['index-probe']!({}) as IndexProbe;
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length, before, '沒有送訂閱');
  assert.deepEqual([got.mode, got.stream.skipped, got.otherStream.skipped], ['mismatch', '轉接器的模式是 mismatch', '轉接器的模式是 mismatch']);
  assert.deepEqual(fake.violations, []);
});

test('美股的試讀：us-probe 從清單找到 SPY 掛的交易所，照它查歷史 K（正規盤、全部時段）、快照、訂成交與買賣價並退訂；只回個數、時間與欄位名稱，價格、量與外來的字不回', async (t) => {
  const lines: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const log: Logger = { ...quietLog, info: (event, fields) => { lines.push({ event, fields }); }, warn: (event, fields) => { lines.push({ event, fields }); } };
  const { fake, server, commands } = await setup(t, { log });
  const subscribed: string[] = [];
  const kbars: unknown[] = [];
  fake.us = (path, request) => {
    const c = request.contract as Record<string, unknown> | undefined;
    switch (path) {
      case '/api/v1/data/contracts': return { contracts: [{ code: 'NVDA', exchange: 'NASDAQ' }, { code: 'SPY', exchange: 'ARCA' }, { code: '虛構', exchange: 'NYSE' }], total: 3 };
      case '/api/v1/data/contracts/SPY/info': return request.exchange === 'ARCA' ? { code: 'SPY', instrument_type: 'ETF', exchange_mic: 'ARCX', reference: 738.12, name: '虛構名稱' } : undefined;
      case '/api/v1/data/kbars': {
        kbars.push([c?.exchange, request.sessions]);
        const day = String(request.start);
        return request.sessions ? { datetime: [`${day}T02:01:00Z`, `${day}T14:31:00Z`], Close: [738.12, 738.13], Session: [4, 2] } : { datetime: [`${day}T14:31:00Z`], Close: [738.13], Session: [2] };
      }
      case '/api/v1/data/snapshots': return [{ code: 'SPY', exchange: 'ARCA', close: 738.12, ext_close: null, total_volume: 0 }];
      case '/api/v1/stream/subscribe': subscribed.push(JSON.stringify(request)); return { success: true };
      case '/api/v1/stream/unsubscribe': subscribed.splice(subscribed.indexOf(JSON.stringify(request)), 1); return { success: true };
      default: return undefined;
    }
  };
  const running = commands['us-probe']!({ seconds: 1 }) as Promise<UsProbe & { connected: boolean; mode: string; usageBytes: number | null }>;
  await until(() => subscribed.length === 3);
  assert.deepEqual(subscribed.map((x) => JSON.parse(x)), [
    { security_type: 'STK', exchange: 'ARCA', code: 'SPY', quote_type: 'Tick' }, { security_type: 'STK', exchange: 'ARCA', code: 'SPY', quote_type: 'BidAsk' },
    { security_type: 'STK', exchange: 'NASDAQ', code: 'NVDA', quote_type: 'Tick' },
  ]);
  await assert.rejects(Promise.resolve(commands['index-probe']!({ seconds: 1 })), /還在跑/);
  await assert.rejects(Promise.resolve(commands['us-probe']!({ seconds: 1 })), /還在跑/);
  fake.send('tick_stk_us', { code: 'SPY', price: '738.12', volume: 100, session: 'Regular', updates_last: true, odd_lot: false, exchange_datetime: Date.now() * 1000 });
  fake.send('bidask_stk_us', { code: 'SPY', bid_price: ['738.11'], session: 'Regular', exchange_datetime: Date.now() * 1000 });
  fake.send('tick_stk_us', { code: '虛構', price: '1' });
  const got = await running;
  assert.deepEqual([got.connected, got.mode, typeof got.usageBytes], [true, 'ok', 'number']);
  assert.deepEqual(got.contracts.found, { NVDA: 'NASDAQ', SPY: 'ARCA' });
  assert.deepEqual(got.targets.etf, { code: 'SPY', exchange: 'ARCA', fromList: true });
  assert.deepEqual([got.info.SPY?.instrumentType, got.info.SPY?.mic, got.info.SPY?.hasReference, got.info.NVDA?.error], ['ETF', 'ARCX', true, { kind: 'http', status: 404, code: '404' }]);
  const ALL = ['PreMarket', 'Regular', 'AfterHours', 'Overnight'];
  assert.deepEqual(kbars, [['ARCA', undefined], ...Array(8).fill(['ARCA', ALL])], '第一次不帶時段（預設只有正規盤），之後都帶全部');
  assert.deepEqual([got.bars.regular.count, got.bars.regular.labels, got.bars.all.labels, got.bars.all.zones.utc], [1, { Regular: 1 }, { Overnight: 1, Regular: 1 }, 2]);
  assert.deepEqual(got.depth.map((d) => d.sessions), Array(7).fill({ Overnight: 1, Regular: 1 }));
  assert.deepEqual([got.snapshot.rows, got.snapshot.nonZero], [1, ['close']]);
  assert.equal(got.stream.matched, 2);
  assert.ok(Object.values(got.stream.unsubscribed).every((r) => r.ok));
  assert.deepEqual(subscribed, [], '時間到退訂');
  assert.deepEqual([got.facts['SPY.tick_stk_us']?.count, got.facts['SPY.tick_stk_us']?.updatesLast, got.facts['SPY.bidask_stk_us']?.count], [1, 1, 1]);
  assert.ok(got.facts['SPY.tick_stk_us']!.lagSeconds!.max < 5);
  const text = JSON.stringify(got);
  for (const x of ['738', '虛構']) assert.ok(!text.includes(x), `不回 ${x}`);
  const entry = lines.find((l) => l.event === 'sinopac.us-probe');
  assert.deepEqual(entry?.fields, { contractsOk: true, rows: 3, found: 2, etfListed: true, infoOk: 1, regularBars: 1, allBars: 2, subscribed: 3, unsubscribed: true, skipped: false, matched: 2 });
  assert.equal(server.source?.adapter.mode, 'ok');
  assert.deepEqual(fake.violations, [], '只送允許清單裡的');
  for (const seconds of [0, 301, 1.5, '60']) await assert.rejects(Promise.resolve(commands['us-probe']!({ seconds })), /秒數/);
});

test('美股第 2 段：伺服器包的轉接器轉交清單與商品資料；us-check 照轉接器的換算核對、只回是否與筆數；轉接器訂著美股時不自己訂退', async (t) => {
  const lines: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const { fake, adapter, commands } = await setup(t, { us: true, log: { ...quietLog, info: (event, fields) => { lines.push({ event, fields }); } } });
  const subscribed: string[] = [];
  fake.us = (path, request) => {
    if (path.endsWith('/info')) { const code = path.split('/').at(-2); return code === 'SPY' || code === 'NVDA' ? { code, exchange: 'NYSE', reference: 738.12, reference_date: '2026-11-30' } : undefined; }
    if (path.endsWith('/contracts')) return { contracts: [{ code: 'SPY', exchange: 'NYSE' }], total: 1 };
    if (path.endsWith('/subscribe')) { subscribed.push(`${String(request.code)}.${String(request.quote_type)}`); return { success: true }; }
    if (path.endsWith('/unsubscribe')) { subscribed.splice(subscribed.indexOf(`${String(request.code)}.${String(request.quote_type)}`), 1); return { success: true }; }
    return undefined;
  };
  assert.deepEqual(await adapter.catalog!('US'), { ok: true, value: [{ symbol: 'SPY', exchange: 'NYSE' }] });
  const details = await adapter.details!([{ instrument: 'US:SPY' }]);
  assert.ok(details.ok && details.value.instruments[0]?.name === 'SPY');
  const running = commands['us-check']!({ seconds: 1 }) as Promise<UsCheck>;
  await until(() => subscribed.length === 3);
  await assert.rejects(Promise.resolve(commands['us-probe']!({ seconds: 1 })), /還在跑/);
  fake.send('tick_stk_us', { code: 'SPY', price: '738.12', volume: 4321, total_volume: 987654, session: 'Regular', updates_last: true, odd_lot: false, trade_cond: 0, exchange_datetime: Date.now() * 1000 });
  const got = await running;
  assert.ok(got.lines.includes('清單查得到：是') && got.lines.some((l) => l.startsWith('收到成交幾筆') && l.includes('：1、')), got.lines.join('\n'));
  assert.deepEqual(subscribed, [], '時間到退訂');
  const text = JSON.stringify([got, lines]);
  for (const x of ['738', '4321', '987654']) assert.ok(!text.includes(x), `不回 ${x}`);
  assert.deepEqual(lines.find((l) => l.event === 'sinopac.us-check')?.fields, { lines: got.lines.length, skipped: false, unsubscribed: true });
  assert.ok((await adapter.subscribe('US:SPY', 'trade')).ok);
  const held = await commands['us-check']!({ seconds: 1 }) as UsCheck;
  assert.deepEqual([held.stream.skipped, subscribed], ['轉接器正在訂美股', ['SPY.Tick']], '核心訂的留著');
  await assert.rejects(Promise.resolve(commands['us-check']!({ seconds: 301 })), /秒數/);
});

test('美股的試讀：金鑰收不到美股（清單、歷史 K、訂閱都被拒）時照樣走完、送退訂，只回狀態碼；轉接器的模式不對就不訂', async (t) => {
  const { fake, server, commands } = await setup(t);
  let got = await commands['us-probe']!({ seconds: 1 }) as UsProbe & { mode: string };
  assert.deepEqual([got.contracts.error, got.bars.all.error, got.targets.etf.fromList], [{ kind: 'http', status: 422, code: '422' }, { kind: 'http', status: 422, code: '422' }, false]);
  assert.ok(Object.values(got.stream.subscribed).every((r) => !r.ok && r.error?.status === 422));
  assert.equal(Object.values(got.stream.unsubscribed).filter((r) => r.notNeeded).length, 3);
  fake.simulation = false;
  fake.restart();
  await until(() => server.source?.adapter.mode === 'mismatch');
  const before = fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length;
  got = await commands['us-probe']!({}) as UsProbe & { mode: string };
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length, before, '沒有送訂閱');
  assert.deepEqual([got.mode, got.stream.skipped], ['mismatch', '轉接器的模式是 mismatch']);
  assert.deepEqual(fake.violations, []);
});

test('美股的試讀：用量看不懂時照樣回結果；中途丟例外之後還能再跑；串流沒連上就不訂', async (t) => {
  const { fake, server, commands, emitted } = await setup(t);
  const source = server.source!;
  const state = () => emitted.filter((d) => d.type === 'sourceStatus').at(-1)?.state;
  await until(() => state() === 'connected');
  const usage = source.usage;
  source.usage = async () => { throw new TypeError('虛構'); };
  let got = await commands['us-probe']!({ seconds: 1 }) as UsProbe & { connected: boolean; usageBytes: number | null };
  assert.deepEqual([got.usageBytes, got.stream.skipped, got.connected], [null, undefined, true]);
  source.usage = usage;
  const { get } = source.client;
  source.client.get = async () => { throw new Error('虛構'); };
  await assert.rejects(Promise.resolve(commands['us-probe']!({ seconds: 1 })), /虛構/);
  source.client.get = get;
  // 斷線、還沒接回來之前：查得到商品檔，但不訂
  fake.failNext('/api/v1/stream/data', 503);
  fake.dropStreams();
  await until(() => state() !== 'connected');
  const before = fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length;
  got = await commands['us-probe']!({ seconds: 1 }) as UsProbe & { connected: boolean; usageBytes: number | null };
  assert.deepEqual([got.connected, got.stream.skipped], [false, '串流沒有連上']);
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length, before, '沒有送訂閱');
});

test('大盤指數第 1 段：伺服器包的轉接器轉交 liveKinds；轉接器訂著指數時，index-probe 不自己訂退（不然試讀結束會把核心訂的一起退掉）', async (t) => {
  const { fake, server, commands, adapter: wrapped } = await setup(t);
  fake.indexes = { contracts: [], info: { IX0001: { code: 'IX0001', exchange: 'TSE', dataset: 'TW/IND', name: '虛構', reference: 123.45, update_date: taipeiDay().replaceAll('-', '/') } } };
  const adapter = server.source!.adapter;
  assert.ok((await adapter.instruments()).ok);
  // 核心拿到的是伺服器包過的轉接器：要轉交 liveKinds，核心才不去訂指數的五檔（第 1 輪審查第 1 點）
  assert.deepEqual(wrapped.liveKinds?.(INDEXES[0]!.instrument), ['trade']);
  assert.equal(wrapped.liveKinds?.(['TWSE', 'A001'].join(':')), undefined);
  assert.ok((await adapter.subscribe(INDEXES[0]!.instrument, 'trade')).ok);
  assert.ok(fake.indexSubscribed.has('IX0001|quote'));
  const got = await commands['index-probe']!({ seconds: 1 }) as IndexProbe;
  assert.equal(got.stream.skipped, '轉接器正在訂指數');
  assert.ok(fake.indexSubscribed.has('IX0001|quote'), '轉接器訂的還在');
  assert.deepEqual(fake.violations, []);
});

test('大盤指數第 1 段第 2 輪審查 N4：試讀期間轉接器才訂了加權，試讀結束只留轉接器訂著的那一筆（加權的 Quote），自己多訂的（Tick、櫃買）照退', async (t) => {
  const { fake, server, commands } = await setup(t);
  fake.indexes = { contracts: [], info: { IX0001: { code: 'IX0001', exchange: 'TSE', dataset: 'TW/IND', name: '虛構', reference: 123.45, update_date: taipeiDay().replaceAll('-', '/') } } };
  const adapter = server.source!.adapter;
  assert.ok((await adapter.instruments()).ok);
  const probe = commands['index-probe']!({ seconds: 1 }) as Promise<IndexProbe>;
  await until(() => fake.indexSubscribed.has('IX0001|tick'), 10_000);
  assert.ok((await adapter.subscribe(INDEXES[0]!.instrument, 'trade')).ok);
  const got = await probe;
  assert.equal(got.stream.skipped, undefined, '開始時轉接器還沒訂');
  assert.ok(fake.indexSubscribed.has('IX0001|quote'), '轉接器訂的還在');
  assert.ok(!fake.indexSubscribed.has('IX0001|tick'), '試讀自己多訂的照退');
  assert.ok(!fake.indexSubscribed.has('IX0043|quote'), '轉接器沒訂的櫃買照退（第 3 輪審查）');
  const kept = [...Object.values(got.stream.unsubscribed), ...Object.values(got.otherStream.unsubscribed)].filter((r) => r.kept !== undefined);
  assert.equal(kept.length, 1);
  assert.deepEqual(fake.violations, []);
});

test('改善 3：shioaji 換成沒鎖的（重啟後）時，check-source 的下單鎖那一項不過，細節寫出鎖的狀態', async (t) => {
  const { fake, server, commands } = await setup(t);
  const lockCheck = async () => (await commands['check-source']!({}) as { name: string; ok: boolean; detail: string }[]).find((c) => c.name.startsWith('/api/v1/info 的模式'));
  assert.deepEqual(await lockCheck(), { name: '/api/v1/info 的模式是模擬，下單鎖開著', ok: true, detail: 'ok（enabled=true mode=all bootstrap=one_shot_ipc）' });
  fake.harness = { enabled: true, mode: 'production', bootstrap: 'one_shot_ipc' };
  fake.restart();
  await until(() => server.source?.adapter.mode === 'unlocked');
  assert.deepEqual(await lockCheck(), { name: '/api/v1/info 的模式是模擬，下單鎖開著', ok: false, detail: 'unlocked（enabled=true mode=production bootstrap=one_shot_ipc）' });
});

test('8-1 補做：GET /api/v1/apps 只認 { apps: [名稱…] }，其他格式看不懂（不當成 0 個）', () => {
  assert.equal(countApps({ apps: [] }), 0);
  assert.equal(countApps({ apps: ['a', 'b'] }), 2);
  for (const value of [[], ['a'], null, 'x', {}, { apps: {} }, { apps: [{}] }, { total: 2, apps: [] }, { dash: [] }, { apps: [], errors: [] }, { data: { apps: ['a'] } }]) {
    assert.equal(countApps(value), undefined, JSON.stringify(value));
  }
});

test('握手：存下 /openapi.json，和轉接器以為的格式一樣時沒有差異', async (t) => {
  const { dir, commands } = await setup(t);
  const result = await commands['openapi']!({}) as { differences: unknown[]; others: { count: number } };
  assert.deepEqual(result.differences, []);
  assert.equal(result.others.count, 0);
  assert.ok(JSON.parse(readFileSync(join(dir, 'shioaji', 'openapi.json'), 'utf8')).paths);
});

test('8-2 check-secrets 服務那邊：log 裡有金鑰的前 10 個字就找到；回的結果裡沒有金鑰的片段；check-secrets-tokens 只回位置', async (t) => {
  const { dir, commands, apiKey, secretKey } = await setup(t);
  assert.equal(await commands['check-secrets-last']!({}), null, '還沒掃過');
  const clean = await commands['check-secrets']!({}) as { found: number; unread: number; files: number; version: number; cost: { seconds: number } };
  assert.deepEqual(await commands['check-secrets-last']!({}), { files: clean.files, seconds: clean.cost.seconds });
  for (const bad of ['', '[]', 'null', '{"files":1}', '{"files":-1,"seconds":1}', '{"files":"1","seconds":1}', '{"files":1,"seconds":-1}', '{"files":1,"seconds":"1"}']) {
    writeFileSync(join(dir, 'shioaji', 'check-secrets-last.json'), bad);
    assert.equal(await commands['check-secrets-last']!({}), null, bad);
  }
  assert.equal(clean.found, 0);
  assert.equal(clean.unread, 0);
  assert.equal(clean.version, 3);
  assert.ok(clean.files > 0);
  mkdirSync(join(dir, 'logs'), { recursive: true });
  writeFileSync(join(dir, 'logs', 'leak.log'), `PYAPI/${apiKey.slice(0, 10)}/x\n`);
  const leaked = await commands['check-secrets']!({}) as { found: number };
  assert.equal(leaked.found, 1);
  const got = await commands['check-secrets-tokens']!({ tokens: ['nothing_like_it', `xx${secretKey}yy`, `xx${apiKey.slice(2, 14)}yy`, `xx${secretKey.slice(0, 23)}yy`, 'abcdefghijklmnop'] }) as { matches: number[] };
  assert.deepEqual(got, { matches: [1] }, '開頭以外要連續 24 個字才算');
  await assert.rejects(async () => commands['check-secrets-tokens']!({ tokens: 'not-a-list' }));
  const text = JSON.stringify([clean, got]);
  for (let i = 0; i + 10 <= apiKey.length; i++) assert.ok(!text.includes(apiKey.slice(i, i + 10)));
});

test('F-6 check-secrets 也找 FinLab 的憑證：保管處裡的每一樣都比對，留在 finlab/ 裡的一份找得到', async (t) => {
  const { dir, commands, vault } = await setup(t);
  const token = 'finlab-refresh-token-for-test-0123456789'; // leak-ok: 測試用的假值
  await vault.set(FINLAB_SECRETS.refreshToken, token);
  assert.equal((await commands['check-secrets']!({}) as { found: number }).found, 0);
  mkdirSync(join(dir, 'finlab', 'home', '.finlab'), { recursive: true });
  writeFileSync(join(dir, 'finlab', 'home', '.finlab', 'left-over.json'), JSON.stringify({ refresh_token: token }));
  const found = await commands['check-secrets']!({}) as { found: number };
  assert.equal(found.found, 1);
  // 保管處其他的值整段對上才算。
  const whole = await commands['check-secrets-tokens']!({ tokens: [token, token.slice(1), token.slice(0, 24), `x${token}y`] }) as { matches: number[] };
  assert.deepEqual(whole, { matches: [0, 3] });
  // 下載下來的套件（site-packages、uv 的快取）不掃：套件裡本來就公開的值會對得上（第一次握手）。
  for (const sub of [['venv', 'Lib', 'site-packages', 'finlab', 'cli'], ['uv-cache', 'archive-v0', 'x', 'finlab', 'cli']]) {
    mkdirSync(join(dir, 'finlab', ...sub), { recursive: true });
    writeFileSync(join(dir, 'finlab', ...sub, 'login.py'), `KEY = "${token}"\n`);
  }
  const skipped = await commands['check-secrets']!({}) as { found: number; hits: { at: string; path: string; count: number }[] };
  assert.equal(skipped.found, 1);
  assert.deepEqual(skipped.hits, [{ at: '資料夾', path: join('finlab', 'home', '.finlab', 'left-over.json'), count: 1 }]);
});

test('check-secrets 也找帳務那把金鑰，規則和看盤那把一樣：金鑰的開頭 10 個字、密鑰中間的一段（24 個字）都找得到；還沒存就不比', async (t) => {
  const { commands, vault, dir } = await setup(t);
  const [key, secret] = [randomBytes(20).toString('hex'), randomBytes(24).toString('hex')];
  const found = async () => (await commands['check-secrets']!({}) as { found: number }).found;
  writeFileSync(join(dir, 'a.log'), `login ${key.slice(0, 10)}`);
  writeFileSync(join(dir, 'b.log'), `xx${secret.slice(6, 32)}yy`);
  assert.equal(await found(), 0);
  await vault.set(ACCOUNTING_SECRETS.apiKey, key);
  await vault.set(ACCOUNTING_SECRETS.secretKey, secret);
  assert.equal(await found(), 2);
  const got = await commands['check-secrets-tokens']!({ tokens: ['nothing_like_it', `xx${key.slice(0, 12)}`, `${secret.slice(3, 30)}yy`] }) as { matches: number[] };
  assert.deepEqual(got.matches, [1, 2]);
});

test('保管處的檔在哪裡聽平台的（Linux 部署放在自己的資料夾）：check-source 查那個檔的權限，check-secrets 跳過它、不跳過別的', async (t) => {
  const { commands, dir, apiKey } = await setup(t, { vaultFile: (dataDir) => join(dataDir, 'vault', 'vault.json') });
  const row = async () => (await commands['check-source']!({}) as { name: string; detail: string }[]).find((c) => c.name.startsWith('權限：保管處'))!;
  const found = async () => (await commands['check-secrets']!({}) as { found: number }).found;
  assert.equal((await row()).detail, '還沒有');
  mkdirSync(join(dir, 'vault'), { mode: 0o700 });
  writeFileSync(join(dir, 'vault', 'vault.json'), apiKey, { mode: 0o600 });
  assert.notEqual((await row()).detail, '還沒有');
  assert.equal(await found(), 0);
  writeFileSync(join(dir, 'vault.json'), apiKey);
  assert.equal(await found(), 1);
});

test('帳務探針跑的時候看盤那支斷過幾次：算得到', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let looking = false;
  // 帳務那支停在看埠的那一步，等這裡把看盤的串流切斷；之後查不到埠就結束。
  const { fake, vault, commands, emitted, stopHooks } = await setup(t, { accounting: { session: { readEnv: () => undefined, execArgv: [], platform: { ...sinopacPlatform(), listeners: async () => { looking = true; await held; return undefined; } } } } });
  const states = () => emitted.flatMap((d) => (d.type === 'sourceStatus' ? [d.state] : []));
  await until(() => states().at(-1) === 'connected');
  await vault.set(ACCOUNTING_SECRETS.apiKey, 'fake-accounting-key');
  await vault.set(ACCOUNTING_SECRETS.secretKey, 'fake-accounting-secret');
  await commands['accounting-probe']!({ action: 'start', run: 'test' });
  await until(() => looking);
  fake.dropStreams();
  await until(() => states().at(-1) !== 'connected');
  release();
  let status: { running: boolean; result?: { failure?: { reason: string }; market: { samePid: boolean; drops: number } } };
  do { await new Promise((r) => setTimeout(r, 10)); status = await commands['accounting-probe']!({ action: 'status' }) as typeof status; } while (status.running);
  assert.deepEqual([status.result!.failure!.reason, status.result!.market.samePid, status.result!.market.drops], ['unreadable', true, 1]);
  for (const stop of stopHooks) await stop();
});

test('AC-2-4 每天的帳務收集接在伺服器上：另外開一支、只用自己的金鑰；看盤那支沒重啟、沒斷線、收得到推播，也沒有收到帳務的請求；收集的時候探針要等', async (t) => {
  const books = await startFakeAccounting();
  t.after(() => books.close());
  books.clean = true;
  const children: ReturnType<typeof nodeSpawn>[] = [];
  const binary = 'not really a program';
  let now = Date.parse('2026-12-28T20:30:00+08:00');
  let halted: { reason: string } | undefined = { reason: 'rateLimited' };
  let analysis: AnalysisService | undefined;
  const { fake, dir, vault, server, commands, emitted, stopHooks } = await setup(t, {
    analysis: (service) => { analysis = service; },
    core: { status: () => ({ scheduler: { halted } }), instrumentList: () => [] } as unknown as Core,
    accounting: {
      supported: true, tickMs: 3_600_000, sleep: async () => {}, nowMs: () => now,
      session: {
        pin: { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(Buffer.from(binary)) }, port: books.port, pollMs: 10, portFreeMs: 200, readEnv: () => undefined, execArgv: [],
        platform: { ...sinopacPlatform(), listeners: async () => children.filter((c) => c.exitCode === null && c.signalCode === null).map((c) => ({ pid: c.pid!, address: '127.0.0.1' })) },
        spawn: (_file, args, options) => {
          if (args[0] === 'utils') return nodeSpawn(process.execPath, ['-e', ''], options);
          const c = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
          c.once('exit', () => books.drop());
          children.push(c);
          return c;
        },
      },
    },
  });
  const { bin } = accountingDirs(join(dir, 'accounting-shioaji'));
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'shioaji-fake'), binary);
  const states = () => emitted.flatMap((d) => (d.type === 'sourceStatus' ? [d.state] : []));
  await until(() => states().at(-1) === 'connected');
  let waiting: CollectStatus['waiting'];
  const look = async () => { ({ waiting } = await commands['accounting-status']!({}) as CollectStatus); };
  const pid = () => (server.source?.state.kind === 'process' && server.source.state.process.kind === 'running' ? server.source.state.process.pid : undefined);
  const before = pid();
  const seen = states().length;
  await vault.set(ACCOUNTING_SECRETS.apiKey, books.key);
  await vault.set(ACCOUNTING_SECRETS.secretKey, books.secret);
  // 券商說超過限制：兩邊一起停。流量用完只有行情停，帳務照查。
  await commands['accounting-auto']!({ on: true });
  await until(() => children.length > 0 || waiting === 'marketLimited' || (void look(), false));
  assert.deepEqual([waiting, children.length], ['marketLimited', 0]);
  halted = { reason: 'budget' };
  now += 6 * 60_000;
  await commands['accounting-auto']!({ on: true });
  await until(() => books.requests.some((r) => r.path.startsWith('/api/v1/portfolio/')));
  await assert.rejects(async () => commands['accounting-probe']!({ action: 'start', run: 'test' }), /每天的帳務收集正在跑/);
  let status: CollectStatus;
  do { await new Promise((r) => setTimeout(r, 20)); status = await commands['accounting-status']!({}) as CollectStatus; } while (status.running);
  assert.deepEqual([status.last?.reason, status.accounts.length, status.last?.marketDrops], ['ok', 3, 0]);
  assert.ok(before !== undefined && pid() === before, '看盤那支沒有重啟');
  assert.equal(states().length, seen, '沒有斷線、重連');
  assert.deepEqual([fake.requests.filter((r) => r.path.startsWith('/api/v1/portfolio/')), books.violations], [[], []]);
  const checks = await commands['check-source']!({}) as { name: string; ok: boolean }[];
  assert.equal(checks.find((c) => c.name.startsWith('權限：帳務資料庫的資料夾'))?.ok, true);
  // 交易分析接上了：這台還沒抓過官方的日 K，所以還不算。
  const { state, sources } = await commands['analysis-status']!({}) as AnalysisStatus;
  assert.deepEqual([state, sources.prices, sources.actions, sources.realized], ['notYet', null, null, '2026-12-28']);
  const shown = analysis!.state()!;
  assert.deepEqual([shown.revision, shown.computing, shown.problem, shown.accounts.map((a) => [a.accountRef, a.broker])], [null, false, undefined, [['sinopac-S1', '永豐']]]);
  assert.deepEqual(await analysis!.command({ op: 'mark', instrument: 'TWSE:0000', mark: 'long' }), { ok: false, code: 'unknownInstrument' }, '存設定接到帳務那邊');
  // 隔天收集到一半，看盤那支斷線：停下來。
  now = Date.parse('2026-12-29T20:30:00+08:00');
  books.override = (path) => { if (path.endsWith('/settlements')) { books.override = undefined; fake.dropStreams(); } return undefined; };
  await commands['accounting-auto']!({ on: true });
  do { await new Promise((r) => setTimeout(r, 20)); status = await commands['accounting-status']!({}) as CollectStatus; } while (status.running);
  assert.deepEqual([status.last?.reason, status.last?.marketDrops], ['marketDropped', 1]);
  for (const stop of stopHooks) await stop();
});

test('8-2 check-secrets 與 check-secrets-tokens 合起來有次數限制，用完要等；每次記一筆 log（只有個數）', async (t) => {
  const lines: { event: string; fields: unknown }[] = [];
  const log: Logger = { ...quietLog, info: (event, fields) => { lines.push({ event, fields }); }, warn: (event, fields) => { lines.push({ event, fields }); } };
  const { commands, apiKey } = await setup(t, { secretChecks: { capacity: 3, refillMs: 60_000, runNeeds: 2 }, log });
  const service = await commands['check-secrets']!({}) as { files: number };
  await commands['check-secrets-tokens']!({ tokens: ['nothing_like_it'] });
  await assert.rejects(async () => commands['check-secrets-tokens']!({ tokens: Array.from({ length: 49 }, () => 'x'.repeat(1000)) }), /一批的字段太多/, '一批的總字數有上限（不扣次數）');
  await commands['check-secrets-tokens']!({ tokens: ['nothing_like_it'] });
  await assert.rejects(async () => commands['check-secrets-tokens']!({ tokens: ['nothing_like_it'] }), /1 分鐘後再跑/);
  await assert.rejects(async () => commands['check-secrets']!({}), /2 分鐘後再跑/, '開始一次完整的檢查要留夠次數');
  const mine = lines.filter((l) => l.event.startsWith('sinopac.check-secrets'));
  assert.deepEqual(mine.map((l) => l.event), ['sinopac.check-secrets', 'sinopac.check-secrets', 'sinopac.check-secrets', 'sinopac.check-secrets-limited', 'sinopac.check-secrets-limited']);
  const { seconds, memoryAddMB, ...rest } = mine[0]!.fields as Record<string, unknown>;
  assert.deepEqual(rest, { kind: 'service', files: service.files, found: 0, unread: 0, unchecked: 0, left: 2 });
  assert.ok(typeof seconds === 'number' && seconds >= 0 && typeof memoryAddMB === 'number' && memoryAddMB >= 0, '記下花的秒數與記憶體多了多少');
  assert.deepEqual((service as unknown as { cost: unknown }).cost, { seconds, memoryAddMB });
  assert.deepEqual(mine[2]!.fields, { kind: 'tokens', count: 1, found: 0, left: 0 });
  assert.deepEqual(mine[3]!.fields, { kind: 'tokens' });
  const text = JSON.stringify(mine);
  for (let i = 0; i + 10 <= apiKey.length; i++) assert.ok(!text.includes(apiKey.slice(i, i + 10)));
});

test('8-2 check-secrets 在錄行情的資料夾只比永豐的兩把（使用者的帳號放得進檔），其他位置也比保管處其他的值；印出沒辦法比的值的個數', async (t) => {
  const { commands, secretKey, repo, vault, dir } = await setup(t);
  const token = 'finlab-refresh-token-for-test-0123456789'; // leak-ok: 測試用的假值
  await vault.set(FINLAB_SECRETS.refreshToken, token);
  await vault.set(FINLAB_SECRETS.sessionId, 'ab:cd:ef'); // leak-ok: 測試用的假值，每段都太短
  const recordings = join(repo, '.local', 'recordings');
  mkdirSync(recordings, { recursive: true });
  writeFileSync(join(recordings, 'other.txt'), `x ${token} y\n`);
  const other = await commands['check-secrets']!({}) as { found: number; unread: number; unchecked: number };
  assert.deepEqual({ found: other.found, unread: other.unread, unchecked: other.unchecked }, { found: 0, unread: 0, unchecked: 1 }, '錄行情的資料夾不比其他的值');
  writeFileSync(join(recordings, 'sinopac.txt'), `x ${secretKey} y\n`);
  mkdirSync(join(dir, 'logs'), { recursive: true });
  writeFileSync(join(dir, 'logs', 'other.log'), `x ${token} y\n`);
  const both = await commands['check-secrets']!({}) as { found: number; hits: { at: string; path: string; count: number }[] };
  assert.equal(both.found, 2);
  assert.deepEqual(both.hits, [{ at: '資料夾', path: join('logs', 'other.log'), count: 1 }, { at: '錄的行情', path: 'sinopac.txt', count: 1 }]);
});

test('8-2 check-secrets 的五個位置各自報出名稱；錄行情的資料夾是連結時算沒讀到（不通過）', async (t) => {
  const places = ['home', 'temp', 'service-log', 'elsewhere'].map(() => mkdtempSync(join(tmpdir(), 'istock-s8place-')));
  t.after(() => { for (const p of places) rmSync(p, { recursive: true, force: true }); });
  const [home, temp, serviceLog, elsewhere] = places as [string, string, string, string];
  const { commands, secretKey, repo, dir } = await setup(t, { scanRoots: { home, temp }, serviceLogDir: serviceLog });
  for (const [where, name] of [[home, 'h.txt'], [temp, 't.txt'], [serviceLog, 's.log'], [elsewhere, 'r.txt']] as const) writeFileSync(join(where, name), `x ${secretKey} y\n`);
  mkdirSync(join(dir, 'logs'), { recursive: true });
  writeFileSync(join(dir, 'logs', 'd.log'), `x ${secretKey} y\n`);
  mkdirSync(join(repo, '.local'), { recursive: true });
  const recordings = join(repo, '.local', 'recordings');
  symlinkSync(elsewhere, recordings, 'junction');
  type Result = { found: number; files: number; unread: number; hits: { at: string; path: string; count: number }[]; unreadPaths: { at: string; path: string }[] };
  const byAt = (r: Result) => [...r.hits].sort((x, y) => x.at.localeCompare(y.at));
  const linked = await commands['check-secrets']!({}) as Result;
  assert.equal(linked.found, 4);
  assert.equal(linked.unread, 1, '錄行情的資料夾是連結：沒讀到');
  assert.deepEqual(linked.unreadPaths, [{ at: '錄的行情', path: '.' }]);
  assert.deepEqual(byAt(linked), byAt({ hits: [
    { at: '資料夾', path: join('logs', 'd.log'), count: 1 }, { at: '家目錄', path: 'h.txt', count: 1 },
    { at: '暫存', path: 't.txt', count: 1 }, { at: '服務的 log', path: 's.log', count: 1 },
  ] } as Result));
  rmSync(recordings, { recursive: true, force: true });
  mkdirSync(recordings);
  writeFileSync(join(recordings, 'r.txt'), `x ${secretKey} y\n`);
  rmSync(join(dir, 'shioaji', 'check-secrets-last.json')); // 上一次掃的紀錄也在掃的範圍裡：拿掉才比得出檔數
  const real = await commands['check-secrets']!({}) as Result;
  assert.equal(real.found, 5);
  assert.equal(real.unread, 0);
  assert.equal(real.files, linked.files + 1, '錄行情的資料夾的檔也算進掃了幾個檔');
  assert.deepEqual(real.hits.filter((h) => h.at === '錄的行情'), [{ at: '錄的行情', path: 'r.txt', count: 1 }]);
});

test('8-2 check-secrets 照真正的位置認錄行情的資料夾：從別的寫法走到它不用其他的規則重掃；它在 repo 裡經過連結算沒讀到', async (t) => {
  const real = mkdtempSync(join(tmpdir(), 'istock-s8real-'));
  const outside = mkdtempSync(join(tmpdir(), 'istock-s8alias-'));
  t.after(() => { for (const p of [real, outside]) rmSync(p, { recursive: true, force: true }); });
  symlinkSync(real, join(outside, 'alias'), 'junction');
  const repo = join(real, 'repo');
  const recordings = join(repo, '.local', 'recordings');
  mkdirSync(recordings, { recursive: true });
  // 家目錄從經過連結的寫法指到 repo：走到的錄行情的資料夾路徑和 repo 的寫法不同。
  const { commands, vault } = await setup(t, { repoRoot: repo, scanRoots: { home: join(outside, 'alias', 'repo'), temp: real } });
  const token = 'finlab-refresh-token-for-test-0123456789'; // leak-ok: 測試用的假值
  await vault.set(FINLAB_SECRETS.refreshToken, token);
  writeFileSync(join(recordings, 'other.txt'), `x ${token} y\n`);
  type Result = { found: number; unread: number; unreadPaths: { at: string; path: string }[]; budget: { left: number; refillMs: number } };
  const viaAlias = await commands['check-secrets']!({}) as Result;
  assert.deepEqual({ found: viaAlias.found, unread: viaAlias.unread }, { found: 0, unread: 0 }, '錄行情的資料夾只比永豐的兩把，經過別的寫法也一樣');
  assert.deepEqual(viaAlias.budget, { left: 59, refillMs: 60_000 }, '回剩幾次比對，istock-admin 照這個分批');
  // .local 換成連結（真正的位置不在 repo 裡）：錄行情的資料夾算沒讀到，指到的地方不再當成錄行情的資料夾跳過。
  // 指到的地方在暫存（一個掃描位置）底下：那裡照其他位置的規則掃，保管處其他的值找得到。
  const elsewhere = join(real, 'elsewhere');
  mkdirSync(join(elsewhere, 'recordings'), { recursive: true });
  writeFileSync(join(elsewhere, 'recordings', 'other.txt'), `x ${token} y\n`);
  rmSync(join(repo, '.local'), { recursive: true, force: true });
  symlinkSync(elsewhere, join(repo, '.local'), 'junction');
  const linked = await commands['check-secrets']!({}) as Result & { hits: { at: string; path: string; count: number }[] };
  assert.equal(linked.unread, 1);
  assert.deepEqual(linked.unreadPaths, [{ at: '錄的行情', path: '.' }]);
  assert.deepEqual(linked.hits, [{ at: '暫存', path: join('elsewhere', 'recordings', 'other.txt'), count: 1 }]);
});

test('check-secrets 不掃的：FinLab 下載的套件、作業系統鎖住的登錄檔；其他照掃', () => {
  const finlab = join('data', 'finlab');
  assert.ok(skipInScan(join(finlab, 'uv-cache'), finlab));
  assert.ok(skipInScan(join(finlab, 'venv', 'Lib', 'site-packages', 'finlab'), finlab));
  assert.ok(!skipInScan(join(finlab, 'venv'), finlab));
  assert.ok(!skipInScan(join(finlab, 'home', '.finlab', 'x.json'), finlab));
  assert.ok(!skipInScan(join('data', 'other', 'site-packages'), finlab), 'FinLab 以外的不跳過');
  for (const name of ['NTUSER.DAT', 'ntuser.dat.LOG1', 'UsrClass.dat', 'UsrClass.dat.LOG2']) assert.ok(skipInScan(join('home', name), finlab), name);
  assert.ok(!skipInScan(join('home', 'notes.dat'), finlab));
});

test('8-1 補做：伺服器停下時，核心停下之後（不是之前）才停來源、等 shioaji 結束、登出一次', async (t) => {
  const { server, logouts, stopHooks, stoppedHooks } = await setup(t);
  for (const hook of stopHooks) await hook();
  assert.equal(logouts(), 0, '核心停之前不登出');
  for (const hook of stoppedHooks) await hook();
  assert.equal(logouts(), 1);
  assert.equal(await server.source?.close(), 'ok', '之後再叫一次拿到同一個結果，不會再登出');
  assert.equal(logouts(), 1);
});

test('大盤指數第 3 段：伺服器留著今天的指數推播，index-check 拿它和來源的歷史 1 分 K、快照、核心合成的 K 比；只回個數、比例、時間與單位，點數、量與金額不回、不進 log', async (t) => {
  const lines: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const log: Logger = { ...quietLog, info: (event, fields) => { lines.push({ event, fields }); } };
  // 核心只要排程（照樣直接查）與即時合成的 K
  const core = {
    scheduler: { request: async (r: { run: () => Promise<{ ok: boolean; value?: unknown }> }) => { const got = await r.run(); return got.ok ? { ok: true, value: got.value } : { ok: false, reason: 'failed' }; } },
    bars: { liveBars: () => [] },
  } as unknown as Core;
  const { fake, commands, emitted } = await setup(t, { log, core });
  // SSE 連上之後才送得到
  await until(() => emitted.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  const today = taipeiDay();
  const slash = today.replaceAll('-', '/');
  fake.indexes = {
    contracts: [],
    info: { IX0001: { code: 'IX0001', exchange: 'TSE', dataset: 'TW/IND', name: '發行量加權股價指數', reference: 12000, update_date: slash } },
    kbars: ({ code, start }) => (code === 'IX0001' && start === today ? { datetime: [`${today} 09:01:00`], Open: [12001.5], High: [12003.25], Low: [12001.5], Close: [12002.75], Volume: [40], Amount: [9876] } : { datetime: [], Open: [], High: [], Low: [], Close: [], Volume: [], Amount: [] }),
    snapshots: [{ code: 'IX0001', exchange: 'TSE', datetime: `${today} 13:30:00`, close: 12002.75, open: 12001.5, high: 12003.25, low: 12001.5, change_price: 2.75, total_volume: 1040, total_amount: 59876, tick_type: '', change_rate: 0, change_type: '', average_price: 0, volume: 0, amount: 0, yesterday_volume: 0, buy_price: 0, buy_volume: 0, sell_price: 0, sell_volume: 0, volume_ratio: 0 } as { code: string }],
  };
  const send = (time: string, close: string, vol: number, volSum: number, amtSum: string) => fake.send('quote_idx', { code: 'IX0001', exchange: 'TSE', Date: slash, Time: time, Close: close, Volume: vol, VolSum: volSum, Amount: '1', AmountSum: amtSum });
  send('08:59:55.000000', '12000.25', 0, 1000, '50000');
  send('09:00:10.000000', '12001.50', 10, 1010, '52000');
  send('09:00:40.000000', '12003.25', 30, 1040, '59876');
  send('09:00:50.000000', '12002.75', 0, 1040, '59876');
  fake.send('quote_idx', { code: 'IX0043', exchange: 'OTC', Date: '虛構', Time: '虛構' });
  type Check = { since: string | null; events: number; indexes: Record<string, { events: number; byPhase: Record<string, number>; badTime: number; scale: { volumeUnits: string[] }; snapshot: { ok: boolean; volSum?: { same: boolean }; amountSum?: { same: boolean } }; history: { ok: boolean; bars?: number; stream?: { endLeft: unknown } } }> };
  let got = await commands['index-check']!({}) as Check;
  for (let i = 0; i < 100 && got.events < 5; i++) { await new Promise((r) => setTimeout(r, 50)); got = await commands['index-check']!({}) as Check; }
  assert.equal(got.events, 5);
  const taiex = got.indexes.IX0001!;
  assert.equal(taiex.events, 4);
  assert.deepEqual(taiex.byPhase, { before0830: 0, trial: 1, session: 3, after1330: 0 });
  assert.equal(taiex.snapshot.ok, true);
  assert.equal(taiex.snapshot.volSum?.same, true, '快照那個時間的累計和快照一樣');
  assert.equal(taiex.snapshot.amountSum?.same, true);
  assert.equal(taiex.history.ok, true);
  assert.equal(taiex.history.bars, 1);
  assert.deepEqual(taiex.history.stream!.endLeft, { compared: 1, open: 1, high: 1, low: 1, close: 1, volume: { compared: 1, same: 1, bothZero: 0, ratioLog10: 0 }, amount: { compared: 1, same: 1, bothZero: 0, ratioLog10: 0 } });
  assert.equal(got.indexes.IX0043!.badTime, 1);
  const text = JSON.stringify(got);
  for (const secret of ['12001.5', '12003.25', '12002.75', '1200150', '59876', '9876']) assert.ok(!text.includes(secret), secret);
  const entry = lines.filter((l) => l.event === 'sinopac.index-check').at(-1);
  assert.deepEqual(entry?.fields, { events: 5, dropped: 0, history: 1 });
});

test('watch-top、compare-bars 只挑台股：台指期的成交量再大也不訂、有即時 K 棒也不比、不向永豐查（台指期第 3 段）', async (t) => {
  const bar = (instrument: string) => ({ type: 'bar', v: 0, instrument, source: 'core', interval: '1m', tradingDay: DAY, ts: at('09:01:00'), start: at('09:00:00'), open: 10, high: 10, low: 10, close: 10, volume: 1 });
  const ids = ['TWSE:00001', 'TAIFEX:TXFR1', 'TPEX:00002'];
  const volumes: Record<string, number> = { 'TWSE:00001': 10, 'TAIFEX:TXFR1': 9_000, 'TPEX:00002': 20 };
  let demand: string[] = [];
  const asked: string[] = [];
  const core = {
    tradingDay: DAY,
    instrumentList: () => ids.map((instrument) => ({ instrument })),
    snapshots: { get: (id: string) => ({ volume: volumes[id] }) },
    setDemand: (_device: string, _level: string, list: string[]) => { demand = list; },
    bars: { instruments: () => ids, liveBars: (id: string) => [bar(id)] },
    scheduler: { request: async (r: { key: string }) => { asked.push(r.key.split('|')[1]!); return { ok: true, value: [] }; } },
  } as unknown as Core;
  const { commands } = await setup(t, { core });
  assert.deepEqual(await commands['watch-top']!({ n: 2 }), { chosen: 2 });
  assert.deepEqual(demand, ['TPEX:00002', 'TWSE:00001']);
  assert.deepEqual(await commands['compare-bars']!({}), { running: true, done: 0, total: 2 });
  await until(() => asked.length >= 2);
  assert.deepEqual(asked.sort(), ['TPEX:00002', 'TWSE:00001']);
  // 重開過、只剩存下來的那一份，而且是舊版寫的（裡面有期貨）
  asked.length = 0;
  const old = await setup(t, { core: { ...core, bars: { instruments: () => ids, liveBars: () => [] } } as unknown as Core });
  mkdirSync(join(old.dir, 'measure'), { recursive: true });
  writeFileSync(join(old.dir, 'measure', `live-bars-${DAY}.json`), JSON.stringify({ outages: [], bars: Object.fromEntries(ids.map((id) => [id, [bar(id)]])) }));
  assert.deepEqual(await old.commands['compare-bars']!({}), { running: true, done: 0, total: 2 });
  await until(() => asked.length >= 2);
  assert.deepEqual(asked.sort(), ['TPEX:00002', 'TWSE:00001']);
});

// ---- Linux 部署的閘（docs/tasks/linux-host.md 第 4 段）：真的檔在 key-gate.test.ts，這裡用記憶體裡的，看誰在什麼時候聽它。
function memoryGate(kind: KeyGateState['kind']) {
  const calls: string[] = [];
  const gate = {
    now: kind,
    calls,
    unlocked: false,
    state: (): KeyGateState => (gate.now === 'trial' ? { kind: 'trial', until: 1 } : gate.now === 'closed' && gate.unlocked ? { kind: 'closed', unlocked: true } : { kind: gate.now }),
    pass() { calls.push('pass'); if (gate.now === 'trial') gate.now = 'open'; return gate.now === 'open'; },
    close(unlocked = false) { calls.push('close'); gate.now = 'closed'; gate.unlocked = unlocked; },
  };
  return gate;
}
type Checks = { name: string; ok: boolean; detail: string }[];
const alive = (pid: number | undefined) => { try { process.kill(pid!, 0); return true; } catch { return false; } };

test('閘：沒准許時不啟動 shioaji、帳務也不收；准許後自己啟動，check-source 全過才變成准許；關上就停掉、登出', async (t) => {
  const keyGate = memoryGate('closed');
  let vaultOk = false;
  const { server, commands, childPid, logouts, dir, vault } = await setup(t, { keyGate, production: true, waitReady: false, vaultChecks: () => [{ name: '權限：測試', ok: vaultOk, detail: '' }] });
  await vault.set(ACCOUNTING_SECRETS.apiKey, 'fake-accounting-key');
  await vault.set(ACCOUNTING_SECRETS.secretKey, 'fake-accounting-secret');
  // 真的部署時保管處的檔在；這裡放一個空的，讓別的項目都通過。
  writeFileSync(currentPlatform().vaultFile(dir), '', { mode: 0o600 });
  currentPlatform().restrictFile(currentPlatform().vaultFile(dir));
  const failed = async () => (await commands['check-source']!({}) as Checks).filter((c) => !c.ok).map((c) => `${c.name}｜${c.detail}`);
  const gateRow = async () => (await commands['check-source']!({}) as Checks).at(-1)!;
  const accounting = async () => (await commands['accounting-status']!({}) as { supported: boolean }).supported;
  const probe = async () => commands['accounting-probe']!({ action: 'start', run: 'test' });

  await until(() => server.source?.state.kind === 'notAllowed');
  await commands['source-restart']!({});
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(childPid(), undefined, 'source-restart 也不啟動');
  assert.deepEqual([(await gateRow()).ok, await accounting()], [false, false]);
  assert.match((await gateRow()).detail, /keys allow/);
  await assert.rejects(probe, /還沒驗過/);

  keyGate.now = 'trial';
  await until(() => server.source?.adapter.mode === 'ok' && server.source.listener.kind === 'ok');
  const first = childPid();
  assert.deepEqual([await accounting(), await failed()], [false, ['權限：測試｜', '這台主機准許用真的金鑰（下單鎖驗過了）｜下單鎖開著，但上面有沒通過的：弄好再跑一次。准許驗的時間過了會自己關、停掉來源']]);
  await assert.rejects(probe, /還沒驗過/);
  assert.deepEqual([keyGate.now, keyGate.calls], ['trial', []], '有一項沒過就不准許');
  vaultOk = true;
  assert.deepEqual(await failed(), []);
  assert.deepEqual([keyGate.now, await accounting()], ['open', true]);

  const before = logouts();
  keyGate.now = 'closed';
  await until(() => server.source?.state.kind === 'notAllowed' && !alive(first) && logouts() === before + 1);
  assert.equal(await accounting(), false);
  keyGate.now = 'trial';
  await until(() => childPid() !== first && server.source?.adapter.mode === 'ok');
});

test('閘：看到下單鎖沒開就關回去、停掉來源、登出，不用等人跑 check-source；之後重新准許、鎖好了照樣能用', async (t) => {
  for (const kind of ['trial', 'open'] as const) {
    const keyGate = memoryGate(kind);
    const { fake, server, childPid, logouts, commands, emitted } = await setup(t, { keyGate, production: true });
    // 行情的串流接上之後才重開：重開時還沒接上的話不會斷，也就不會再問一次。
    await until(() => emitted.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
    const first = childPid();
    fake.harness = { enabled: true, mode: 'production', bootstrap: 'one_shot_ipc' };
    fake.restart();
    await until(() => server.source?.state.kind === 'notAllowed' && !alive(first) && logouts() === 1);
    assert.deepEqual([keyGate.now, keyGate.calls], ['closed', ['close']]);
    assert.match((await commands['check-source']!({}) as Checks).at(-1)!.detail, /下單鎖沒開.*作廢.*不要再准許/);
    fake.harness = { enabled: true, mode: 'all', bootstrap: 'one_shot_ipc' };
    keyGate.now = 'trial';
    await until(() => server.source?.adapter.mode === 'ok');
    assert.equal(keyGate.now, 'trial', '上一次的結果不算在這一次');
  }
});

test('閘：模式也不對時照樣看得到鎖沒開；帳務那支（探針、每天的收集）說鎖沒開，看盤那支也停', async (t) => {
  const keyGate = memoryGate('trial');
  const { fake, server, emitted } = await setup(t, { keyGate, production: true });
  await until(() => emitted.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  fake.harness = null;
  fake.simulation = true;
  fake.restart();
  await until(() => server.source?.state.kind === 'notAllowed');
  assert.deepEqual([keyGate.now, keyGate.unlocked], ['closed', true]);

  // 對照：帳務那支因為別的原因開不起來（這裡是說自己是模擬模式），不關。
  for (const [what, wrong] of [['probe', 'simulation'], ['collect', 'simulation'], ['probe', 'unlocked'], ['collect', 'unlocked']] as const) {
    const info = wrong === 'unlocked' ? { simulation: false, agent_harness: { enabled: false } } : { simulation: true, agent_harness: { enabled: true, mode: 'all', bootstrap: 'one_shot_ipc' } };
    const reply = `require('node:http').createServer((q, s) => s.end('${JSON.stringify(info)}')).listen(+process.env.SJ_HTTP_ADDR.split(':')[1], '127.0.0.1')`;
    const gate = memoryGate('open');
    let pid: number | undefined;
    const free = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => free.once('listening', r));
    const { port } = free.address() as { port: number };
    await new Promise((r) => free.close(r));
    const s = await setup(t, {
      keyGate: gate, production: true, core: { status: () => ({}), instrumentList: () => [] } as unknown as Core,
      accounting: { tickMs: 3_600_000, nowMs: () => Date.parse('2026-12-28T20:30:00+08:00'), session: {
        port, pollMs: 30, readEnv: () => undefined, execArgv: [], platform: { ...sinopacPlatform(), listeners: async () => (pid ? [{ pid, address: '127.0.0.1' }] : []) },
        pin: { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(Buffer.from('not really a program')) },
        spawn: (_file, args, options) => { const c = nodeSpawn(process.execPath, ['-e', args[0] === 'utils' ? '' : reply], options); if (args[0] !== 'utils') pid = c.pid; return c; },
      } },
    });
    await s.vault.set(ACCOUNTING_SECRETS.apiKey, 'fake-accounting-key');
    await s.vault.set(ACCOUNTING_SECRETS.secretKey, 'fake-accounting-secret');
    const { bin } = accountingDirs(join(s.dir, 'accounting-shioaji'));
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'shioaji-fake'), 'not really a program');
    // 看盤那支還沒連上時，收集會先等（下一次看是 tickMs，這裡是一小時後）：連上再開始。
    await until(() => s.emitted.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
    await s.commands[what === 'probe' ? 'accounting-probe' : 'accounting-auto']!(what === 'probe' ? { action: 'start', run: 'test' } : { on: true });
    if (wrong === 'simulation') {
      let status: { running?: unknown; result?: { failure?: { reason: string } }; last?: { reason: string } };
      do { await new Promise((r) => setTimeout(r, 10)); status = await s.commands[what === 'probe' ? 'accounting-probe' : 'accounting-status']!({ action: 'status' }) as typeof status; } while (status.running || !(status.result ?? status.last));
      assert.equal(what === 'probe' ? status.result?.failure?.reason : status.last?.reason, 'simulation');
      assert.deepEqual([gate.now, gate.calls, s.server.source?.state.kind], ['open', [], 'process'], what);
    } else {
      await until(() => s.server.source?.state.kind === 'notAllowed');
      assert.deepEqual([gate.now, gate.unlocked, gate.calls, alive(pid)], ['closed', true, ['close'], false], what);
    }
    for (const stop of s.stopHooks) await stop();
  }
});

test('閘的判斷：下單鎖當場再問；沒開關回去，問不到不准許，時間剛好過了、記不下來都說原因', async () => {
  const judge = async (gate: KeyGate & { now: string; calls: string[] }, lock: 'locked' | 'unlocked' | 'unknown', passed: boolean) => { const row = await judgeKeyGate(gate, async () => lock, passed, () => gate.close()); return [row.ok, gate.now, row.detail.split('：')[0]]; };
  assert.deepEqual(await judge(memoryGate('closed'), 'locked', true), [false, 'closed', '還沒准許']);
  assert.deepEqual(await judge(memoryGate('trial'), 'locked', true), [true, 'open', '全部通過，從現在起准許']);
  assert.deepEqual(await judge(memoryGate('trial'), 'locked', false), [false, 'trial', '下單鎖開著，但上面有沒通過的']);
  assert.deepEqual(await judge(memoryGate('trial'), 'unknown', true), [false, 'trial', '還問不到下單鎖（可能還在登入）']);
  const seen = memoryGate('closed');
  seen.unlocked = true;
  assert.deepEqual(await judge(seen, 'locked', true), [false, 'closed', '上次看到下單鎖沒開，已經關上']);
  for (const kind of ['trial', 'open'] as const) assert.deepEqual(await judge(memoryGate(kind), 'unlocked', true), [false, 'closed', '下單鎖沒開']);
  for (const lock of ['locked', 'unknown'] as const) assert.deepEqual(await judge(memoryGate('open'), lock, false), [true, 'open', '']);
  const expired = memoryGate('trial');
  expired.pass = () => false;
  assert.deepEqual(await judge(expired, 'locked', true), [false, 'trial', '准許驗的時間剛好過了']);
  const meanwhile = memoryGate('trial');
  meanwhile.pass = () => { meanwhile.close(true); return false; };
  assert.deepEqual(await judge(meanwhile, 'locked', true), [false, 'closed', '上次看到下單鎖沒開，已經關上']);
  const full = memoryGate('trial');
  full.pass = () => { throw new Error('ENOSPC'); };
  assert.deepEqual(await judge(full, 'locked', true), [false, 'trial', '全部通過，但記不下來（空間滿了？）']);
});

test('閘：帳務查到一半關上，查的那一支停下來（探針、每天的收集都是）', async (t) => {
  for (const what of ['probe', 'collect'] as const) {
    const keyGate = memoryGate('open');
    let looking = false;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const { vault, commands, emitted, stopHooks } = await setup(t, {
      keyGate, production: true, core: { status: () => ({}), instrumentList: () => [] } as unknown as Core,
      accounting: { tickMs: 3_600_000, nowMs: () => Date.parse('2026-12-28T20:30:00+08:00'), session: { readEnv: () => undefined, execArgv: [], platform: { ...sinopacPlatform(), listeners: async () => { looking = true; await held; return []; } } } },
    });
    await vault.set(ACCOUNTING_SECRETS.apiKey, 'fake-accounting-key');
    await vault.set(ACCOUNTING_SECRETS.secretKey, 'fake-accounting-secret');
    await until(() => emitted.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
    await commands[what === 'probe' ? 'accounting-probe' : 'accounting-auto']!(what === 'probe' ? { action: 'start', run: 'test' } : { on: true });
    await until(() => looking);
    keyGate.now = 'closed';
    // 看一次要 2 秒；這時候放它往下走，沒有人叫停的話它會去開帳務那支。
    await new Promise((r) => setTimeout(r, 2_500));
    release();
    let status: { running?: unknown; result?: { failure?: { reason: string } }; last?: { reason: string } };
    do { await new Promise((r) => setTimeout(r, 10)); status = await commands[what === 'probe' ? 'accounting-probe' : 'accounting-status']!({ action: 'status' }) as typeof status; } while (status.running);
    assert.equal(what === 'probe' ? status.result?.failure?.reason : status.last?.reason, 'cancelled', what);
    for (const stop of stopHooks) await stop();
  }
});

test('check-secrets：平台有掃不到、要另外說明的 log 時帶著那一句', async (t) => {
  const { commands } = await setup(t, { outsideLog: '在外面' });
  assert.equal((await commands['check-secrets']!({}) as { outsideLog?: string }).outsideLog, '在外面');
});
