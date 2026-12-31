// 帳務專用的 shioaji（src/accounting.ts；docs/tasks/accounting.md 第 0 段）：另一把金鑰、另一個埠、自己的資料夾；
// 確認過聽埠的程序、正式模式、下單鎖之後才送；開不成、查完都關乾淨；看盤那支一條帳務路徑都不能叫。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCOUNTING_ALLOWED, ACCOUNTING_SECRETS, accountingDirs, cleanupAccounting, isAccountingAllowed, openAccountingSession } from '../src/accounting.ts';
import type { AccountingSessionOptions } from '../src/accounting.ts';
import { sha256 } from '../src/binary.ts';
import type { ShioajiPin } from '../src/pins.ts';
import { currentPlatform } from '../src/platform/index.ts';
import type { SinopacPlatform } from '../src/platform/index.ts';
import { LOGOUT_ARGS, SINOPAC_SECRETS } from '../src/source.ts';
import { ALLOWED, isAllowed } from '../src/wire.ts';

const TINY = fileURLToPath(new URL('./support/tiny-shioaji.ts', import.meta.url));
const MARKET = { key: `m-${randomBytes(8).toString('hex')}`, secret: `n-${randomBytes(8).toString('hex')}` };
const OWN = { key: `a-${randomBytes(8).toString('hex')}`, secret: `b-${randomBytes(8).toString('hex')}` };
const BOTH: Record<string, string> = {
  [SINOPAC_SECRETS.apiKey]: MARKET.key, [SINOPAC_SECRETS.secretKey]: MARKET.secret,
  [ACCOUNTING_SECRETS.apiKey]: OWN.key, [ACCOUNTING_SECRETS.secretKey]: OWN.secret,
};
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => resolve(typeof a === 'object' && a ? a.port : 0)); });
});
const alive = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

