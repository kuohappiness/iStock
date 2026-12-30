// Linux 主機的容器裡寫死的 shell 程式，要登入 Tailscale 才走得到的那幾支（docs/tasks/linux-host.md 3.1）：用假的 tailscale 指令跑。
// 挑版本與打包的那兩支也在這裡試不順的情形；順的那條路與其他的由 tools/linux-host-check.mjs 在真的 Docker 上走過。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const linux = { skip: process.platform === 'linux' ? false : '只在 Linux 跑' };

/** 跑 start/ 的一支：容器裡的資料夾換成暫存的，tailscale 換成 fake（每次的參數記在 calls）。 */
function run(t, name, fake) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const status = join(dir, 'status');
  mkdirSync(join(dir, 'bin'));
  mkdirSync(status);
  const calls = join(dir, 'calls');
  writeFileSync(join(dir, 'bin/tailscale'), `#!/bin/sh\necho "$*" >> '${calls}'\n${fake}\n`);
  writeFileSync(join(dir, 'bin/sleep'), '#!/bin/sh\nexit 0\n');
  for (const file of ['tailscale', 'sleep']) chmodSync(join(dir, 'bin', file), 0o755);
  const source = readFileSync(new URL(`../installer/linux/start/${name}`, import.meta.url), 'utf8').replaceAll('/serve-status\n', `${status}\n`);
  const start = () => spawnSync('sh', ['-c', source], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` } });
  return { dir, status, start, calls: () => readFileSync(calls, 'utf8').trim().split('\n') };
}

test('狀態檔：查得到就寫新的、清掉上次的錯誤；查不到就寫錯誤，舊的狀態留著變舊', linux, (t) => {
  const { dir, status, start, calls } = run(t, 'tailscale-status.sh', `if [ -e "$(dirname "$0")/../down" ]; then echo 壞了 >&2; exit 1; fi; echo '{"TCP":{}}'`);
  writeFileSync(join(status, 'serve-status.err'), '上次的');
  assert.equal(start().status, 0);
  assert.deepEqual(calls(), ['--socket=/control/tailscaled.sock serve status --json']);
  assert.deepEqual(readdirSync(status), ['serve-status.json']);
  assert.equal(readFileSync(join(status, 'serve-status.json'), 'utf8'), '{"TCP":{}}\n');
  writeFileSync(join(dir, 'down'), '');
  assert.equal(start().status, 1);
  assert.deepEqual(readdirSync(status).sort(), ['serve-status.err', 'serve-status.json']);
  assert.equal(readFileSync(join(status, 'serve-status.err'), 'utf8'), '壞了\n');
});

test('設轉送：等登入好、從空的開始，只設 443 與 8443；有一步失敗就整個重來', linux, (t) => {
  // 登入要問第三次才好；第一次設 8443 失敗。
  const { dir, start, calls } = run(t, 'forward.sh', `here="$(dirname "$0")"
case "$*" in
  *" status") echo x >> "$here/asked"; [ "$(wc -l < "$here/asked")" -ge 3 ];;
  *8443*) [ -e "$here/failed" ] || { touch "$here/failed"; exit 1; };;
esac`);
  const { status, stdout } = start();
  assert.equal(status, 0);
  assert.ok(existsSync(join(dir, 'bin/failed')));
  assert.match(stdout, /還設不了[^]*設好了/);
  const set = ['serve reset', 'serve --bg --https=443 unix:/run/istock/server.sock', 'serve --bg --https=8443 unix:/run/istock/manager.sock'];
  // 之後看的那兩分鐘：問不到名稱就不動。
  const looks = Array(12).fill('status --json --peers=false');
  assert.deepEqual(calls().map((line) => line.replace('--socket=/control/tailscaled.sock ', '')), ['status', 'status', 'status', ...set, ...set, ...looks]);
});

test('設轉送：主機剛改名，網址晚一點才換過來，就用新的網址再設一次', linux, (t) => {
  // 看第三次時名稱才換；設的時候記在當時的名稱底下，和真的一樣。
  const { dir, start, calls } = run(t, 'forward.sh', `here="$(dirname "$0")"
name() { [ "$(grep -c peers "$here/../calls")" -ge 3 ] && echo istock-server || echo istock-trial; }
case "$*" in
  *"serve status"*) printf '{\n  "Web": {\n    "%s.example:443": {}\n  }\n}\n' "$(cat "$here/set")";;
  *peers*) printf '{\n  "Self": {\n    "HostName": "istock-server",\n    "DNSName": "%s.example.",\n  }\n}\n' "$(name)";;
  *--https=443*) name > "$here/set";;
