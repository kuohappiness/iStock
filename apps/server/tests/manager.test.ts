// 管家（docs/tasks/linux-host.md 3.3、第 2 段）：裝一版、開關伺服器、停乾淨。真的容器由 tools/linux-host-check.mjs 查。
// 要開子程序、看 /proc、用捷徑的只在 Linux 跑；純粹算的每個平台都跑。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateHostFrom } from '../src/platform/linux/manager/serve-host.ts';
import { answering } from '../src/platform/linux/manager/ask-server.ts';
import { askManager, listenControl } from '../src/platform/linux/manager/control.ts';
import { parseObject, readUntrusted, writeAtomic } from '../src/platform/linux/manager/files.ts';
import { BUILD_LIMIT_MS, externalPackages, isReady, parseWeb, prepareVersion, WEB_MAX_BYTES } from '../src/platform/linux/manager/install.ts';
import type { InstallOptions } from '../src/platform/linux/manager/install.ts';
import { layoutArgs, parseLayout } from '../src/platform/linux/manager/layout.ts';
import { serverArgs } from '../src/platform/linux/manager/main.ts';
import { prepareUntilReady, RESTART_AFTER, RETRY_MS } from '../src/platform/linux/manager/prepare.ts';
import { strayProcesses } from '../src/platform/linux/manager/processes.ts';
import { createSupervisor, TIMES } from '../src/platform/linux/manager/supervisor.ts';
import type { SupervisorOptions } from '../src/platform/linux/manager/supervisor.ts';
import { createSwitch } from '../src/platform/linux/manager/switch.ts';
import { tempDir } from './harness.ts';
import { until } from './server-harness.ts';

const linux = { skip: process.platform === 'linux' ? false : '只在 Linux 跑', timeout: 60_000 };
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const COMMIT = 'a'.repeat(40);
const LAYOUT = { app: '/app', data: '/data', keys: '/keys', sockets: '/run/istock', serveStatus: '/serve-status', ask: '/ask', build: '/build', version: COMMIT }; // leak-ok: 容器裡的資料夾，不是金鑰

const write = (path: string, text: string | Buffer) => { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, text); };
const web = (...files: unknown[]) => JSON.stringify({ files });
const page = { path: 'index.html', data: Buffer.from('<p>頁面</p>').toString('base64') };

test('讀別的容器寫的檔：捷徑、具名管道、太大的都不讀', linux, (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'a.json');
  writeAtomic(file, '{"a":1}');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['a.json'], '沒有留下暫存檔');
  assert.equal(readUntrusted(file, 7), '{"a":1}');
  assert.equal(readUntrusted(file, 6), undefined);
  fs.symlinkSync(file, join(dir, 'link'));
  execFileSync('mkfifo', [join(dir, 'pipe')]);
  for (const name of ['link', 'pipe', 'none', '.']) assert.equal(readUntrusted(join(dir, name), 100), undefined, name);
  assert.deepEqual([parseObject('{"a":1}'), parseObject('[1]'), parseObject('null'), parseObject('{'), parseObject(undefined)], [{ a: 1 }, undefined, undefined, undefined, undefined]);
});

test('外部套件照這個 repo 真的鎖檔算得出來：伺服器多用一個套件、或它自己又要別的套件時，這裡先紅', () => {
  const found = externalPackages(REPO);
  assert.deepEqual(found.map(({ name }) => name), ['zod']);
  const { version } = JSON.parse(fs.readFileSync(join(REPO, 'node_modules/.pnpm/node_modules/zod/package.json'), 'utf8').toString()) as { version: string };
  assert.equal(found[0]!.version, version);
});

/** 一個很小的 repo：伺服器用到一個自己的套件和一個外部套件。 */
function smallRepo(dir: string, change: { lock?: (text: string) => string; dependencies?: Record<string, string> } = {}): Buffer {
  const source = join(dir, 'tgz');
  write(join(source, 'package/package.json'), '{"name":"dep","version":"1.2.3","type":"module","exports":"./index.js"}');
  write(join(source, 'package/index.js'), 'export const dep = "外部";');
  execFileSync('tar', ['-czf', join(dir, 'dep.tgz'), '-C', source, 'package']);
  const bytes = fs.readFileSync(join(dir, 'dep.tgz'));
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const repo = join(dir, 'repo');
  for (const group of ['apps', 'packages', 'adapters', 'modules']) fs.mkdirSync(join(repo, group), { recursive: true });
  write(join(repo, 'apps/server/package.json'), JSON.stringify({ name: '@istock/server', dependencies: { '@istock/sdk': 'workspace:*', ...change.dependencies } }));
  write(join(repo, 'packages/sdk/package.json'), JSON.stringify({ name: '@istock/sdk', type: 'module', exports: './index.js', dependencies: { dep: '1.2.3' } }));
  write(join(repo, 'packages/sdk/index.js'), 'export { dep } from "dep";');
  write(join(repo, 'apps/server/try.mjs'), 'import { dep } from "@istock/sdk"; console.log(dep);');
  const lock = `packages:\n\n  dep@1.2.3:\n    resolution: {integrity: ${integrity}}\n\nsnapshots:\n\n  dep@1.2.3: {}\n`;
  write(join(repo, 'pnpm-lock.yaml'), (change.lock ?? ((text) => text))(lock));
  return bytes;
}

