// 第 8 段：永豐的來源接上伺服器（src/source.ts）。8-1 的 canSend：聽那個埠的全部是自己啟動的那一個程序、只聽 127.0.0.1，
// 才送帶金鑰的請求；沒有金鑰不啟動；子程序的環境變數的名稱查得到、值不出現。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MarketData } from '@istock/sdk';
import { sha256 } from '../src/binary.ts';
import type { ShioajiPin } from '../src/pins.ts';
import { currentPlatform } from '../src/platform/index.ts';
import type { SinopacPlatform } from '../src/platform/index.ts';
import { createSinopacSource, LOGOUT_ARGS, proxyWouldIntercept, SINOPAC_SECRETS } from '../src/source.ts';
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
  mkdirSync(join(programDir, 'bin'), { recursive: true });
  const binary = join(programDir, 'bin', 'shioaji-fake');
  writeFileSync(binary, 'not really a program');
  const pin: ShioajiPin = { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(readFileSync(binary)) };
  const requests = join(dir, 'requests.ndjson');
  const port = await freePort();
  const emitted: MarketData[] = [];
  let spawned = 0;
  const logouts: { args: string[]; envNames: string[]; stdio: unknown }[] = [];
  const source = createSinopacSource({
    emit: (d) => emitted.push(d), systemNow: () => Date.now() * 1000, secret: (name) => secrets[name],
    programDir, privateDir: join(dir, 'private'), port, production: false, today: () => '2026-12-02', pin,
    spawn: (_file, args, options) => {
      // 停下時的登出：記下參數與環境變數的名稱（不記值），馬上結束。
      if (args[0] === 'utils') { logouts.push({ args: [...args], envNames: Object.keys(options.env ?? {}), stdio: options.stdio }); return nodeSpawn(process.execPath, ['-e', ''], options); }
      spawned++; return nodeSpawn(process.execPath, [TINY, requests], options);
    },
    listenerPollMs: 50,
    ...over,
  });
  t.after(async () => { await source.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const readRequests = () => (existsSync(requests) ? readFileSync(requests, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { path: string; auth: boolean }) : []);
  return { source, emitted, readRequests, spawned: () => spawned, port, logouts };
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
  assert.ok(emitted.some((d) => d.type === 'sourceStatus' && d.state === 'down'));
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
  await until(() => spawned() >= 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(spawned(), 1, '同時來的 start 只跑一次');
  source.stop();
  source.start();
  await until(() => spawned() >= 2);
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

test('8-1 補做：正常停下（close）時，程序結束之後用同一支程式登出並清掉登入暫存；金鑰只在環境變數、輸出不接', async (t) => {
  const { source, logouts } = await setup(t);
  source.start();
  await until(() => source.listener.kind === 'ok', 60_000);
  assert.equal(await source.close(), 'ok');
  assert.deepEqual(logouts.map((l) => l.args), [[...LOGOUT_ARGS]]);
  assert.ok(logouts[0]!.envNames.includes('SJ_API_KEY') && logouts[0]!.envNames.includes('SJ_SEC_KEY') && logouts[0]!.envNames.includes('SJ_HOME_PATH'));
  assert.ok(!logouts[0]!.args.some((a) => a.includes(KEY) || a.includes(SECRET)), '金鑰不放參數');
  assert.equal(logouts[0]!.stdio, 'ignore');
  assert.equal(await source.close(), 'skipped', '已經登出過的不再跑');
});

test('8-1 補做：沒啟動過程式（沒金鑰）時停下不登出；登出卡住時最多等設定的時間就停掉它', async (t) => {
  const { source, logouts } = await setup(t, {}, {});
  source.start();
  await until(() => source.state.kind === 'noKey');
  assert.equal(await source.close(), 'skipped');
  assert.deepEqual(logouts, []);

  const { source: stuck } = await setup(t, {
    logoutTimeoutMs: 200,
    spawn: (_file, _args, options) => nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options),
  });
  stuck.start();
  await until(() => stuck.state.kind === 'process' && stuck.state.process.kind === 'running');
  const started = Date.now();
  assert.equal(await stuck.close(), 'timeout');
  assert.ok(Date.now() - started < 6_000);
});