esac`);
  const { status, stdout } = start();
  assert.equal(status, 0);
  assert.equal(readFileSync(join(dir, 'bin/set'), 'utf8').trim(), 'istock-server');
  assert.equal(stdout.split('網址換了').length, 2, stdout);
  assert.equal(calls().filter((line) => line.endsWith('serve reset')).length, 2);
});

/** 開 tailscale.sh：假的 tailscaled 記下參數、一直活著，收到 TERM 才結束。 */
async function tailscale(t, { fake = 'exit 0', ready = '轉送設好了' } = {}) {
  const { dir, status, calls } = run(t, 'tailscale.sh', fake);
  for (const name of ['state', 'control']) mkdirSync(join(dir, name));
  rmSync(join(dir, 'bin/sleep'));
  const log = join(dir, 'daemon');
  writeFileSync(join(dir, 'bin/tailscaled'), `#!/bin/bash\necho "$$ $*" >> '${log}'\ntrap 'echo 停好了 >> "${log}"; exit 0' TERM\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
  const source = readFileSync(new URL('../installer/linux/start/tailscale.sh', import.meta.url), 'utf8')
    .replace('[ -w /state ] && [ -w /control ] && [ -w /serve-status ] && [ -x /run/istock ]', 'true').replaceAll('/serve-status/', `${status}/`);
  writeFileSync(join(status, 'serve-status.json'), 'unix:/run/istock/server.sock');
  const child = spawn('sh', ['-c', source, 'istock-tailscale', 'true'], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ISTOCK_NAME: 'istock-server', PATH: `${join(dir, 'bin')}:${process.env.PATH}` } });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  // 假的 tailscaled 是另一個程序：忙的時候可能比那句話晚開起來。
  while (!out.includes(ready) || !existsSync(log)) { assert.equal(child.exitCode, null, out); await new Promise((done) => setTimeout(done, 20)); }
  const [pid, ...args] = readFileSync(log, 'utf8').trim().split(' ');
  t.after(() => { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* 結束了 */ } });
  return { child, exited, pid: Number(pid), args, calls, log: () => readFileSync(log, 'utf8') };
}

test('開 Tailscale：參數一字不差，沒有多開別的入口、不把 log 傳出去', { ...linux, timeout: 20_000 }, async (t) => {
  const { args, calls } = await tailscale(t);
  assert.deepEqual(args, ['--tun=userspace-networking', '--statedir=/state', '--socket=/control/tailscaled.sock', '--no-logs-no-support']);
  assert.deepEqual(calls(), ['--socket=/control/tailscaled.sock status --json', '--socket=/control/tailscaled.sock up --hostname=istock-server --accept-dns=false --accept-routes=false --timeout=600s']);
});

test('Tailscale 自己結束了：容器馬上跟著結束、代碼不是 0，由 Docker 重開', { ...linux, timeout: 20_000 }, async (t) => {
  const { exited, pid } = await tailscale(t);
  const started = Date.now();
  process.kill(pid, 'SIGKILL');
  assert.deepEqual(await exited, [1, null]);
  assert.ok(Date.now() - started < 3000);
});

test('容器要停：先請 Tailscale 停好再結束', { ...linux, timeout: 20_000 }, async (t) => {
  const { child, exited, log } = await tailscale(t);
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  assert.match(log(), /停好了/);
});

test('還在等登入時容器要停：馬上停，不等登入的時限', { ...linux, timeout: 20_000 }, async (t) => {
  const { child, exited, log } = await tailscale(t, { fake: 'case "$*" in *" up "*) exec sleep 15;; esac', ready: '登入 Tailscale' });
  await new Promise((done) => setTimeout(done, 200));
  const started = Date.now();
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  assert.ok(Date.now() - started < 3000);
  assert.match(log(), /停好了/);
});