test('外部套件的雜湊、名稱、相依有一個不對就不裝', linux, (t) => {
  const bad: [string, Parameters<typeof smallRepo>[1], RegExp][] = [
    ['鎖檔沒有這一版', { lock: (text) => text.replaceAll('1.2.3', '1.2.4') }, /沒有 dep 的雜湊/],
    ['雜湊不是 sha512', { lock: (text) => text.replace('sha512-', 'sha1-') }, /沒有 dep 的雜湊/],
    ['它還要別的套件', { lock: (text) => text.replace('dep@1.2.3: {}', 'dep@1.2.3:\n    dependencies:\n      other: 1.0.0') }, /還要別的套件/],
    ['不是寫死的版本', { dependencies: { other: '^1.0.0' } }, /名稱或版本不對/],
    ['名稱想走到別的地方', { dependencies: { '../x': '1.0.0' } }, /名稱或版本不對/],
    ['repo 裡沒有的自己的套件', { dependencies: { '@istock/none': 'workspace:*' } }, /名稱或版本不對/],
  ];
  for (const [name, change, expected] of bad) {
    const dir = tempDir(t);
    smallRepo(dir, change);
    assert.throws(() => externalPackages(join(dir, 'repo')), expected, name);
  }
});

test('打包的結果當不信任的資料看：有一個檔不對就整份不要', () => {
  assert.throws(() => parseWeb(web({ path: 'a.js', data: '' })), /沒有網頁/);
  assert.deepEqual(parseWeb(web(page, { path: 'assets/a-1_b.js', data: '' })).map((f) => [f.path, f.data.toString()]), [['index.html', '<p>頁面</p>'], ['assets/a-1_b.js', '']]);
  const paths = ['../x', 'a/../x', '/etc/x', './x', 'a//b', 'a/', '.env', 'a/.x', 'a\\b', 'a b', 'a\nb', '', 'x'.repeat(201)];
  for (const path of paths) assert.throws(() => parseWeb(web(page, { path, data: '' })), /不該有的檔/, JSON.stringify(path));
  for (const file of [null, 1, {}, { path: 'a' }, { path: 'a', data: 1 }, { path: 1, data: '' }, page]) assert.throws(() => parseWeb(web(page, file)), /不該有的檔/, JSON.stringify(file));
  for (const text of [undefined, '', '[]', '{}', web(), '{"files":{}}', web(...Array.from({ length: 2001 }, (_, i) => ({ path: `f${i}`, data: '' })))]) assert.throws(() => parseWeb(text), /看不懂/);
});

interface Request { id: string; commit: string }

function installing(t: TestContext, change: Partial<InstallOptions> = {}) {
  const dir = tempDir(t);
  const bytes = smallRepo(dir);
  const ask = join(dir, 'ask');
  const build = join(dir, 'build');
  fs.mkdirSync(ask);
  fs.mkdirSync(build);
  const urls: string[] = [];
  const options: InstallOptions = {
    dir: join(dir, 'repo'), commit: COMMIT, ask, build, log() {}, signal: new AbortController().signal, pollMs: 5, buildLimitMs: 30_000,
    download: (url) => { urls.push(url); return Promise.resolve(bytes); }, ...change,
  };
  const asked = () => parseObject(readUntrusted(join(ask, 'build.json'), 4096)) as Request | undefined;
  /** 等到有（新的）要求，照 answer 回。 */
  const builder = async (answer: (request: Request) => Record<string, unknown>, packed = web(page, { path: 'assets/app.js', data: '' }), before?: string) => {
    assert.ok(await until(() => asked() !== undefined && asked()!.id !== before));
    const request = asked()!;
    write(join(build, `web-${request.commit}.json`), packed);
    writeAtomic(join(build, 'result.json'), JSON.stringify(answer(request)));
    return request;
  };
  return { options, urls, asked, builder };
}
const good = ({ id, commit }: Request) => ({ id, commit, ok: true });

