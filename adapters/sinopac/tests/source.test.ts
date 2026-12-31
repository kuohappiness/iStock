// 第 8 段：永豐的來源接上伺服器（src/source.ts）。8-1 的 canSend：聽那個埠的全部是自己啟動的那一個程序、只聽 127.0.0.1，
// 才送帶金鑰的請求；沒有金鑰不啟動；子程序的環境變數的名稱查得到、值不出現。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { marketDays } from '@istock/sdk';
import type { MarketData } from '@istock/sdk';
import { sha256 } from '../src/binary.ts';
import { SHIOAJI_VERSION } from '../src/pins.ts';
import type { ShioajiPin } from '../src/pins.ts';
import { currentPlatform } from '../src/platform/index.ts';
import type { SinopacPlatform } from '../src/platform/index.ts';
import { findDotEnv } from '../src/process.ts';
import { createSinopacSource, proxyWouldIntercept, SINOPAC_SECRETS } from '../src/source.ts';
import type { SinopacSourceOptions } from '../src/source.ts';

const TINY = fileURLToPath(new URL('./support/tiny-shioaji.ts', import.meta.url));
const KEY = `k-${randomBytes(8).toString('hex')}`;
const SECRET = `s-${randomBytes(8).toString('hex')}`;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => resolve(typeof a === 'object' && a ? a.port : 0)); });
  });
}