test('第一次安裝：版本的代號不對就不下載；上次沒裝成的不留，裝好的不動，下載過的不重抓', { ...linux, timeout: 20_000 }, async (t) => {
  const { dir } = run(t, 'forward.sh', '');
  const app = join(dir, 'app');
  const commit = 'c'.repeat(40);
  const installed = 'd'.repeat(40);
  mkdirSync(join(app, 'versions/old'), { recursive: true });
  mkdirSync(join(app, 'versions', installed));
  writeFileSync(join(app, 'versions', installed, '.istock-ready'), '');
  mkdirSync(join(dir, 'source/repo'), { recursive: true });
  writeFileSync(join(dir, 'source/repo/file'), '內容');
  assert.equal(spawnSync('tar', ['-czf', join(dir, 'source.tgz'), '-C', join(dir, 'source'), 'repo']).status, 0);
  const answers = ['main', `${commit}/../x`, `${commit}\n`];
  const asked = [];
  const server = createServer((request, response) => { asked.push(request.url); response.end(request.url.startsWith('/tar/') ? readFileSync(join(dir, 'source.tgz')) : answers.shift()); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const source = readFileSync(new URL('../installer/linux/start/istock.mjs', import.meta.url), 'utf8')
    .replace("['/app', '/data', '/keys', '/ask', '/run/istock']", '[]').replaceAll("'/app/", `'${app}/`).replace('/tmp/istock-version', join(dir, 'version')).replace('seconds * 1000', 'seconds');
  /** 開一次容器：印出來的字。 */
  const boot = async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ISTOCK_API: base, ISTOCK_TAR: `${base}/tar`, ISTOCK_REF: 'main' } });
    t.after(() => child.kill('SIGKILL'));
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    assert.equal(readFileSync(join(dir, 'version'), 'utf8'), commit);
    return out;
  };
  assert.equal((await boot()).split('查不到最新的版本').length, 3);
  assert.deepEqual(asked.splice(0), ['/commits/main', '/commits/main', '/commits/main', `/tar/${commit}`]);
  assert.deepEqual(readdirSync(join(app, 'versions')), [commit, installed]);
  assert.equal(readFileSync(join(app, 'versions', commit, 'file'), 'utf8'), '內容');
  answers.push(commit);
  await boot();
  assert.deepEqual(asked, ['/commits/main']);
});

test('打包：開始之前先清掉上一次留下的，做完只留結果；留下的東西弄不壞下一次', { ...linux, timeout: 20_000 }, async (t) => {
  const { dir } = run(t, 'forward.sh', '');
  const commit = 'c'.repeat(40);
  const [ask, build] = ['ask', 'build'].map((name) => join(dir, name));
  // 假的那一版：打包程式把開始時看到的東西記下來。
  mkdirSync(join(dir, 'source/repo/installer/linux'), { recursive: true });
  writeFileSync(join(dir, 'source/repo/installer/linux/build.mjs'), `import { readdirSync, writeFileSync } from 'node:fs'; writeFileSync(process.argv[7], readdirSync('${build}').join()); writeFileSync('${build}/left', '');`);
  assert.equal(spawnSync('tar', ['-czf', join(dir, 'source.tgz'), '-C', join(dir, 'source'), 'repo']).status, 0);
  const server = createServer((request, response) => response.end(readFileSync(join(dir, 'source.tgz'))));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => server.close());
  const read = (name) => readFileSync(new URL(`../installer/linux/start/${name}`, import.meta.url), 'utf8').replaceAll('/build/', `${build}/`).replaceAll("'/build'", `'${build}'`).replaceAll('[ -w /build ]', 'true').replaceAll('/ask/', `${ask}/`);
  for (const name of [ask, build]) mkdirSync(name);
  // 上一次的套件留下的：進不去的資料夾、佔住結果檔名的資料夾、會讓人一直等的具名管道。
  mkdirSync(join(build, 'locked/inner'), { recursive: true });
  chmodSync(join(build, 'locked'), 0o000);
  mkdirSync(join(build, 'result.json/x'), { recursive: true });
  assert.equal(spawnSync('mkfifo', [join(build, 'done.json')]).status, 0);
  const request = { id: '0'.repeat(36), commit };
  writeFileSync(join(ask, 'build.json'), JSON.stringify(request));
  const child = spawn('bash', ['-c', read('builder.sh'), 'istock-builder', read('builder.mjs')], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ISTOCK_TAR: `http://127.0.0.1:${server.address().port}` } });
  t.after(() => child.kill('SIGKILL'));
  child.stdout.resume();
  assert.deepEqual(await once(child, 'exit'), [0, null], '做完一次就結束');
  assert.deepEqual(readdirSync(build).sort(), ['done.json', 'result.json', `web-${commit}.json`]);
  assert.equal(readFileSync(join(build, `web-${commit}.json`), 'utf8'), 'work');
  assert.deepEqual(JSON.parse(readFileSync(join(build, 'result.json'), 'utf8')), { ...request, ok: true });
  assert.equal(readFileSync(join(build, 'done.json'), 'utf8'), JSON.stringify(request));
});