test('裝一版：套件接好、網頁放好、最後才放記號；裝好的不再裝', linux, async (t) => {
  const { options, urls, asked, builder } = installing(t);
  write(join(options.dir, 'node_modules/old/x'), '上次做到一半的');
  write(join(options.dir, 'apps/web/dist/old.js'), '上次的');
  const work = prepareVersion(options);
  await until(() => asked() !== undefined);
  assert.equal(isReady(options.dir), false);
  assert.equal(fs.statSync(join(options.ask, 'build.json')).mode & 0o777, 0o644, 'builder 是別的帳號，要讀得到');
  await builder(good);
  await work;
  assert.equal(isReady(options.dir), true);
  assert.deepEqual(urls, ['https://registry.npmjs.org/dep/-/dep-1.2.3.tgz']);
  assert.equal(execFileSync(process.execPath, [join(options.dir, 'apps/server/try.mjs')], { encoding: 'utf8' }).trim(), '外部');
  assert.deepEqual(fs.readdirSync(join(options.dir, 'node_modules')).sort(), ['@istock', 'dep']);
  assert.deepEqual(fs.readdirSync(join(options.dir, 'apps/web/dist'), { recursive: true }).sort(), ['assets', 'assets/app.js', 'index.html']);
  await prepareVersion(options);
  assert.equal(urls.length, 1);
});

test('裝不好就沒有記號：下載的套件被換過、打包失敗、結果不對、等不到、被叫停', linux, async (t) => {
  const swapped = installing(t, { download: () => Promise.resolve(Buffer.from('別的東西')) });
  await assert.rejects(prepareVersion(swapped.options), /和鎖檔的雜湊不一樣/);
  assert.equal(swapped.asked(), undefined);

  const cases: [string, Parameters<ReturnType<typeof installing>['builder']>[0], string | undefined, RegExp][] = [
    ['失敗', ({ id }) => ({ id, ok: false, step: 'build' }), undefined, /沒有打包成功（build）/],
    ['步驟亂寫', ({ id }) => ({ id, ok: false, step: '\u001b[31m' }), undefined, /沒有打包成功（不明的步驟）/],
    ['沒有首頁', good, web({ path: 'a.js', data: '' }), /沒有網頁/],
    ['路徑不對', good, web(page, { path: '../../x', data: '' }), /不該有的檔/],
  ];
  for (const [name, answer, packed, expected] of cases) {
    const { options, builder } = installing(t);
    await Promise.all([assert.rejects(prepareVersion(options), expected, name), builder(answer, packed)]);
    assert.equal(isReady(options.dir), false, name);
  }

  const late = installing(t, { buildLimitMs: 50 });
  write(join(late.options.build, 'result.json'), JSON.stringify({ id: '別的要求', ok: true }));
  await assert.rejects(prepareVersion(late.options), /等不到 builder/);

  const ending = new AbortController();
  const stopped = installing(t, { signal: ending.signal });
  const work = assert.rejects(prepareVersion(stopped.options), /要結束了/);
  await until(() => stopped.asked() !== undefined);
  ending.abort(new Error('要結束了'));
  await work;
});

test('builder 說做好了、檔卻不能用：重新要求，不會一直讀同一個壞的', linux, async (t) => {
  const { options, asked, builder } = installing(t);
  const broken = assert.rejects(prepareVersion(options), /看不懂/);
  const { id } = await builder(good, '');
  await broken;
  const again = prepareVersion(options);
  assert.notEqual((await builder(good, undefined, id)).id, id);
  await again;
  assert.equal(isReady(options.dir), true);
  assert.equal(asked()!.commit, COMMIT);
});

test('打包的檔太大就不讀進記憶體', linux, async (t) => {
  const { options, asked } = installing(t);
  const work = assert.rejects(prepareVersion(options), /看不懂/);
  await until(() => asked() !== undefined);
  // 內容是好的，只是後面補了空白，超過上限。
  write(join(options.build, `web-${COMMIT}.json`), web(page).padEnd(WEB_MAX_BYTES + 1));
  writeAtomic(join(options.build, 'result.json'), JSON.stringify(good(asked()!)));
  await work;
  assert.ok(WEB_MAX_BYTES <= 16 * 1024 * 1024);
});

test('中途重開：接著等同一個要求；上次失敗的才重新要求', linux, async (t) => {
  const { options, asked, builder } = installing(t);
  const ending = new AbortController();
  const first = assert.rejects(prepareVersion({ ...options, signal: ending.signal }));
  await until(() => asked() !== undefined);
  const { id } = asked()!;
  ending.abort(new Error('重開'));
  await first;
  const second = assert.rejects(prepareVersion(options), /沒有打包成功/);
  assert.equal((await builder((request) => ({ id: request.id, ok: false, step: 'download' }))).id, id);
  await second;
  const third = prepareVersion(options);
  assert.notEqual((await builder(good, undefined, id)).id, id);
  await third;
  assert.equal(isReady(options.dir), true);
});

