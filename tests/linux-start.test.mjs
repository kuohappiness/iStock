// Linux 主機的容器裡寫死的 shell 程式，要登入 Tailscale 才走得到的那幾支（docs/tasks/linux-host.md 3.1）：用假的 tailscale 指令跑。
// 其他的（準備儲存區、第一個程序、挑版本、打包）由 tools/linux-host-check.mjs 在真的 Docker 上走過。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