test('挑版本：剛換的新版開過兩次還沒說開好就換回上一版；壞掉、不見的也一樣', { ...linux, timeout: 30_000 }, (t) => {
  const { dir } = run(t, 'forward.sh', '');
  const app = join(dir, 'app');
  const [old, next] = ['a'.repeat(40), 'b'.repeat(40)];
  for (const version of [old, next]) mkdirSync(join(app, 'versions', version), { recursive: true });
  const source = readFileSync(new URL('../installer/linux/start/istock.mjs', import.meta.url), 'utf8')
    .replace("['/app', '/data', '/keys', '/ask', '/run/istock']", '[]').replaceAll("'/app/", `'${app}/`).replace('/tmp/istock-version', join(dir, 'version'));
  const file = join(app, 'launch.json');
  const boot = (launch) => {
    if (launch) writeFileSync(file, JSON.stringify(launch));
    const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, ISTOCK_API: 'http://127.0.0.1:9', ISTOCK_TAR: 'http://127.0.0.1:9', ISTOCK_REF: 'main' } });
    assert.equal(status, 0, stderr);
    return [readFileSync(join(dir, 'version'), 'utf8'), JSON.parse(readFileSync(file, 'utf8'))];
  };
  const swapped = { current: next, previous: old, backup: next, boot: 'x', trial: 0, unproven: true };
  assert.deepEqual(boot(swapped), [next, { ...swapped, trial: 1 }]);
  assert.deepEqual(boot(), [next, { ...swapped, trial: 2 }], '再試一次');
  const back = { current: old, boot: 'x', rolledBack: { from: next, backup: next } };
  assert.deepEqual(boot(), [old, back]);
  assert.deepEqual(boot(), [old, back], '還原到一半斷電：記著的還在，上一版的管家再做一次');
  assert.deepEqual(readdirSync(app).sort(), ['launch.json', 'versions'], '沒有留下暫存檔');
  // 說開好了（沒有 trial）就不再算。
  const settled = { current: next, previous: old };
  assert.deepEqual([boot(settled), boot()], [[next, settled], [next, settled]]);
  // 新版的資料夾不見：不等第二次。上一版不在：只能繼續試新的。
  assert.equal(boot({ ...swapped, current: 'c'.repeat(40) })[0], old);
  assert.equal(boot({ ...swapped, previous: 'c'.repeat(40), trial: 5 })[0], next);
  // 伺服器關著、沒有在試，管家自己壞掉：同一版三次才換；壞的是別版、早就開好的不算。
  const idle = { current: next, previous: old, backup: next, unproven: true };
  const crashes = join(app, 'crashes');
  writeFileSync(crashes, `${old}\n${next}\n${next}\n`);
  assert.deepEqual(boot(idle), [next, idle]);
  writeFileSync(crashes, `${next}\n`, { flag: 'a' });
  assert.deepEqual(boot(), [old, { current: old, rolledBack: { from: next, backup: next } }]);
  assert.ok(!existsSync(crashes), '之後再換成同一版要重新算');
  writeFileSync(crashes, `${next}\n`.repeat(3));
  assert.deepEqual(boot(settled), [next, settled]);
  assert.ok(!existsSync(crashes));
  // 記不進去（空間滿了）：先刪可以重做的再記。這裡讓暫存檔連到那個資料夾：不刪就寫不進去。
  mkdirSync(join(app, 'cache/manager'), { recursive: true });
  symlinkSync(join(app, 'cache'), join(app, 'launch.new'));
  assert.deepEqual(boot(swapped), [next, { ...swapped, trial: 1 }]);
  for (const name of ['launch.json', 'cache']) rmSync(join(app, name));
  // 看不懂的 trial 當成沒有在試。
  assert.deepEqual(boot({ ...settled, trial: '9' }), [next, { ...settled, trial: '9' }]);
});

/** 跑 pid1.sh：挑版本換成 pick，管家換成 manager（Node 程式），等新版的時間換短。 */
function first(t, { launch, manager, seconds = 2, patience = 2 }) {
  const { dir } = run(t, 'forward.sh', '');
  const app = join(dir, 'app');
  const file = join(app, 'versions/v/apps/server/src/platform/linux/manager/main.ts');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, manager);
  if (launch) writeFileSync(join(app, 'launch.json'), launch);
  const source = readFileSync(new URL('../installer/linux/start/pid1.sh', import.meta.url), 'utf8')
    .replaceAll('/tmp/istock-', `${dir}/istock-`).replaceAll('/app/', `${app}/`).replaceAll('left=300', `left=${seconds * 5}`).replace('left=50', `left=${patience * 5}`).replaceAll('-t 2 ', '-t 0.2 ');
  const pick = `import { writeFileSync } from 'node:fs'; writeFileSync('${dir}/istock-version', 'v')`;
  const child = spawn('bash', ['-c', source, 'istock', pick], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  // 連它開的管家一起：沒收到訊號的管家會留著，測試就結束不了。
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 都結束了 */ } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  return { child, app, exited: once(child, 'exit'), out: () => out, says: async (text) => { while (!out.includes(text)) { assert.equal(child.exitCode, null, out); await new Promise((done) => setTimeout(done, 20)); } } };
}
const RUNNING = "console.log('開始'); setInterval(() => {}, 1000);";