test('一直裝不起來：先在原地試，之後等越來越久才重開容器；重開之後接著算，換了一版重新算', linux, async (t) => {
  const file = join(tempDir(t), 'failures.json');
  const minutes: number[] = [];
  /** 開一次管家：裝幾次、有沒有要重開、裝好了沒。 */
  const boot = async (version: string, install: () => Promise<void>, signal = new AbortController().signal, wait = (ms: number) => { minutes.push(ms / 60_000); return Promise.resolve(); }) => {
    let tries = 0;
    let restarts = 0;
    const ready = await prepareUntilReady({ version, file, signal, wait, install: () => { tries++; return install(); }, restart: () => { restarts++; }, log() {} });
    return { tries, restarts, ready };
  };
  const fail = () => Promise.reject(new Error('壞的'));
  assert.deepEqual(await boot('a', fail), { tries: 3, restarts: 1, ready: false });
  for (let i = 0; i < 3; i++) assert.deepEqual(await boot('a', fail), { tries: 1, restarts: 1, ready: false });
  assert.deepEqual(minutes.splice(0), [1, 5, 30, 60, 120, 120]);
  assert.deepEqual(await boot('b', fail), { tries: 3, restarts: 1, ready: false });
  assert.deepEqual(minutes.splice(0), [1, 5, 30]);
  assert.deepEqual(await boot('b', () => Promise.resolve()), { tries: 1, restarts: 0, ready: true });
  assert.equal(fs.existsSync(file), false);
  // 等的時候容器要停：不再試，也不當成要重開。
  for (const before of [0, RESTART_AFTER]) {
    fs.writeFileSync(file, JSON.stringify({ version: 'c', failures: before }));
    const ending = new AbortController();
    assert.deepEqual(await boot('c', fail, ending.signal, () => { ending.abort(); return Promise.resolve(); }), { tries: 1, restarts: 0, ready: false });
  }
  for (const text of ['', '{"version":"d","failures":-1}', '{"version":"d","failures":"9"}']) {
    fs.writeFileSync(file, text);
    let first = true;
    assert.equal((await boot('d', () => { if (first) { first = false; return fail(); } return Promise.resolve(); })).ready, true);
    assert.deepEqual(minutes.splice(0), [RETRY_MS[0]! / 60_000], text);
  }
});

test('容器裡還有哪些程序：第一個程序底下的，扣掉管家與伺服器；終端機那一棵、等人收的不算', (t) => {
  const proc = tempDir(t);
  const add = (pid: number, name: string, state: string, parent: number) => { write(join(proc, String(pid), 'stat'), `${pid} (${name}) ${state} ${parent} 1 1 0`); };
  add(1, 'bash', 'S', 0);
  add(10, 'node', 'S', 1);
  add(20, 'node', 'S', 10);
  add(21, 'child of server', 'S', 20);
  add(30, 'odd ) name (', 'S', 1);
  add(31, 'orphan', 'R', 30);
  add(32, 'zombie', 'Z', 1);
  add(40, 'sh', 'S', 0);
  add(41, 'docker exec', 'S', 40);
  write(join(proc, 'self', 'x'), '');
  fs.mkdirSync(join(proc, '50'));
  assert.deepEqual(strayProcesses(new Set([20]), 10, proc).sort(), [21, 30, 31]);
  assert.deepEqual(strayProcesses(new Set(), 10, proc).sort(), [20, 21, 30, 31]);
});

/** 用真的子程序：program 是伺服器要跑的程式，strays 由測試給。 */
function supervised(t: TestContext, program: string, change: Partial<SupervisorOptions> = {}) {
  const log: string[] = [];
  let stuck = 0;
  const supervisor = createSupervisor({
    file: process.execPath, args: ['-e', program], cwd: tempDir(t), healthy: () => Promise.resolve(true), strays: () => [],
    log: (text) => { log.push(text); }, onStuck: () => { stuck++; }, stopMs: 3000, strayMs: 100, backoffMs: [30, 90], steadyMs: 60_000, pollMs: 5, watchMs: 60_000, silentMax: 5, ...change,
  });
  t.after(async () => { await supervisor.stop(); });
  return { supervisor, log, stuck: () => stuck };
}
const LONG = 'setInterval(() => {}, 1000)';

