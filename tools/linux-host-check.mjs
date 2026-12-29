// 在真的 Docker 上把 installer/linux/compose.yml 整套跑一次，逐項查（docs/tasks/linux-host.md 第 2 段的驗收；CI 的 linux-host 也跑這一支）：
// 裝得起來、權限真的有效（不只是寫在檔裡）、互相看不到不該看的、停得乾淨、當掉會自己回來。
// 用的就是使用者會上傳的那一個檔，只另外蓋掉「從哪裡下載」：改成這支程式開的小伺服器，給的是現在這個工作樹，沒合併的也測得到。
// 登入 Tailscale 不在這裡測（要帳號）：連不到真的登入伺服器，容器會停在等登入。
// 用法：node tools/linux-host-check.mjs [--keep]
//   --keep 做完不刪容器與儲存區（除錯用）。只在沒有裝 iStock 的機器上跑：已經有同名的容器或儲存區就不跑。
// 要經過代理才連得到網路的環境：照 HTTPS_PROXY（只收 http://主機:埠）與 NODE_EXTRA_CA_CERTS 轉進容器裡。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createRelay } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGES, OUTPUT } from './linux-compose.mjs';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const keep = process.argv.includes('--keep');
const CONTAINERS = ['istock-prepare', 'istock-forward', 'istock-tailscale', 'istock', 'istock-builder'];
const VOLUMES = ['istock-app', 'istock-data', 'istock-keys', 'istock-ask', 'istock-sockets', 'istock-tailscale', 'istock-control', 'istock-serve-status', 'istock-build'];
const HOST = 'istock-check-host';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }).trim();
/** 跑一次、不管成不成功：回結束代碼與輸出。 */
const attempt = (...args) => { const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 << 20 }); return { code: r.status, text: `${r.stdout}${r.stderr}`.trim() }; };
const sh = (name, command) => attempt('exec', name, 'sh', '-c', command);
const nap = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(what, limitMs, test) {
  const end = Date.now() + limitMs;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`等不到：${what}`);
    await nap(1000);
  }
}

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? '通過' : '沒通過'}｜${name}${ok || !detail ? '' : `｜${String(detail).slice(0, 400)}`}`);
}

/** 現在這個工作樹（進 git 的，加上還沒加但沒被忽略的）包成 GitHub 那種壓縮檔；代號照內容算。 */
function snapshot(folder) {
  const list = join(folder, 'files');
  writeFileSync(list, execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: REPO, maxBuffer: 64 << 20 }));
  const file = join(folder, 'source.tgz');
  execFileSync('tar', ['-czf', file, '--null', '--ignore-failed-read', '-T', list, '--transform', 's,^,istock/,'], { cwd: REPO, stdio: ['ignore', 'ignore', 'ignore'] });
  const bytes = readFileSync(file);
  return { bytes, commit: createHash('sha1').update(bytes).digest('hex') };
}

const listen = (server) => new Promise((resolve) => server.listen(0, '0.0.0.0', () => resolve(server.address().port)));

const taken = [
  ...docker('ps', '-a', '--format', '{{.Names}}').split('\n').filter((n) => CONTAINERS.includes(n)),
  ...docker('volume', 'ls', '--format', '{{.Name}}').split('\n').filter((n) => VOLUMES.includes(n)),
];
if (taken.length) {
  console.error(`這台已經有 ${taken.join('、')}：不跑，免得動到正在用的`);
  process.exit(2);
}

const folder = mkdtempSync(join(tmpdir(), 'istock-host-check-'));
const { bytes, commit } = snapshot(folder);
/** main 現在的最新提交。 */
let latest = commit;
const web = createServer((request, response) => {
  if (request.url === '/api/commits/main') response.end(latest);
  else if (request.url === `/tar/${commit}`) response.end(bytes);
  else { response.statusCode = 404; response.end(); }
});
const port = await listen(web);
const environment = { ISTOCK_API: `http://${HOST}:${port}/api`, ISTOCK_TAR: `http://${HOST}:${port}/tar` };
const volumes = [];
let relay;
if (process.env.HTTPS_PROXY) {
  // 代理多半只聽這台的 127.0.0.1，容器連不到：轉一手。
  const proxy = new URL(process.env.HTTPS_PROXY);
  relay = createRelay((socket) => {
    const out = connect(Number(proxy.port), proxy.hostname);
    socket.pipe(out).pipe(socket);
    for (const s of [socket, out]) s.on('error', () => { socket.destroy(); out.destroy(); });
  });
  Object.assign(environment, { HTTPS_PROXY: `http://${HOST}:${await listen(relay)}`, NO_PROXY: HOST, NODE_USE_ENV_PROXY: '1' });
  if (process.env.NODE_EXTRA_CA_CERTS) {
    writeFileSync(join(folder, 'ca.crt'), readFileSync(process.env.NODE_EXTRA_CA_CERTS), { mode: 0o644 });
    volumes.push(`${join(folder, 'ca.crt')}:/ca.crt:ro`);
    Object.assign(environment, { NODE_EXTRA_CA_CERTS: '/ca.crt', npm_config_cafile: '/ca.crt' });
  }
}
const extra = [`${HOST}:host-gateway`];
const override = join(folder, 'override.json');
writeFileSync(override, JSON.stringify({ services: {
  istock: { environment, volumes, extra_hosts: extra },
  builder: { environment, volumes, extra_hosts: extra },
}, networks: { tailscale: { internal: true } } }));
const compose = (...args) => execFileSync('docker', ['compose', '-p', 'istock', '-f', OUTPUT, '-f', override, ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
const command = (...args) => attempt('exec', 'istock', '/app/istock', ...args);
const serverIs = (text) => () => command('status').text.includes(`伺服器：${text}`);
const serverPid = () => sh('istock', `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q '^[^ ]*node .*src/main.ts --deployment' && basename $p; done`).text;
/** 用某個帳號連一次伺服器的 socket，回 HTTP 的狀態或錯誤代碼。 */
const knock = (user) => attempt('run', '--rm', '--network', 'none', '--user', user, '-v', 'istock-sockets:/run/istock:ro', IMAGES.NODE_IMAGE, 'node', '-e',
  "require('http').get({ socketPath: '/run/istock/server.sock', path: '/' }, (r) => { console.log(r.statusCode); process.exit(); }).on('error', (e) => console.log(e.code))").text;
const inspect = (name) => JSON.parse(docker('inspect', name))[0];

try {
  const started = Date.now();
  compose('up', '-d');
  await until('伺服器開起來', 20 * 60_000, () => {
    if (attempt('logs', 'istock').text.includes('還沒裝好')) throw new Error('沒有裝好');
    return serverIs('開著')();
  });
  console.log(`第一次安裝到伺服器開好：${Math.round((Date.now() - started) / 1000)} 秒`);
  // 之後 main 又有新的（這裡下載不到）：重開照舊用裝好的那一版，不會自己換。
  latest = 'f'.repeat(40);

  // 權限：看容器裡真的有沒有，不只看檔裡寫了什麼。
  const users = { istock: '10001', 'istock-builder': '10003', 'istock-tailscale': '10002' };
  for (const [name, uid] of Object.entries(users)) {
    const status = sh(name, 'cat /proc/1/status').text;
    check(`${name}：不是系統管理員`, new RegExp(`^Uid:\\s+${uid}\\s+${uid}`, 'm').test(status), status);
    check(`${name}：一個特權都沒有，也拿不回來`, /^CapEff:\s+0+$/m.test(status) && /^CapBnd:\s+0+$/m.test(status) && /^NoNewPrivs:\s+1$/m.test(status), status);
    check(`${name}：根檔案系統寫不進去`, inspect(name).HostConfig.ReadonlyRootfs === true && attempt('exec', '--user', '0:0', name, 'touch', '/probe').text.includes('Read-only file system'));
    const info = inspect(name);
    check(`${name}：不開主機的埠、不掛主機的資料夾`, Object.keys(info.HostConfig.PortBindings ?? {}).length === 0 && info.Mounts.every((m) => m.Type === 'volume' || m.Destination === '/ca.crt'), JSON.stringify(info.Mounts));
  }
  const forward = inspect('istock-forward');
  check('設轉送的容器沒有特權、沒有網路，只看得到 Tailscale 的控制通道', forward.HostConfig.NetworkMode === 'none' && forward.HostConfig.ReadonlyRootfs && /^CapBnd:\s+0+$/m.test(sh('istock-forward', 'cat /proc/1/status').text)
    && forward.Mounts.map((m) => m.Destination).join() === '/control', JSON.stringify(forward.Mounts));
  const { State: prepared } = inspect('istock-prepare');
  check('準備容器做完就結束', prepared.Status === 'exited' && prepared.ExitCode === 0, JSON.stringify(prepared));

  const sees = (name) => sh(name, 'for d in /app /data /keys /ask /state /control /serve-status /build /run/istock; do if [ -e $d ]; then printf "%s" "$d"; [ -w $d ] && printf ":rw"; printf " "; fi; done').text;
  check('istock 看得到的地方', sees('istock') === '/app:rw /data:rw /keys:rw /ask:rw /serve-status /build /run/istock:rw', sees('istock'));
  check('builder 只看得到要求與自己的地方', sees('istock-builder') === '/ask /build:rw', sees('istock-builder'));
  check('tailscale 只看得到自己的狀態與 socket', sees('istock-tailscale') === '/state:rw /control:rw /serve-status:rw /run/istock', sees('istock-tailscale'));
  check('資料與鑰匙的資料夾只有伺服器的帳號進得去', sh('istock', 'stat -c "%u %a" /data /keys /app').text === '10001 700\n10001 700\n10001 700');
  check('保管處的檔與鑰匙檔分開放、只有自己讀得到', sh('istock', 'stat -c "%a" /data/vault/vault.json /keys/vault.key').text === '600\n600');

  // 網路：各用各的，互相連不到；伺服器沒有開任何 TCP 埠。
  const networks = Object.keys(users).map((name) => Object.entries(inspect(name).NetworkSettings.Networks));
  check('三個容器各用各的網路', networks.every((n) => n.length === 1) && new Set(networks.map((n) => n[0][0])).size === 3, JSON.stringify(networks.map((n) => n.map(([name]) => name))));
  // Docker 自己的 DNS 在 127.0.0.11。
  const tcp = sh('istock', 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null').text;
  check('istock 沒有在聽任何 TCP 埠', !tcp.split('\n').some((line) => / 0A /.test(line) && !line.includes(' 0B00007F:')), tcp);
  // 在 istock 裡暫時開一個埠，確定從 builder 真的連不到（不是因為沒有東西在聽）。
  docker('exec', '-d', 'istock', 'node', '-e', "require('net').createServer((s) => s.end('hi')).listen(9999); setTimeout(() => process.exit(), 60000)");
  const dial = (from, host) => attempt('exec', from, 'node', '-e', `const s = require('net').connect(9999, '${host}'); s.setTimeout(4000, () => { console.log('timeout'); process.exit(); }); s.on('error', (e) => { console.log(e.code); process.exit(); }); s.on('data', (d) => { console.log(String(d)); process.exit(); });`).text;
  await until('測試用的埠開好', 10_000, () => dial('istock', '127.0.0.1') === 'hi');
  const reached = dial('istock-builder', networks[0][0][1].IPAddress);
  check('從 builder 連不到 istock', reached === 'timeout' || /^E[A-Z]+$/.test(reached), reached);

  // socket：轉接的那個帳號連得到，別的帳號連不到。
  check('tailscale 的帳號經 socket 連得到伺服器', /^\d{3}$/.test(knock('10002:10010')), knock('10002:10010'));
  check('別的帳號連不到', knock('10003:10003') === 'EACCES', knock('10003:10003'));
  check('tailscale 的帳號放不了自己的 socket', attempt('run', '--rm', '--network', 'none', '--user', '10002:10010', '-v', 'istock-sockets:/run/istock', IMAGES.NODE_IMAGE, 'touch', '/run/istock/probe').text.includes('Permission denied'));

  const dist = `/app/versions/${commit}/apps/web/dist`;
  check('網頁 App 在，寫著這一版的代號', sh('istock', `test -f ${dist}/index.html && grep -rl ${commit.slice(0, 7)} ${dist}`).text.includes('assets/'));

  const admin = command('admin', 'status');
  check('伺服器的管理指令在容器裡能用', admin.code === 0 && admin.text.includes('只開模擬行情'), admin.text);
  const pair = command('pair');
  check('還沒登入 Tailscale 時配對說得出原因', pair.code === 1 && pair.text.includes('Tailscale 還沒登入'), pair.text);

  // 伺服器當掉：自己回來。
  const first = serverPid();
  sh('istock', `kill -9 ${first}`);
  await until('當掉之後自己回來', 120_000, () => serverIs('開著')() && serverPid() !== first);
  check('伺服器被強制結束後自己回來', command('status').text.includes('自己結束過 1 次'));
  // 孤兒程序：第一個程序收得掉（不留殭屍）。
  sh('istock', '(sh -c "sleep 2" &)');
  await nap(4000);
  check('孤兒程序有人收', !/^State:\s+Z/m.test(sh('istock', 'cat /proc/[0-9]*/status').text));

  // 停與開：停乾淨、記得住。伺服器留下的孤兒（像還登入著的 shioaji）也要清掉。
  sh('istock', '(sleep 4321 &)');
  check('停得下來', command('stop').text.includes('停好了'));
  check('停了之後沒有留下伺服器與它的孤兒', serverPid() === '' && serverIs('關著')() && !sh('istock', "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done").text.split('\n').some((l) => l.startsWith('sleep 4321')));
  docker('restart', '-t', '90', 'istock');
  await until('管家回來', 60_000, () => command('status').code === 0);
  await nap(5000);
  check('容器重開後維持關著', serverIs('關著')(), command('status').text);
  command('start');
  await until('再開起來', 120_000, serverIs('開著'));
  // 停容器：來得及寫完，不是時間到被強制結束。
  const stopAt = Date.now();
  docker('stop', '-t', '90', 'istock');
  const { State: ended } = inspect('istock');
  check('停容器時伺服器正常關機', ended.ExitCode === 0 && attempt('logs', '--tail', '40', 'istock').text.includes('server.stopped'), `${ended.ExitCode}，${Date.now() - stopAt} 毫秒`);
  docker('start', 'istock');
  await until('容器開回來，伺服器自己開', 120_000, serverIs('開著'));
  // 強制結束整個容器（等於斷電）。
  docker('kill', 'istock');
  docker('start', 'istock');
  await until('斷電之後自己回來', 120_000, serverIs('開著'));
  check('強制結束容器之後自己回來', true);
  check('重開照舊用裝好的那一版', command('status').text.includes(`版本：${commit.slice(0, 7)}`), command('status').text);
  check('builder 只打包過一次', attempt('logs', 'istock-builder').text.split('開始打包').length === 2);
  check('builder 做完只留結果，重開過（沒有程序留下來）', sh('istock-builder', 'ls -A /build').text === `done.json\nresult.json\nweb-${commit}.json` && inspect('istock-builder').RestartCount === 1, sh('istock-builder', 'ls -A /build').text);
  const builderAt = Date.now();
  docker('stop', '-t', '10', 'istock-builder');
  check('builder 停得下來', inspect('istock-builder').State.ExitCode === 0 && Date.now() - builderAt < 8000, `${inspect('istock-builder').State.ExitCode}`);
  const lines = (text) => text.split('\n').filter((l) => l.startsWith('istock')).join('、');
  console.log(`儲存區：${lines(docker('system', 'df', '-v', '--format', '{{range .Volumes}}{{.Name}} {{.Size}}\n{{end}}'))}`);
  console.log(`記憶體：${lines(docker('stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}}'))}`);
} catch (error) {
  check('整套跑完', false, error.stack ?? error);
} finally {
  if (failed) for (const name of ['istock', 'istock-builder', 'istock-tailscale']) console.log(`---- ${name} 的記錄\n${attempt('logs', '--tail', '60', name).text}`);
  if (!keep) compose('down', '-v', '--timeout', '30');
  rmSync(folder, { recursive: true, force: true });
}
console.log(failed ? `沒通過：${failed} 項` : '全部通過');
process.exit(failed ? 1 : 0);