test('新版太久沒說開好：先請它結束（不是當成使用者要停），還是不走就強制結束', { ...linux, timeout: 30_000 }, async (t) => {
  const trial = '{"current":"v","trial":1,"unproven":true}';
  const asked = first(t, { launch: trial, manager: `process.on('SIGTERM', () => process.exit(9)); process.on('SIGUSR2', () => { console.log('收到'); process.exit(1); }); ${RUNNING}` });
  const stuck = first(t, { launch: trial, manager: "console.log('開始'); process.on('SIGUSR2', () => {}); for (;;);" });
  assert.deepEqual(await asked.exited, [1, null]);
  assert.match(asked.out(), /沒有開好[^]*收到/);
  assert.deepEqual(await stuck.exited, [137, null]);
  for (const one of [asked, stuck]) assert.equal(readFileSync(join(one.app, 'crashes'), 'utf8'), 'v\n');
});

test('換版時伺服器關著：不算時間；後來開始試了才從頭算', { ...linux, timeout: 30_000 }, async (t) => {
  const waiting = first(t, { launch: '{"current":"v","unproven":true}', manager: RUNNING });
  await waiting.says('開始');
  await new Promise((done) => setTimeout(done, 4000));
  assert.equal(waiting.child.exitCode, null, waiting.out());
  const started = Date.now();
  writeFileSync(join(waiting.app, 'launch.json'), '{"current":"v","trial":1,"unproven":true}');
  await waiting.exited;
  assert.match(waiting.out(), /沒有開好/);
  assert.ok(Date.now() - started > 1000, '從開始試才算');
});

test('說開好了、本來就不是剛換的：不管跑多久都不結束它；停止的訊號照樣轉給管家', { ...linux, timeout: 30_000 }, async (t) => {
  const stopping = `process.on('SIGTERM', () => { console.log('停好了'); process.exit(0); }); ${RUNNING}`;
  const plain = first(t, { launch: '{"current":"v"}', manager: stopping, seconds: 1 });
  const none = first(t, { manager: stopping, seconds: 1 });
  const proven = first(t, { launch: '{"current":"v","trial":1,"unproven":true}', manager: stopping, seconds: 2 });
  const trying = first(t, { launch: '{"current":"v","trial":1,"unproven":true}', manager: stopping, seconds: 60 });
  const all = [plain, none, proven, trying];
  await Promise.all(all.map(({ says }) => says('開始')));
  writeFileSync(join(proven.app, 'launch.json'), '{"current":"v"}');
  await new Promise((done) => setTimeout(done, 3500));
  // 等的時候不多開程序：會被管家當成伺服器留下的清掉。
  assert.equal(readFileSync(`/proc/${trying.child.pid}/task/${trying.child.pid}/children`, 'utf8').trim().split(' ').length, 1);
  for (const one of all) {
    assert.equal(one.child.exitCode, null, one.out());
    one.child.kill('SIGTERM');
    assert.deepEqual(await one.exited, [0, null]);
    assert.match(one.out(), /停好了/);
    assert.ok(!existsSync(join(one.app, 'crashes')));
  }
});

test('被叫停時就算結束得不乾淨，也不算管家壞掉', { ...linux, timeout: 30_000 }, async (t) => {
  const one = first(t, { manager: `process.on('SIGTERM', () => process.exit(1)); ${RUNNING}` });
  await one.says('開始');
  one.child.kill('SIGTERM');
  assert.deepEqual(await one.exited, [1, null]);
  assert.ok(!existsSync(join(one.app, 'crashes')));
  // 自己結束、代碼是 0：換版的重開。
  const swapping = first(t, { manager: 'process.exit(0);' });
  assert.deepEqual(await swapping.exited, [0, null]);
  assert.ok(!existsSync(join(swapping.app, 'crashes')));
});