test('開起來、好了、停好：狀態跟著走，重複叫沒有第二份', linux, async (t) => {
  let healthy = false;
  const { supervisor, log } = supervised(t, LONG, { healthy: () => Promise.resolve(healthy) });
  assert.equal(await supervisor.stop(), 'stopped');
  assert.equal(supervisor.state, 'off');
  supervisor.start();
  const { pid } = supervisor;
  supervisor.start();
  assert.deepEqual([supervisor.state, supervisor.pid], ['starting', pid]);
  healthy = true;
  assert.ok(await until(() => supervisor.state === 'running'));
  const [a, b] = [supervisor.stop(), supervisor.stop()];
  assert.equal(supervisor.state, 'stopping');
  supervisor.start();
  assert.deepEqual(await Promise.all([a, b]), ['stopped', 'stopped']);
  assert.deepEqual([supervisor.state, supervisor.pid, supervisor.since, supervisor.crashes], ['off', undefined, undefined, 0]);
  assert.throws(() => process.kill(pid!, 0));
  assert.ok(!log.some((text) => /強制結束/.test(text)), '自己停的，不是等到時間到');
  supervisor.start();
  assert.ok(await until(() => supervisor.state === 'running'));
});

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

test('自己結束了就再開，間隔拉長；重新按開始，間隔從頭算', linux, async (t) => {
  const { supervisor, log } = supervised(t, 'process.exit(3)', { backoffMs: [30, 90, 60_000], healthy: () => Promise.resolve(false) });
  supervisor.start();
  assert.ok(await until(() => supervisor.crashes === 3));
  assert.match(log[0]!, /結束代碼 3/);
  await pause(400);
  assert.deepEqual([supervisor.crashes, supervisor.state], [3, 'waiting'], '第三次之後要等很久');
  assert.equal(await supervisor.stop(), 'stopped');
  supervisor.start();
  assert.ok(await until(() => supervisor.crashes === 6));
});

test('等著再開、或還在清上一次留下的程序時叫停：不會自己又開起來', linux, async (t) => {
  const waiting = supervised(t, 'process.exit(3)', { backoffMs: [200], healthy: () => Promise.reject(new Error('還沒好')) });
  waiting.supervisor.start();
  assert.ok(await until(() => waiting.supervisor.state === 'waiting'));
  assert.equal(await waiting.supervisor.stop(), 'stopped');

  let left = [999_999];
  const clearing = supervised(t, 'process.exit(3)', { backoffMs: [20], strays: () => left, strayMs: 5000, kill: () => {} });
  clearing.supervisor.start();
  assert.ok(await until(() => clearing.supervisor.crashes === 1));
  const stop = clearing.supervisor.stop();
  left = [];
  assert.equal(await stop, 'stopped');
  await pause(500);
  for (const { supervisor } of [waiting, clearing]) assert.deepEqual([supervisor.state, supervisor.crashes], ['off', 1]);
});

test('跑得夠久才結束的，間隔從頭算', linux, async (t) => {
  const { supervisor } = supervised(t, 'setTimeout(() => process.exit(1), 50)', { steadyMs: 10, backoffMs: [20, 60_000] });
  supervisor.start();
  assert.ok(await until(() => supervisor.crashes >= 3));
});

test('不肯停就強制結束；程式不存在也只是等一下再開', linux, async (t) => {
  const { supervisor, log } = supervised(t, `process.on('SIGTERM', () => {}); console.log('on'); ${LONG}`, { stopMs: 300 });
  supervisor.start();
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  assert.equal(await supervisor.stop(), 'stopped');
  assert.ok(log.some((text) => /強制結束/.test(text)));

  const missing = supervised(t, '', { file: '/no/such/file', healthy: () => Promise.resolve(false) });
  missing.supervisor.start();
  assert.ok(await until(() => missing.supervisor.crashes >= 1));
  assert.match(missing.log[0]!, /ENOENT/);
});

test('伺服器留下的程序：先請它結束、再強制結束；清不掉就不說停好了', linux, async (t) => {
  const polite = spawn('sleep', ['100']);
  const rude = spawn('sh', ['-c', 'trap "" TERM; echo on; while :; do sleep 0.1; done']);
  t.after(() => { polite.kill('SIGKILL'); rude.kill('SIGKILL'); });
  await new Promise((resolve) => { rude.stdout.once('data', resolve); });
  const alive = () => [polite, rude].filter((child) => child.exitCode === null && child.signalCode === null).map((child) => child.pid!);
  const { supervisor } = supervised(t, LONG, { strays: alive, strayMs: 300 });
  supervisor.start();
  assert.equal(await supervisor.stop(), 'stopped');
  assert.deepEqual([polite.signalCode, rude.signalCode], ['SIGTERM', 'SIGKILL']);

  let left = [999_999];
  const signals: string[] = [];
  const never = supervised(t, LONG, { strays: () => left, strayMs: 20, kill: (_, signal) => { signals.push(signal); } });
  never.supervisor.start();
  assert.equal(await never.supervisor.stop(), 'stuck');
  assert.equal(never.supervisor.state, 'stopping');
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  left = [];

  left = [999_999];
  const crashed = supervised(t, 'process.exit(1)', { strays: () => left, strayMs: 20, kill: () => {} });
  crashed.supervisor.start();
  assert.ok(await until(() => crashed.stuck() === 1));
  assert.equal(crashed.supervisor.crashes, 1, '清不掉就不再開第二份');
  left = [];
});

