// Linux 主機的容器裡寫死的 shell 程式，要登入 Tailscale 才走得到的那幾支（docs/tasks/linux-host.md 3.1）：用假的 tailscale 指令跑。
// 其他的（準備儲存區、第一個程序、打包）由 tools/linux-host-check.mjs 在真的 Docker 上走過。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.deepEqual(calls().map((line) => line.replace('--socket=/control/tailscaled.sock ', '')), ['status', 'status', 'status', ...set, ...set]);
});

/** 開 tailscale.sh：假的 tailscaled 記下參數、一直活著，收到 TERM 才結束。 */
async function tailscale(t) {
  const { dir, status, calls } = run(t, 'tailscale.sh', 'exit 0');
  for (const name of ['state', 'control']) mkdirSync(join(dir, name));
  rmSync(join(dir, 'bin/sleep'));
  const log = join(dir, 'daemon');
  writeFileSync(join(dir, 'bin/tailscaled'), `#!/bin/bash\necho "$$ $*" >> '${log}'\ntrap 'echo 停好了 >> "${log}"; exit 0' TERM\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
  const source = readFileSync(new URL('../installer/linux/start/tailscale.sh', import.meta.url), 'utf8')
    .replace('[ -w /state ] && [ -w /control ] && [ -w /serve-status ] && [ -x /run/istock ]', 'true').replaceAll('/serve-status/', `${status}/`);
  writeFileSync(join(status, 'serve-status.json'), 'unix:/run/istock/server.sock');
  const child = spawn('sh', ['-c', source, 'istock-tailscale', 'true'], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ISTOCK_NAME: 'istock-trial', PATH: `${join(dir, 'bin')}:${process.env.PATH}` } });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  while (!out.includes('轉送設好了')) { assert.equal(child.exitCode, null, out); await new Promise((done) => setTimeout(done, 20)); }
  const [pid, ...args] = readFileSync(log, 'utf8').trim().split(' ');
  t.after(() => { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* 結束了 */ } });
  return { child, exited, pid: Number(pid), args, calls, log: () => readFileSync(log, 'utf8') };
}

test('開 Tailscale：參數一字不差，沒有多開別的入口、不把 log 傳出去', { ...linux, timeout: 20_000 }, async (t) => {
  const { args, calls } = await tailscale(t);
  assert.deepEqual(args, ['--tun=userspace-networking', '--statedir=/state', '--socket=/control/tailscaled.sock', '--no-logs-no-support']);
  assert.deepEqual(calls(), ['--socket=/control/tailscaled.sock status --json', '--socket=/control/tailscaled.sock up --hostname=istock-trial --accept-dns=false --accept-routes=false --timeout=600s']);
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

test('第一次安裝：版本的代號不對就不下載；上次沒裝成的那一版不留', { ...linux, timeout: 20_000 }, async (t) => {
  const { dir } = run(t, 'forward.sh', '');
  const app = join(dir, 'app');
  mkdirSync(join(app, 'versions/old'), { recursive: true });
  const commit = 'c'.repeat(40);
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
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ISTOCK_API: base, ISTOCK_TAR: `${base}/tar`, ISTOCK_REF: 'main' } });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  assert.deepEqual(await once(child, 'exit'), [0, null]);
  assert.deepEqual(asked, ['/commits/main', '/commits/main', '/commits/main', `/tar/${commit}`]);
  assert.equal(out.split('查不到最新的版本').length, 3);
  assert.equal(readFileSync(join(dir, 'version'), 'utf8'), commit);
  assert.deepEqual(readdirSync(join(app, 'versions')), [commit]);
  assert.equal(readFileSync(join(app, 'versions', commit, 'file'), 'utf8'), '內容');
});