async function setup(t: { after(fn: () => void | Promise<void>): void }, over: Partial<SinopacSourceOptions> = {}, secrets: Record<string, string> = { [SINOPAC_SECRETS.apiKey]: KEY, [SINOPAC_SECRETS.secretKey]: SECRET }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-src-'));
  const programDir = join(dir, 'program');
  mkdirSync(join(programDir, 'bin', SHIOAJI_VERSION), { recursive: true });
  const binary = join(programDir, 'bin', SHIOAJI_VERSION, 'shioaji-fake');
  writeFileSync(binary, 'not really a program');
  const pin: ShioajiPin = { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(readFileSync(binary)) };
  const requests = join(dir, 'requests.ndjson');
  const port = await freePort();
  const emitted: MarketData[] = [];
  let spawned = 0;
  /** 停下時的登出：程式、參數、工作資料夾、環境變數的名稱（不記值）、輸出怎麼接、那時主程序還在不在。 */
  const logouts: { file: string; args: string[]; cwd: unknown; envNames: string[]; stdio: unknown; mainAlive: boolean; child: ChildProcess }[] = [];
  const mains = new Set<ChildProcess>();
  /** 登出的子程序跑的程式（預設馬上結束、結束碼 0）。 */
  const logoutCode = { script: '' };
  const warnings: { event: string; fields?: Record<string, unknown> }[] = [];
  const source = createSinopacSource({
    emit: (d) => emitted.push(d), systemNow: () => Date.now() * 1000, secret: (name) => secrets[name],
    programDir, privateDir: join(dir, 'private'), port, production: false, today: () => '2026-12-02', pin,
    spawn: (file, args, options) => {
      if (args[0] === 'utils') {
        const child = nodeSpawn(process.execPath, ['-e', logoutCode.script], options);
        logouts.push({ file, args: [...args], cwd: options.cwd, envNames: Object.keys(options.env ?? {}).sort(), stdio: options.stdio, mainAlive: [...mains].some((c) => c.exitCode === null && c.signalCode === null), child });
        return child;
      }
      spawned++;
      const child = nodeSpawn(process.execPath, [TINY, requests], options);
      mains.add(child);
      return child;
    },
    log: { info() {}, warn: (event, fields) => { warnings.push({ event, ...(fields ? { fields } : {}) }); } },
    listenerPollMs: 50,
    ...over,
  });
  t.after(async () => { await source.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const readRequests = () => (existsSync(requests) ? readFileSync(requests, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { path: string; auth: boolean }) : []);
  return { source, emitted, readRequests, spawned: () => spawned, port, logouts, logoutCode, warnings, programDir, binary };
}

async function until(fn: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('等太久'); await new Promise((r) => setTimeout(r, 20)); }
}

test('8-1 canSend：聽埠的確認是自己啟動的那一個、只在 127.0.0.1 之後，帶金鑰的請求才送出去', async (t) => {
  const { source, readRequests } = await setup(t);
  source.start();
  // Windows 每查一次要開一個 PowerShell（第一次載入模組要好幾秒）：等久一點；沒等到時印出卡在哪裡。
  await until(() => source.listener.kind === 'ok', 60_000).catch((error: unknown) => { throw new Error(`${(error as Error).message}：${JSON.stringify({ state: source.state, listener: source.listener })}`); });
  const usage = await source.usage();
  assert.ok(usage.ok, '確認之後送得出去');
  const authed = readRequests().filter((r) => r.auth).map((r) => r.path);
  assert.ok(authed.includes('/api/v1/auth/usage'));
  // 子程序的環境變數：名稱列得出來，值不在裡面。
  const names = source.envNames();
  assert.ok(names.includes('SJ_API_KEY') && names.includes('SJ_HTTP_ADDR'));
  assert.ok(!JSON.stringify(names).includes(KEY) && !JSON.stringify(names).includes(SECRET));
});

test('推播：有開美股的停著一起讀（不走 fetch），沒有開的照舊來一段讀一段', async (t) => {
  for (const us of [undefined, { days: marketDays('US') }]) {
    const fetched: string[] = [];
    const { source, readRequests } = await setup(t, { us, fetch: (url, init) => { fetched.push(new URL(String(url)).pathname); return fetch(url, init); } });
    source.start();
    await until(() => readRequests().some((r) => r.path === '/api/v1/stream/data'), 60_000);
    assert.equal(fetched.includes('/api/v1/stream/data'), us === undefined);
    await source.close();
  }
});

test('8-1 canSend：埠有別的程序在聽（或聽在 127.0.0.1 以外）時，帶金鑰的請求一個都不送', async (t) => {
  const platform: SinopacPlatform = { ...currentPlatform(), listeners: async () => [{ pid: 1, address: '127.0.0.1' }, { pid: 2, address: '0.0.0.0' }] };
  const { source, readRequests } = await setup(t, { platform });
  source.start();
  await until(() => source.listener.kind === 'other');
  assert.deepEqual(source.listener, { kind: 'other', listeners: 2, foreign: 2, notLoopback: 1 });
  const usage = await source.usage();
  assert.equal(usage.ok, false);
  // 不用認證的 /api/v1/info 可以送（不帶金鑰），帶金鑰的一個都沒有。
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(readRequests().filter((r) => r.auth), []);
});

test('沒有金鑰：不下載、不啟動 shioaji，狀態是 noKey，告訴核心來源 down', async (t) => {
  const { source, emitted, spawned } = await setup(t, {}, {});
  source.start();
  await until(() => source.state.kind === 'noKey');
  assert.equal(spawned(), 0);
  const down = (list: MarketData[]) => list.flatMap((d) => (d.type === 'sourceStatus' && d.state === 'down' ? [d.venue] : []));
  assert.deepEqual(down(emitted), ['TWSE', 'TPEX']);
  // 接期貨的：期貨市場也要知道
  const futures = await setup(t, { futures: { days: marketDays('TAIFEX') } }, {});
  futures.source.start();
  await until(() => futures.source.state.kind === 'noKey');
  assert.deepEqual(down(futures.emitted), ['TWSE', 'TPEX', 'TAIFEX']);
});

test('換版：舊版的那一支還在 bin/ 也不碰它（Windows 上還在跑的檔蓋不掉），啟動的是 bin/<版本>/ 裡的', async (t) => {
  const { source, programDir, binary, spawned } = await setup(t);
  const old = join(programDir, 'bin', 'shioaji-fake');
  writeFileSync(old, 'the previous version');
  source.start();
  await until(() => spawned() === 1);
  assert.equal(source.dirs.bin, join(programDir, 'bin', SHIOAJI_VERSION));
  assert.ok(source.binaryOk());
  assert.notEqual(binary, old);
  assert.equal(readFileSync(old, 'utf8'), 'the previous version');
});

test('程式的雜湊對不上：不啟動，狀態寫成 binary', async (t) => {
  const pin: ShioajiPin = { url: 'https://example.invalid/x.whl', wheelSha256: '0'.repeat(64), member: 'x', fileName: 'shioaji-fake', binarySha256: '0'.repeat(64) };
  const { source, spawned } = await setup(t, { pin, download: async () => new Uint8Array([1, 2, 3]) });
  source.start();
  await until(() => source.state.kind === 'binary');
  assert.equal(spawned(), 0);
  assert.deepEqual(source.state, { kind: 'binary', reason: 'wheelHash' });
});


test('補審 N2：等金鑰時連按幾次 source-restart、或 stop 後馬上 start，都只有一個 shioaji', async (t) => {
  const secrets: Record<string, string> = {};
  const alive = new Set<number>();
  let count = 0;
  const spawned = () => count;
  const { source } = await setup(t, {
    spawn: (_file, args, options) => {
      if (args[0] === 'utils') return nodeSpawn(process.execPath, ['-e', ''], options);
      count++;
      const child = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
      if (child.pid) { alive.add(child.pid); const pid = child.pid; child.once('exit', () => alive.delete(pid)); }
      return child;
    },
  }, secrets);
  source.start();
  await until(() => source.state.kind === 'noKey');
  secrets[SINOPAC_SECRETS.apiKey] = KEY;
  secrets[SINOPAC_SECRETS.secretKey] = SECRET;
  source.restartProcess();
  source.restartProcess();
  source.restartProcess();
  // Windows 的執行機上這裡曾超過 10 秒（PR #96，原因還沒查到）：等久一點，沒等到時印出卡在哪個狀態。
  await until(() => spawned() >= 1, 60_000).catch((error: unknown) => { throw new Error(`${(error as Error).message}：${JSON.stringify(source.state)}`); });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(spawned(), 1, '同時來的 start 只跑一次');
  source.stop();
  source.start();
  await until(() => spawned() >= 2, 60_000).catch((error: unknown) => { throw new Error(`${(error as Error).message}：${JSON.stringify(source.state)}`); });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(spawned(), 2);
  assert.equal(alive.size, 1, '舊的結束了才開新的');
});

test('補審 N3：代理設定會把往 127.0.0.1 的請求送給代理時不啟動（不下載、不送金鑰）；NO_PROXY 有 127.0.0.1 或 * 就照常', async (t) => {
  const env = (vars: Record<string, string>) => (name: string) => vars[name];
  const proxy = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.invalid:3128' };
  assert.equal(proxyWouldIntercept(env(proxy)), true);
  assert.equal(proxyWouldIntercept(env({ HTTP_PROXY: 'http://proxy.invalid:3128' }), ['--use-env-proxy']), true);
  assert.equal(proxyWouldIntercept(env({ http_proxy: 'http://p.invalid', NODE_OPTIONS: '--max-old-space-size=512 --use-env-proxy' })), true);
  assert.equal(proxyWouldIntercept(env({ ...proxy, NO_PROXY: 'localhost,example.com' })), true, 'localhost 不算涵蓋 127.0.0.1');
  assert.equal(proxyWouldIntercept(env({ ...proxy, NO_PROXY: 'localhost, 127.0.0.1' })), false);
  assert.equal(proxyWouldIntercept(env({ ...proxy, no_proxy: '*' })), false);
  assert.equal(proxyWouldIntercept(env({ ...proxy, NO_PROXY: '127.0.0.1:3000' })), true, '帶埠號的只排除那個埠');
  assert.equal(proxyWouldIntercept(env({ ...proxy, NO_PROXY: '127.0.0.1', no_proxy: '' })), true, '大小寫兩個都設：每一個都要涵蓋');
  assert.equal(proxyWouldIntercept(env({ ...proxy, NO_PROXY: '127.0.0.1', no_proxy: 'localhost,127.0.0.1' })), false);
  assert.equal(proxyWouldIntercept(env({ HTTP_PROXY: 'http://proxy.invalid' })), false, '沒開照環境變數走代理');
  assert.equal(proxyWouldIntercept(env({ ...proxy, NODE_USE_ENV_PROXY: '0' })), false);
  assert.equal(proxyWouldIntercept(env({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.invalid' })), false, '只有 HTTPS 的代理管不到 http://127.0.0.1');

  let downloads = 0;
  const { source, emitted, spawned } = await setup(t, { readEnv: env(proxy), execArgv: [], download: async () => { downloads++; return new Uint8Array(); } });
  source.start();
  await until(() => source.state.kind === 'proxy');
  assert.equal(spawned(), 0);
  assert.equal(downloads, 0);
  assert.ok(emitted.some((d) => d.type === 'sourceStatus' && d.state === 'down'));
});

test('清上一次留下來的 shioaji 要等一下：這時停下就不啟動；停下又啟動照樣開得起來，只開一支；留下的都清掉', async (t) => {
  const asked: ((error?: Error) => void)[] = [];
  const killed: number[] = [];
  const real = currentPlatform();
  const old = { pid: 1, startedAt: 'x', path: 'y' };
  const platform: SinopacPlatform = {
    ...real,
    processInfo: (pid) => (pid === 1 ? new Promise((resolve, reject) => { asked.push((error) => { if (error) reject(error); else resolve(old); }); }) : real.processInfo(pid)),
    kill: (pid) => { if (pid === 1) killed.push(pid); else real.kill(pid); },
  };
  const { source, spawned, programDir, readRequests, emitted } = await setup(t, { platform });
  const begin = async () => { source.start(); await until(() => asked.length > 0); };
  const left = () => writeFileSync(join(programDir, 'shioaji-state.json'), JSON.stringify(old));
  const release = async (error?: Error) => { for (const go of asked.splice(0)) go(error); await new Promise((r) => setTimeout(r, 300)); };
  left();
  await begin();
  source.stop();
  const before = emitted.length;
  await release();
  assert.deepEqual([spawned(), readRequests(), emitted.length, killed], [0, [], before, [1]]);
  left();
  await begin();
  source.stop();
  await release(new Error('查不到'));
  assert.notEqual(source.state.kind, 'binary', '停了之後才失敗的不蓋掉狀態');
  // 上面那次沒清成：紀錄還在，這次再清。
  await begin();
  source.stop();
  source.start();
  await until(() => asked.length === 2);
  asked.shift()!(new Error('查不到'));
  await new Promise((r) => setTimeout(r, 300));
  assert.notEqual(source.state.kind, 'binary', '前一次的失敗不算到後面那次');
  await release();
  await until(() => readRequests().some((r) => r.auth), 60_000);
  assert.deepEqual([spawned(), killed], [1, [1, 1]]);
});

test('補審 N2 的再審：stop 後馬上 start、新的那次停在沒金鑰時，舊程序的「停了」不蓋掉狀態，source-restart 救得回來', async (t) => {
  const secrets: Record<string, string> = { [SINOPAC_SECRETS.apiKey]: KEY, [SINOPAC_SECRETS.secretKey]: SECRET };
  let count = 0;
  const { source } = await setup(t, {
    spawn: (_file, args, options) => {
      if (args[0] === 'utils') return nodeSpawn(process.execPath, ['-e', ''], options);
      count++; return nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
    },
  }, secrets);
  source.start();
  await until(() => source.state.kind === 'process' && source.state.process.kind === 'running');
  delete secrets[SINOPAC_SECRETS.apiKey];
  source.stop();
  source.start();
  await until(() => source.state.kind === 'noKey');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(source.state.kind, 'noKey', '舊的程序結束了也不蓋掉');
  secrets[SINOPAC_SECRETS.apiKey] = KEY;
  source.restartProcess();
  await until(() => count === 2);
});

test('8-1 補做：正常停下（close）時，shioaji 結束之後用核對過的同一支程式登出並清掉登入暫存；金鑰只在環境變數、不繼承伺服器的、輸出不接', async (t) => {
  process.env['ISTOCK_TEST_PLANTED'] = 'x';
  t.after(() => { delete process.env['ISTOCK_TEST_PLANTED']; });
  const { source, logouts, programDir, binary, spawned } = await setup(t);
  source.start();
  await until(() => source.listener.kind === 'ok', 60_000);
  const [first, second] = [source.close(), source.close()];
  assert.equal(first, second, '同時叫兩次是同一個');
  assert.equal(await first, 'ok');
  assert.equal(logouts.length, 1);
  const call = logouts[0]!;
  // `shioaji utils token clean --help`：--all 是「Remove all tokens (calls logout on server first)」。
  assert.deepEqual(call.args, ['utils', 'token', 'clean', '--all']);
  assert.equal(call.file, binary);
  assert.equal(call.cwd, join(programDir, 'work'));
  assert.equal(call.mainAlive, false, 'shioaji 結束之後才登出');
  assert.deepEqual(call.envNames, [...source.envNames()].sort(), '和 shioaji 同一組，不繼承伺服器的');
  assert.ok(!call.envNames.includes('ISTOCK_TEST_PLANTED'));
  assert.ok(call.envNames.includes('SJ_API_KEY') && call.envNames.includes('SJ_SEC_KEY') && call.envNames.includes('SJ_HOME_PATH'));
  assert.ok(!call.args.some((a) => a.includes(KEY) || a.includes(SECRET)), '金鑰不放參數');
  assert.equal(call.stdio, 'ignore');
  const before = spawned();
  source.start();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(spawned(), before, 'close 之後不再啟動');
  assert.equal(logouts.length, 1);
});

test('8-1 補做：登出的結束碼不是 0 是 failed；卡住時最多等設定的時間就停掉它', async (t) => {
  const failing = await setup(t);
  failing.logoutCode.script = 'process.exit(3)';
  failing.source.start();
  await until(() => failing.source.listener.kind === 'ok', 60_000);
  assert.equal(await failing.source.close(), 'failed');

  const stuck = await setup(t, { logoutTimeoutMs: 200 });
  stuck.logoutCode.script = 'setInterval(() => {}, 1000)';
  stuck.source.start();
  await until(() => stuck.source.listener.kind === 'ok', 60_000);
  const started = Date.now();
  assert.equal(await stuck.source.close(), 'timeout');
  // 用的是設定的 200 毫秒，不是預設的 6 秒（上限放寬，慢的執行機上結束 shioaji 也要時間）。
  assert.ok(Date.now() - started < 5_500);
  const child = stuck.logouts[0]!.child;
  await until(() => child.exitCode !== null || child.signalCode !== null, 5_000);
});

test('8-1 補做：沒金鑰不登出；啟動之後出現 .env 或程式被換掉時不登出、記一行 warn；停 shioaji 失敗也照樣登出', async (t) => {
  const none = await setup(t, {}, {});
  none.source.start();
  await until(() => none.source.state.kind === 'noKey');
  assert.equal(await none.source.close(), 'skipped');
  assert.deepEqual(none.logouts, []);

  for (const reason of ['envFile', 'binaryHash'] as const) {
    const s = await setup(t);
    s.source.start();
    await until(() => s.source.listener.kind === 'ok', 60_000);
    if (reason === 'envFile') writeFileSync(join(s.programDir, '.env'), 'SJ_PROXY=http://proxy.invalid\n');
    else writeFileSync(s.binary, 'changed');
    assert.equal(await s.source.close(), 'skipped');
    assert.deepEqual(s.logouts, []);
    assert.deepEqual(s.warnings.filter((w) => w.event === 'sinopac.logout'), [{ event: 'sinopac.logout', fields: { result: 'skipped', reason } }]);
  }

  const broken = await setup(t);
  broken.source.start();
  await until(() => broken.source.listener.kind === 'ok', 60_000);
  // 狀態檔寫不進去（磁碟滿、被別的程式開著）：停的時候丟錯也要往下登出。
  const stateFile = join(broken.programDir, 'shioaji-state.json');
  rmSync(stateFile, { force: true });
  mkdirSync(stateFile);
  assert.equal(await broken.source.close(), 'ok');
  assert.equal(broken.logouts.length, 1);
});

test('shioaji 會往上找 .env：工作資料夾的上層有 .env 也不啟動', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'istock-dotenv-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'a', 'b', 'work');
  mkdirSync(work, { recursive: true });
  assert.equal(findDotEnv(work), undefined);
  writeFileSync(join(root, 'a', '.env'), 'SJ_PROXY=http://proxy.invalid\n');
  assert.equal(findDotEnv(work), join(root, 'a', '.env'));

  const s = await setup(t);
  writeFileSync(join(s.programDir, '.env'), 'SJ_PROXY=http://proxy.invalid\n');
  s.source.start();
  await until(() => s.source.state.kind === 'process' && s.source.state.process.kind === 'failed');
  assert.deepEqual(s.source.state, { kind: 'process', process: { kind: 'failed', reason: 'envFile' } });
  assert.equal(s.spawned(), 0);
});

test('行情停了（docs/tasks/stale-feed.md 3.5）：這一段第 2 次 missed 起重啟 shioaji（上限與間隔照 process.ts）；第 1 次、查不到快照只重開 SSE', async (t) => {
  let now = 1_000_000;
  const infos: { event: string; fields?: Record<string, unknown> }[] = [];
  const kills: number[] = [];
  const platform: SinopacPlatform = { ...currentPlatform(), kill: (pid) => { kills.push(pid); try { process.kill(pid); } catch { /* 已經結束 */ } } };
  const { source } = await setup(t, {
    nowMs: () => now, platform,
    log: { info: (event, fields) => { infos.push({ event, ...(fields ? { fields } : {}) }); }, warn: (event, fields) => { infos.push({ event, ...(fields ? { fields } : {}) }); } },
  });
  source.start();
  const running = () => source.state.kind === 'process' && source.state.process.kind === 'running';
  await until(running, 60_000);
  const actions = () => infos.filter((l) => l.event === 'sinopac.recover').map((l) => l.fields?.action);
  source.recover({ attempt: 1, evidence: 'unreachable' });
  source.recover({ attempt: 2, evidence: 'missed' });
  assert.deepEqual(actions(), ['stream', 'stream'], '查不到快照不算；第 1 次 missed 只重開 SSE');
  assert.deepEqual(kills, []);
  source.recover({ attempt: 3, evidence: 'missed' });
  assert.equal(actions().at(-1), 'restart', '第 2 次 missed：重啟');
  assert.equal(kills.length, 1);
  await until(() => source.state.kind === 'process' && source.state.process.kind === 'restarting');
  await until(running, 60_000);
  // 新的一段（attempt 從 1 算）：次數重算；10 分鐘內第 2 次 missed 只重開 SSE。
  now += 9 * 60_000;
  source.recover({ attempt: 1, evidence: 'missed' });
  source.recover({ attempt: 2, evidence: 'missed' });
  assert.deepEqual(actions().slice(-2), ['stream', 'stream']);
  assert.equal(kills.length, 1);
  now += 2 * 60_000;
  source.recover({ attempt: 3, evidence: 'missed' });
  assert.equal(actions().at(-1), 'restart', '過了 10 分鐘');
  assert.equal(kills.length, 2);
});

test('期貨停了（夜盤）一天最多重啟 shioaji 一次，之後只重開 SSE；台股停了照樣能重啟', async (t) => {
  let now = 1_000_000;
  const actions: unknown[] = [];
  const kills: number[] = [];
  const platform: SinopacPlatform = { ...currentPlatform(), kill: (pid) => { kills.push(pid); try { process.kill(pid); } catch { /* 已經結束 */ } } };
  const { source } = await setup(t, {
    nowMs: () => now, platform,
    log: { info: (event, fields) => { if (event === 'sinopac.recover') actions.push(fields?.action); }, warn: (event, fields) => { if (event === 'sinopac.recover') actions.push(fields?.action); } },
  });
  source.start();
  const running = () => source.state.kind === 'process' && source.state.process.kind === 'running';
  await until(running, 60_000);
  /** 停了一段：第 2 次 missed 時做了什麼。 */
  const outage = async (secondary: boolean) => {
    now += 11 * 60_000;
    for (const attempt of [1, 2]) source.recover({ attempt, evidence: 'missed', ...(secondary ? { secondary } : {}) });
    if (actions.at(-1) === 'restart') {
      await until(() => source.state.kind === 'process' && source.state.process.kind === 'restarting');
      await until(running, 60_000);
    }
    return actions.at(-1);
  };
  assert.deepEqual([await outage(true), await outage(true), await outage(false)], ['restart', 'stream', 'restart']);
  assert.equal(kills.length, 2);
});

test('換日後參考價還是前一天的：relogin() 重啟 shioaji（和行情停了共用一天 3 次、隔 10 分鐘的上限）；沒在跑時回 false', async (t) => {
  let now = 1_000_000;
  const infos: { event: string; fields?: Record<string, unknown> }[] = [];
  const kills: number[] = [];
  const platform: SinopacPlatform = { ...currentPlatform(), kill: (pid) => { kills.push(pid); try { process.kill(pid); } catch { /* 已經結束 */ } } };
  const { source } = await setup(t, {
    nowMs: () => now, platform,
    log: { info: (event, fields) => { infos.push({ event, ...(fields ? { fields } : {}) }); }, warn: (event, fields) => { infos.push({ event, ...(fields ? { fields } : {}) }); } },
  });
  assert.equal(source.relogin(), false, '還沒啟動');
  source.start();
  const running = () => source.state.kind === 'process' && source.state.process.kind === 'running';
  await until(running, 60_000);
  assert.equal(source.relogin(), true);
  assert.equal(kills.length, 1);
  assert.deepEqual(infos.filter((l) => l.event === 'sinopac.relogin').map((l) => l.fields?.action), ['restart']);
  await until(() => source.state.kind === 'process' && source.state.process.kind === 'restarting');
  await until(running, 60_000);
  now += 9 * 60_000;
  assert.equal(source.relogin(), false, '10 分鐘內不再重啟');
  assert.equal(kills.length, 1);
  now += 2 * 60_000;
  source.recover({ attempt: 1, evidence: 'missed' });
  source.recover({ attempt: 2, evidence: 'missed' });
  assert.equal(kills.length, 2, '行情停了用掉第 2 次');
  await until(running, 60_000);
  now += 11 * 60_000;
  assert.equal(source.relogin(), true, '第 3 次');
  assert.equal(kills.length, 3);
  await until(running, 60_000);
  now += 11 * 60_000;
  assert.equal(source.relogin(), false, '一天 3 次用完');
  assert.equal(kills.length, 3);
  assert.deepEqual(infos.filter((l) => l.event === 'sinopac.relogin').map((l) => l.fields?.action), ['restart', 'skipped', 'restart', 'skipped']);
});

test('行情停了：重啟 shioaji 時丟錯（結束程序失敗）→ 退回只重開 SSE，不往上丟', async (t) => {
  const infos: { event: string; fields?: Record<string, unknown> }[] = [];
  // 只有重啟那一次丟錯；之後（測試結束時停掉）照常結束程序。
  let failKill = true;
  const platform: SinopacPlatform = { ...currentPlatform(), kill: (pid) => {
    if (failKill) { failKill = false; throw new Error('kill failed'); }
    try { process.kill(pid); } catch { /* 已經結束 */ }
  } };
  const { source } = await setup(t, {
    nowMs: () => 1_000_000, platform,
    log: { info: (event, fields) => { infos.push({ event, ...(fields ? { fields } : {}) }); }, warn: (event, fields) => { infos.push({ event, ...(fields ? { fields } : {}) }); } },
  });
  source.start();
  await until(() => source.state.kind === 'process' && source.state.process.kind === 'running', 60_000);
  source.recover({ attempt: 1, evidence: 'missed' });
  assert.doesNotThrow(() => source.recover({ attempt: 2, evidence: 'missed' }));
  assert.deepEqual(infos.filter((l) => l.event === 'sinopac.recover').map((l) => l.fields?.action), ['stream', 'restart-failed', 'stream']);
});

test('換日重新登入：重啟 shioaji 時丟錯（結束程序失敗）→ 回 false，不往上丟', async (t) => {
  const infos: { event: string; fields?: Record<string, unknown> }[] = [];
  let failKill = true;
  const platform: SinopacPlatform = { ...currentPlatform(), kill: (pid) => {
    if (failKill) { failKill = false; throw new Error('kill failed'); }
    try { process.kill(pid); } catch { /* 已經結束 */ }
  } };
  const { source } = await setup(t, {
    nowMs: () => 1_000_000, platform,
    log: { info: (event, fields) => { infos.push({ event, ...(fields ? { fields } : {}) }); }, warn: (event, fields) => { infos.push({ event, ...(fields ? { fields } : {}) }); } },
  });
  source.start();
  await until(() => source.state.kind === 'process' && source.state.process.kind === 'running', 60_000);
  assert.equal(source.relogin(), false);
  assert.deepEqual(infos.filter((l) => l.event === 'sinopac.relogin').map((l) => l.fields?.action), ['restart-failed']);
});

test('不准用真的金鑰時（Linux 部署的閘）：不下載、不看金鑰、不啟動，告訴核心 down；准了自己啟動；下載到一半關上也不啟動', async (t) => {
  let ok = false;
  const asked: string[] = [];
  const bad: ShioajiPin = { url: 'https://example.invalid/x.whl', wheelSha256: '0'.repeat(64), member: 'x', fileName: 'shioaji-fake', binarySha256: '0'.repeat(64) };
  const closed = await setup(t, { allowed: () => ok, allowedPollMs: 10, pin: bad, download: async () => { asked.push('download'); return new Uint8Array([1]); }, secret: (name) => { asked.push(name); return 'x'; } });
  closed.source.start();
  await until(() => closed.source.state.kind === 'notAllowed');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(asked.length, 0);
  assert.deepEqual(closed.emitted.flatMap((d) => (d.type === 'sourceStatus' ? [`${d.venue} ${d.state}`] : [])), ['TWSE down', 'TPEX down'], '只說一次');
  assert.equal(closed.warnings.filter((w) => w.event === 'sinopac.not-allowed').length, 1);
  ok = true;
  await until(() => closed.source.state.kind === 'binary');
  assert.ok(asked.includes('download'));

  // 看第一次時准、之後不准：第一次過了之後才關上。
  let looks = 0;
  const halfway = await setup(t, { allowed: () => looks++ === 0, allowedPollMs: 60_000 });
  halfway.source.start();
  await until(() => halfway.source.state.kind === 'notAllowed');
  assert.equal(halfway.spawned(), 0);
});

test('准不准預設每幾秒看一次；關上之後馬上停伺服器，也等登出做完', async (t) => {
  let ok = true;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = await setup(t, { allowed: () => ok });
  s.source.start();
  await until(() => s.source.listener.kind === 'ok');
  ok = false;
  t.mock.timers.tick(3_000);
  assert.equal(s.source.state.kind, 'notAllowed');
  t.mock.timers.reset();
  s.logoutCode.script = 'setTimeout(() => {}, 300)';
  await s.source.close();
  assert.deepEqual(s.logouts.map((l) => [l.mainAlive, l.child.exitCode]), [[false, 0]]);
});

test('停下之前問的下單鎖，停下之後才回來：不算，不會記到下一個 shioaji 上', async (t) => {
  let asked = 0;
  let answer!: (r: Response) => void;
  const s = await setup(t, { production: true, fetch: ((url: string) => { if (!String(url).endsWith('/api/v1/info')) return Promise.reject(new Error('x')); asked++; return new Promise<Response>((r) => { answer = r; }); }) as typeof fetch });
  s.source.start();
  await until(() => asked === 1);
  const info = () => new Response(JSON.stringify({ simulation: true, agent_harness: { enabled: false } }));
  s.source.stop();
  answer(info());
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([s.source.adapter.mode, s.source.adapter.unlocked, s.source.adapter.harness], ['unknown', false, '']);
  // 對照：沒停的時候算；模式不對時也看得出鎖沒開。
  s.source.start();
  await until(() => asked === 2);
  answer(info());
  await until(() => s.source.adapter.unlocked);
  assert.equal(s.source.adapter.mode, 'mismatch');
  // 看到過就記著：在伺服器來看之前，下一次問到別的（連不到、鎖有開）不會蓋掉。
  for (const [n, body] of [[3, null], [4, { simulation: false, agent_harness: { enabled: true, mode: 'all', bootstrap: 'one_shot_ipc' } }]] as const) {
    const subscribed = s.source.subscribe('TWSE:0000' as Parameters<typeof s.source.subscribe>[0], 'trade');
    await until(() => asked === n);
    answer(new Response(JSON.stringify(body)));
    await subscribed;
    assert.equal(s.source.adapter.unlocked, true);
  }
});