test('開著但一直不回答：連續幾次才當成卡住，結束它再開；偶爾沒回答的不動；不理會結束的也收得掉', linux, async (t) => {
  let answers: (() => boolean) = () => true;
  const up = join(tempDir(t), 'up');
  // 不理會結束的訊號之後才算開好。
  const { supervisor, log } = supervised(t, `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(up)} + process.pid, ''); setInterval(() => {}, 1000)`, { healthy: () => Promise.resolve(fs.existsSync(`${up}${supervisor.pid}`) && answers()), watchMs: 10, silentMax: 3, stopMs: 100 });
  supervisor.start();
  assert.ok(await until(() => supervisor.state === 'running'));
  const { pid } = supervisor;
  let asked = 0;
  answers = () => ++asked % 3 === 0;
  assert.ok(await until(() => asked >= 12));
  assert.deepEqual([supervisor.pid, supervisor.crashes], [pid, 0], '連兩次沒回答又好了：不動');
  answers = () => false;
  assert.ok(await until(() => supervisor.crashes === 1));
  // 重開的那一份還沒好：不能當成卡住。
  assert.ok(await until(() => supervisor.state === 'starting'));
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  answers = () => true;
  assert.ok(await until(() => supervisor.state === 'running' && supervisor.pid !== pid));
  assert.equal(log.filter((text) => /當成卡住/.test(text)).length, 1);
  assert.throws(() => process.kill(pid!, 0));
  // 卡住、正在結束它的時候按停止：停得好，不會又自己開起來。
  answers = () => false;
  assert.ok(await until(() => log.filter((text) => /當成卡住/.test(text)).length === 2));
  assert.equal(await supervisor.stop(), 'stopped');
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual([supervisor.state, supervisor.crashes], ['off', 1]);
  // 停掉又重新開：看上一份的不再看。
  answers = () => true;
  supervisor.start();
  assert.ok(await until(() => supervisor.state === 'running'));
  await supervisor.stop();
  answers = () => false;
  supervisor.start();
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual([supervisor.state, log.filter((text) => /當成卡住/.test(text)).length], ['starting', 2]);
});

test('當成卡住、正在結束它的時候又按停止：只請它結束一次，讓它收尾完', linux, async (t) => {
  const dir = tempDir(t);
  // 和伺服器一樣只接第一次：再收到一次就照預設馬上結束。
  const program = `process.once('SIGTERM', () => setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(join(dir, 'done'))}, ''); process.exit(); }, 200)); require('fs').writeFileSync(${JSON.stringify(join(dir, 'up'))}, ''); setInterval(() => {}, 1000)`;
  let answers = true;
  const { supervisor, log } = supervised(t, program, { healthy: () => Promise.resolve(answers && fs.existsSync(join(dir, 'up'))), watchMs: 5, silentMax: 2 });
  supervisor.start();
  assert.ok(await until(() => supervisor.state === 'running'));
  answers = false;
  assert.ok(await until(() => log.some((text) => /當成卡住/.test(text))));
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(await supervisor.stop(), 'stopped');
  assert.ok(fs.existsSync(join(dir, 'done')));
});

test('真的問伺服器：回什麼都算；程式停住時 socket 連得上也不算；繼續跑就又算', linux, async (t) => {
  const path = join(tempDir(t), 'server.sock');
  assert.equal(await answering(path, 200), false, '沒有人在聽');
  const child = spawn(process.execPath, ['-e', `require('http').createServer((q, r) => { r.statusCode = 421; r.end(); }).listen(${JSON.stringify(path)}, () => console.log('ok'))`], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { child.kill('SIGKILL'); });
  await new Promise((resolve) => { child.stdout.once('data', resolve); });
  assert.equal(await answering(path, 5000), true);
  child.kill('SIGSTOP');
  assert.equal(await answering(path, 200), false);
  child.kill('SIGCONT');
  assert.equal(await answering(path, 5000), true);
});

/** 開關那一層：真的子程序，exit 只記下來。 */
function switching(t: TestContext, change: Partial<Parameters<typeof createSwitch>[0]> = {}, wantFile = join(tempDir(t), 'desired.json')) {
  const exits: number[] = [];
  const power = createSwitch({
    file: process.execPath, args: ['-e', LONG], cwd: tempDir(t), healthy: () => Promise.resolve(true), strays: () => [], log() {},
    stopMs: 3000, strayMs: 20, backoffMs: [20], steadyMs: 60_000, pollMs: 5, watchMs: 60_000, silentMax: 5, wantFile, ready: () => true, exit: (code) => { exits.push(code); }, ...change,
  });
  t.after(async () => { await power.server.stop(); });
  return { power, exits, wantFile, saved: () => (fs.existsSync(wantFile) ? fs.readFileSync(wantFile, 'utf8') : undefined) };
}