async function setup(t: { after(fn: () => void | Promise<void>): void }, over: Partial<AccountingSessionOptions> & { flags?: string[]; secrets?: Record<string, string>; script?: string } = {}) {
  const { flags = [], secrets = BOTH, script, ...rest } = over;
  const dir = mkdtempSync(join(tmpdir(), 'istock-acc-'));
  const dirs = accountingDirs(dir);
  mkdirSync(dirs.bin, { recursive: true });
  const binary = join(dirs.bin, 'shioaji-fake');
  writeFileSync(binary, 'not really a program');
  const pin: ShioajiPin = { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(readFileSync(binary)) };
  const requests = join(dir, 'requests.ndjson');
  const mains: ChildProcess[] = [];
  const logouts: { cwd: unknown; key: unknown; home: unknown; mainAlive: boolean }[] = [];
  const envs: Record<string, string | undefined>[] = [];
  const logs: string[] = [];
  const port = await freePort();
  const options: AccountingSessionOptions = {
    secret: (name) => secrets[name], dir, today: () => '2026-12-28', port, pin, pollMs: 30, portFreeMs: 200, readEnv: () => undefined, execArgv: [],
    log: { info: (event, fields) => { logs.push(JSON.stringify([event, fields])); }, warn: (event, fields) => { logs.push(JSON.stringify([event, fields])); } },
    spawn: (_file, args, options) => {
      const env = options.env as Record<string, string>;
      if (args[0] === 'utils') {
        assert.deepEqual(args, LOGOUT_ARGS);
        logouts.push({ cwd: options.cwd, key: env['SJ_API_KEY'], home: env['SJ_HOME_PATH'], mainAlive: mains.some(alive) });
        return nodeSpawn(process.execPath, ['-e', ''], options);
      }
      envs.push(env);
      const child = nodeSpawn(process.execPath, script === undefined ? [TINY, ...flags, requests] : ['-e', script], options);
      mains.push(child);
      return child;
    },
    ...rest,
  };
  t.after(() => { for (const c of mains) if (alive(c)) c.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const readRequests = () => (existsSync(requests) ? readFileSync(requests, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { path: string; auth: boolean }) : []);
  /** 開不起來的時候要印的：替身為什麼自己結束、走到哪一步。 */
  const why = (opened: unknown) => [JSON.stringify(opened), existsSync(`${requests}.died`) ? readFileSync(`${requests}.died`, 'utf8') : '替身沒有留下原因', ...logs].join('\n');
  return { options, dir, dirs, mains, logouts, envs, logs, port, readRequests, binary, why };
}

test('允許清單：看盤那支一條帳務路徑都不能叫；帳務那支只有查詢，沒有下單、登入登出、推播', () => {
  const accountingPaths = ACCOUNTING_ALLOWED.filter(([, p]) => p.startsWith('/api/v1/portfolio/') || p === '/api/v1/auth/accounts');
  assert.equal(accountingPaths.length, 9);
  for (const [method, path] of accountingPaths) assert.equal(isAllowed(method, path), false, `看盤那支不能叫 ${path}`);
  for (const [, path] of ALLOWED) assert.ok(!/portfolio|accounts|order/.test(path));
  for (const path of ['/api/v1/order/place_order', '/api/v1/order/cancel_order', '/api/v1/agent/harness', '/api/v1/auth/logout', '/api/v1/portfolio/profitloss_sum', '/api/v1/portfolio/account_balance/x', '/api/v1/stream/data']) {
    for (const method of ['GET', 'POST']) assert.equal(isAccountingAllowed(method, path), false, path);
  }
  assert.equal(isAccountingAllowed('GET', '/api/v1/portfolio/account_balance'), false, '方法不對也不行');
});

test('開得起來：用帳務那把金鑰、自己的埠與資料夾、下單鎖開著；清單外的不送；關掉後程序結束、登出，再叫什麼都不送', async (t) => {
  const s = await setup(t);
  const steps: string[] = [];
  const opened = await openAccountingSession({ ...s.options, onStep: (step) => { steps.push(step); } });
  assert.ok(opened.ok, s.why(opened));
  assert.deepEqual(steps, ['verify', 'spawn', 'login']);
  const { session } = opened;
  assert.equal(s.envs.length, 1);
  const env = s.envs[0]!;
  assert.deepEqual([env['SJ_API_KEY'], env['SJ_SEC_KEY'], env['SJ_HTTP_ADDR'], env['SJ_PRODUCTION'], env['SJ_AGENT_HARNESS'], env['SJ_HTTP_AUTH']], [OWN.key, OWN.secret, `127.0.0.1:${s.port}`, 'true', 'all', 'true']);
  assert.ok(env['SJ_HOME_PATH']!.startsWith(s.dir) && env['SJ_LOG_DIR']!.startsWith(s.dir));
  assert.ok(!Object.values(env).some((v) => v === MARKET.key || v === MARKET.secret));
  assert.deepEqual(s.readRequests().filter((r) => r.auth), [], '確認完以前沒有送過帶金鑰的請求');
  assert.ok((await session.client.post('/api/v1/portfolio/position_unit', { unit: 'Share' })).ok);
  assert.deepEqual(await session.client.post('/api/v1/order/place_order', {}), { ok: false, error: { kind: 'refused' } });
  assert.deepEqual(await session.client.post('/api/v1/data/kbars', {}), { ok: false, error: { kind: 'refused' } });
  const streamed = await new Promise((resolve) => { session.client.stream('/api/v1/stream/data', () => {}, resolve); });
  assert.deepEqual(streamed, { kind: 'refused' });
  assert.deepEqual(s.readRequests().filter((r) => r.auth).map((r) => r.path), ['/api/v1/portfolio/position_unit']);
  assert.equal(session.alive(), true);
  assert.equal(await session.close(), 'ok');
  assert.equal(await session.close(), 'ok', '叫兩次用同一個結果');
  assert.deepEqual(steps.slice(3), ['close']);
  assert.equal(session.alive(), false);
  assert.ok(!alive(s.mains[0]!));
  assert.deepEqual(s.logouts, [{ cwd: s.dirs.work, key: OWN.key, home: s.dirs.home, mainAlive: false }]);
  // 關掉之後別的程式佔住同一個埠：拿不到帶金鑰的請求。
  let got = 0;
  const other = createHttpServer((_req, res) => { got++; res.end('[]'); }).listen(s.port, '127.0.0.1');
  await new Promise((resolve) => other.once('listening', resolve));
  assert.deepEqual(await session.client.post('/api/v1/portfolio/position_unit', {}), { ok: false, error: { kind: 'network' } });
  assert.equal(got, 0);
  other.close();
  assert.equal((JSON.parse(readFileSync(s.dirs.stateFile, 'utf8')) as { pid?: number }).pid, undefined);
  for (const secret of Object.values(BOTH)) assert.ok(!s.logs.join('\n').includes(secret), 'log 裡沒有金鑰');
  assert.ok(s.logs.every((l) => l.startsWith('["accounting.')), 'log 的名稱和看盤那支分得開');
});

test('沒有帳務的金鑰、和看盤那把一樣、有代理設定、埠被佔、查不到誰在聽：不啟動，也不改用看盤那把', async (t) => {
  const { [ACCOUNTING_SECRETS.secretKey]: _gone, ...noSecret } = BOTH;
  const marketOnly = { [SINOPAC_SECRETS.apiKey]: MARKET.key, [SINOPAC_SECRETS.secretKey]: MARKET.secret };
  const platform = (list: { pid: number; address: string }[] | undefined): SinopacPlatform => ({ ...currentPlatform(), listeners: async () => list });
  const cases: [string, Parameters<typeof setup>[1]][] = [
    ['noKey', { secrets: noSecret }],
    ['noKey', { secrets: marketOnly }],
    ['sameKey', { secrets: { ...BOTH, [ACCOUNTING_SECRETS.apiKey]: MARKET.key } }],
    ['sameKey', { secrets: { ...BOTH, [ACCOUNTING_SECRETS.secretKey]: MARKET.secret } }],
    ['proxy', { readEnv: (name) => ({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.example:1' })[name] }],
    ['unreadable', { platform: platform(undefined) }],
  ];
  for (const [reason, over] of cases) {
    const s = await setup(t, over);
    assert.deepEqual(await openAccountingSession(s.options), { ok: false, reason });
    assert.equal(s.envs.length, 0, reason);
  }
  const s = await setup(t);
  const holder = createServer().listen(s.port, '127.0.0.1');
  await new Promise((resolve) => holder.once('listening', resolve));
  assert.deepEqual(await openAccountingSession(s.options), { ok: false, reason: 'portBusy' });
  holder.close();
  assert.equal(s.envs.length, 0);
});

test('啟動時出錯（資料夾建不起來）：說是程序的問題、關乾淨，不會丟出去', async (t) => {
  const s = await setup(t);
  mkdirSync(s.dirs.home, { recursive: true });
  writeFileSync(join(s.dirs.home, 'temp'), '');
  const steps: string[] = [];
  const opened = await openAccountingSession({ ...s.options, onStep: (step) => { steps.push(step); } });
  assert.equal(!opened.ok && opened.reason, 'process');
  assert.deepEqual([steps, s.mains.length], [['verify', 'close'], 0]);
});

test('AC-0-2：說自己是模擬模式、或下單鎖沒開：馬上關掉、登出，一個帶金鑰的請求都沒送', async (t) => {
  // 兩個都不對時說的是鎖：伺服器看到它才會把閘關上。
  for (const [flags, reason] of [[['--simulation'], 'simulation'], [['--unlocked'], 'unlocked'], [['--simulation', '--unlocked'], 'unlocked']] as const) {
    const s = await setup(t, { flags: [...flags] });
    assert.deepEqual(await openAccountingSession(s.options), { ok: false, reason });
    assert.deepEqual(s.readRequests().filter((r) => r.auth), []);
    assert.ok(!alive(s.mains[0]!));
    assert.equal(s.logouts.length, 1);
  }
});

test('聽埠的不是自己開的那一個、或聽在 127.0.0.1 以外：關掉，不送', async (t) => {
  for (const wrong of [(pid: number) => ({ pid: pid + 1, address: '127.0.0.1' }), (pid: number) => ({ pid, address: '0.0.0.0' })]) {
    let s: Awaited<ReturnType<typeof setup>>;
    const platform: SinopacPlatform = { ...currentPlatform(), listeners: async () => { const pid = s.mains[0]?.pid; return pid ? [wrong(pid)] : []; } };
    s = await setup(t, { platform });
    const opened = await openAccountingSession(s.options);
    assert.ok(!opened.ok && opened.reason === 'listener');
    assert.deepEqual(s.readRequests(), []);
    assert.ok(!alive(s.mains[0]!));
  }
});

test('它自己結束了：說原因的種類（不含原文），不重啟；等太久、伺服器要停了也關掉', async (t) => {
  const died = await setup(t, { script: 'process.stderr.write("login failed for ACCT-SECRET-1 INVALID_API_KEY\\n"); process.exit(3)' });
  const result = await openAccountingSession(died.options);
  assert.ok(!result.ok);
  assert.deepEqual([result.reason, result.exit?.code, result.exit?.kinds, result.exit?.codes], ['exited', 3, ['login'], ['INVALID_API_KEY']]);
  assert.ok(!JSON.stringify([result, died.logs]).includes('ACCT-SECRET-1'));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(died.envs.length, 1);

  const silent = await setup(t, { script: 'setInterval(() => {}, 1000)', startTimeoutMs: 200 });
  assert.deepEqual(await openAccountingSession(silent.options), { ok: false, reason: 'timeout' });
  assert.ok(!alive(silent.mains[0]!));

  const stop = new AbortController();
  const waiting = await setup(t, { script: 'setInterval(() => {}, 1000)', signal: stop.signal });
  // 程序起來之後才要它停：Windows 上啟動之前的準備可能就超過 0.1 秒，用固定的時間會停在還沒啟動的時候。
  const started = setInterval(() => { if (waiting.mains[0]) { clearInterval(started); stop.abort(); } }, 5);
  t.after(() => clearInterval(started));
  assert.deepEqual(await openAccountingSession(waiting.options), { ok: false, reason: 'cancelled' });
  assert.ok(!alive(waiting.mains[0]!));
});

test('查到一半它結束了：不再送、不重啟，問得到結束的種類；關掉照樣登出', async (t) => {
  const s = await setup(t);
  const opened = await openAccountingSession(s.options);
  assert.ok(opened.ok);
  s.mains[0]!.kill('SIGKILL');
  for (let i = 0; opened.session.alive() && i < 200; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(opened.session.alive(), false);
  assert.ok(opened.session.exit());
  assert.deepEqual(await opened.session.client.post('/api/v1/portfolio/margin', {}), { ok: false, error: { kind: 'network' } });
  // 看盤那支當掉 5 秒後會重啟；這支不會。
  await new Promise((r) => setTimeout(r, 5_300));
  assert.equal(s.envs.length, 1);
  assert.equal(await opened.session.close(), 'ok');
});

test('伺服器上次當掉時留下的帳務程序：啟動時清掉；編號被別的程式重用時不動它', async (t) => {
  const s = await setup(t);
  const platform = currentPlatform();
  const left = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { left.kill('SIGKILL'); });
  await new Promise((resolve) => left.once('spawn', resolve));
  const info = (await platform.processInfo(left.pid!))!;
  const gone = new Promise((resolve) => left.once('exit', resolve));
  writeFileSync(s.dirs.stateFile, JSON.stringify({ pid: left.pid, startedAt: 'other', path: info.path }));
  await cleanupAccounting(s.dir, s.options.log, platform);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(alive(left));
  writeFileSync(s.dirs.stateFile, JSON.stringify({ pid: left.pid, startedAt: info.startedAt, path: info.path }));
  await cleanupAccounting(s.dir, s.options.log, platform);
  await gone;
});