test('要開還是關：第一次是開，記得住；容器停掉不算使用者按停止', linux, async (t) => {
  const { power, exits, wantFile, saved } = switching(t);
  assert.equal(power.want, 'on');
  await power.resume();
  assert.ok(await until(() => power.server.state === 'running'));
  await power.end();
  assert.deepEqual([exits, power.server.state, power.want, saved()], [[0], 'off', 'on', undefined]);
  await power.start();
  assert.equal(power.server.state, 'off', '要結束了就不再開');

  const off = switching(t, {}, wantFile);
  await off.power.start();
  const [stop, start] = [off.power.stop(), off.power.start()];
  await stop;
  assert.equal(off.saved(), '{"want":"off"}');
  await start;
  assert.deepEqual([off.saved(), off.power.server.state === 'off'], ['{"want":"on"}', false], '照按的順序一件一件做');
  await off.power.stop();
  assert.deepEqual(off.exits, []);
  const again = switching(t, {}, wantFile);
  assert.equal(again.power.want, 'off');
  await again.power.resume();
  assert.equal(again.power.server.state, 'off');
});

test('還沒裝好時按開始：只記下來，裝好了才開', linux, async (t) => {
  let ready = false;
  const { power, saved } = switching(t, { ready: () => ready });
  await power.start();
  assert.deepEqual([power.server.state, saved()], ['off', '{"want":"on"}']);
  ready = true;
  await power.resume();
  assert.notEqual(power.server.state, 'off');
});

test('有程序清不掉：按停止、容器要停、伺服器自己當掉，都結束自己讓整個容器重開，不說停好了', linux, async (t) => {
  let left = [999_999];
  const stuck = { strays: () => left, kill: () => {} };
  const stopped = switching(t, stuck);
  await stopped.power.start();
  await assert.rejects(stopped.power.stop(), /清不掉/);
  assert.deepEqual([stopped.exits, stopped.saved()], [[1], '{"want":"off"}'], '重開之後維持關著');
  const ended = switching(t, stuck);
  await ended.power.start();
  await ended.power.end();
  assert.deepEqual(ended.exits, [1]);
  const crashed = switching(t, { ...stuck, args: ['-e', 'process.exit(1)'] });
  await crashed.power.start();
  assert.ok(await until(() => crashed.exits.length > 0));
  assert.deepEqual(crashed.exits, [1]);
  left = [];
});

test('時限對得起來：停伺服器加清孤兒在容器的停止時限內；等 builder 比它自己的上限久；當掉不會馬上重開', () => {
  const compose = fs.readFileSync(join(REPO, 'installer/linux/compose.template.yml'), 'utf8');
  const grace = Number(/stop_grace_period: (\d+)s/.exec(compose)![1]) * 1000;
  const { stopMs, strayMs, backoffMs } = TIMES;
  assert.ok(stopMs >= 60_000 && stopMs + 2 * strayMs < grace, `${stopMs} + 2 × ${strayMs} < ${grace}`);
  const builder = /LIMIT_MS = (\d+) \* 60_000/.exec(fs.readFileSync(join(REPO, 'installer/linux/start/builder.mjs'), 'utf8'))!;
  assert.ok(BUILD_LIMIT_MS >= (Number(builder[1]) + 10) * 60_000);
  assert.ok(TIMES.watchMs * TIMES.silentMax >= 2 * 60_000, '盤中忙一陣子不能當成卡住');
  assert.ok(backoffMs[0]! >= 2000 && backoffMs.every((ms, i) => i === 0 || ms > backoffMs[i - 1]!));
});

test('控制通道：只認列出來的動作；資料夾只有自己進得去', linux, async (t) => {
  const path = join(tempDir(t), 'sub', 'control.sock');
  // 上次留下的：資料夾太寬、同名的檔還在。
  write(path, '');
  fs.chmodSync(join(path, '..'), 0o755);
  const server = await listenControl(path, { status: () => ({ a: 1 }), broken: () => { throw new Error('壞了'); }, echo: (word) => word });
  t.after(() => { server.close(); });
  assert.deepEqual([fs.statSync(join(path, '..')).mode & 0o777, fs.statSync(path).mode & 0o777], [0o700, 0o600]);
  assert.deepEqual(await askManager(path, 'status'), { a: 1 });
  await assert.rejects(askManager(path, 'broken'), /壞了/);
  for (const name of ['none', 'toString', '__proto__', '']) await assert.rejects(askManager(path, name), /沒有這個動作/, name);
  assert.equal(await askManager(path, 'echo a1'), 'a1');
  for (const name of ['echo', 'echo a b', 'status x', 'status ']) await assert.rejects(askManager(path, name), /沒有這個動作/, `參數多或少：${name}`);
  const twice = connect(path);
  let answers = '';
  twice.on('data', (d) => { answers += d.toString(); });
  twice.write('status\n');
  twice.write('status\n');
  await new Promise((resolve) => { twice.once('close', resolve); });
  assert.equal(answers, '{"ok":true,"result":{"a":1}}\n', '一條連線只答一次');
  const flood = connect(path);
  const started = performance.now();
  flood.on('error', () => {});
  flood.write('x'.repeat(5000));
  await new Promise((resolve) => { flood.once('close', resolve); });
  assert.ok(performance.now() - started < 5000, '太長的當下就斷，不是等到逾時');
  assert.deepEqual(await askManager(path, 'status'), { a: 1 });
  await assert.rejects(askManager(`${path}.none`, 'status'), /連不上管家/);
});

test('伺服器的參數：來源只收 sim 與 sinopac，走 Linux 部署；模擬行情跟系統時間，真的行情不帶模擬的參數', () => {
  for (const source of [undefined, '', 'finlab', 'SIM', 'sim ', 'sinopac ']) assert.throws(() => serverArgs(LAYOUT, source), /只能是 sim/, String(source));
  const args = serverArgs(LAYOUT, 'sim').map((arg) => arg.replaceAll('\\', '/'));
  const value = (name: string) => args[args.indexOf(name) + 1];
  assert.deepEqual(['--deployment', '--data-dir', '--vault-key-dir', '--socket-dir', '--serve-status-dir', '--source', '--clock'].map(value), ['container', '/data', '/keys', '/run/istock', '/serve-status', 'sim', 'live']);
  assert.ok(args.includes(`/app/versions/${COMMIT}/apps/server/src/main.ts`));
  assert.ok(args.indexOf('--no-memory-pool-share-memory-on-teardown') < args.findIndex((arg) => arg.endsWith('main.ts')) && args.includes('--no-memory-pool-share-memory-on-teardown'), '關掉的執行緒把記憶體還給系統：給 node 的，放在程式前面');
  assert.ok(!args.some((arg) => ['--port', '--vault', '--tailscale'].includes(arg)));
  // 只有來源那幾個不一樣：伺服器接真的行情時看到模擬行情的參數不會啟動。
  assert.deepEqual(serverArgs(LAYOUT, 'sinopac').map((arg) => arg.replaceAll('\\', '/')), [...args.slice(0, args.indexOf('--source')), '--source', 'sinopac', ...args.slice(args.indexOf('--subscription-limit') + 2)]);
});

test('資料夾的參數：少一個、版本不對、多出來的都不收；-- 後面的留給指令', () => {
  const args = layoutArgs(LAYOUT);
  assert.deepEqual(parseLayout([...args, '--', 'admin', '--x']), { layout: LAYOUT, rest: ['admin', '--x'] });
  for (let i = 0; i < args.length; i += 2) assert.throws(() => parseLayout(args.toSpliced(i, 2)), new RegExp(`少了 ${args[i]}`));
  for (const version of ['main', '../x', 'A'.repeat(40)]) assert.throws(() => parseLayout(args.with(-1, version)), /完整代號/);
  assert.throws(() => parseLayout([...args, '--other', 'x']));
});

test('配對要印的網址：從 Tailscale 的狀態讀 443 那一個，讀不準就不猜', () => {
  const host = 'example-host.example.ts.net'; // leak-ok: 自編的測試主機名稱
  const status = (...names: string[]) => JSON.stringify({ Web: Object.fromEntries(names.map((name) => [name, {}])) });
  assert.equal(privateHostFrom(status(`${host}:443`, `${host}:8443`)), host);
  assert.equal(privateHostFrom(status(`${host}:443`, `${host}:8443`), 8443), host);
  assert.equal(privateHostFrom(status(`${host}:443`), 8443), undefined);
  for (const text of [undefined, '{}', '{"Web":1}', status(), status(`${host}:8443`), status(`${host}:443`, `b.${host}:443`), status(`x y.${host}:443`), status('localhost:443')]) assert.equal(privateHostFrom(text), undefined, String(text));
});

test('管家不能單獨跑：不是容器的啟動程式開的就結束，不清別人的程序', linux, () => {
  const main = fileURLToPath(new URL('../src/platform/linux/manager/main.ts', import.meta.url));
  const run = spawnSync(process.execPath, [main, ...layoutArgs(LAYOUT)], { encoding: 'utf8', env: { ...process.env, ISTOCK_SOURCE: 'sim' } });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /只能由容器的啟動程式開起來/);
});
