// 在真的 Docker 上把 installer/linux/compose.yml 整套跑一次，逐項查（docs/tasks/linux-host.md 第 2 段的驗收；CI 的 linux-host 也跑這一支）：
// 裝得起來、權限真的有效（不只是寫在檔裡）、互相看不到不該看的、停得乾淨、當掉會自己回來。
// 用的就是使用者會上傳的那一個檔，只另外蓋掉「從哪裡下載」：改成這支程式開的小伺服器，給的是現在這個工作樹，沒合併的也測得到。
// 登入 Tailscale 不在這裡測（要帳號）：連不到真的登入伺服器，容器會停在等登入。
// 用法：node tools/linux-host-check.mjs [install|update] [--keep]
//   install（不寫時是它）查第一次安裝、權限、開關與當掉；update 查更新、裝不起來的新版、換過去之後開不起來要換回來。
//   --keep 做完不刪容器與儲存區（除錯用）。只在沒有裝 iStock 的機器上跑：已經有同名的容器或儲存區就不跑。
// 要經過代理才連得到網路的環境：照 HTTPS_PROXY（只收 http://主機:埠）與 NODE_EXTRA_CA_CERTS 轉進容器裡。
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createRelay } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGES, OUTPUT } from './linux-compose.mjs';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const keep = process.argv.includes('--keep');
const part = process.argv.slice(2).find((arg) => arg !== '--keep') ?? 'install';
if (!['install', 'update'].includes(part)) { console.error('用法：node tools/linux-host-check.mjs [install|update] [--keep]'); process.exit(2); }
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
  return pack(file);
}
const pack = (file) => { const bytes = readFileSync(file); return { bytes, commit: createHash('sha1').update(bytes).digest('hex') }; };

/** 把那一包改幾個檔（檔名 → 怎麼改），當成新的一版。 */
function changed(changes) {
  const dir = mkdtempSync(join(folder, 'version-'));
  mkdirSync(join(dir, 'istock'));
  execFileSync('tar', ['-xzf', join(folder, 'source.tgz'), '-C', dir]);
  for (const [name, change] of Object.entries(changes)) {
    const path = join(dir, 'istock', name);
    const before = readFileSync(path, 'utf8');
    const after = change(before);
    if (after === before) throw new Error(`沒有改到 ${name}`);
    writeFileSync(path, after);
  }
  execFileSync('tar', ['-czf', join(dir, 'source.tgz'), '-C', dir, 'istock']);
  const version = pack(join(dir, 'source.tgz'));
  sources.set(version.commit, version.bytes);
  return version.commit;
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
/** main 現在的最新提交；下載得到的各版。 */
let latest = commit;
const sources = new Map([[commit, bytes]]);
/** 下載到一半斷線的那一版。 */
let cut;
const web = createServer((request, response) => {
  if (request.url === '/api/commits/main') response.end(latest);
  else if (request.url === `/tar/${cut}`) {
    response.setHeader('Content-Length', bytes.length);
    response.write(bytes.subarray(0, bytes.length / 2), () => response.destroy());
  } else if (sources.has(request.url.slice('/tar/'.length))) response.end(sources.get(request.url.slice('/tar/'.length)));
  else { response.statusCode = 404; response.end(); }
});
const port = await listen(web);
const BOOT_WAIT = 4;
// 先用模擬行情檢查；最後才換成檔裡寫的那一種（checkSwitch）。
const environment = { ISTOCK_SOURCE: 'sim', ISTOCK_BOOT_WAIT: String(BOOT_WAIT), ISTOCK_API: `http://${HOST}:${port}/api`, ISTOCK_TAR: `http://${HOST}:${port}/tar` };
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
const deploy = () => {
  writeFileSync(override, JSON.stringify({ services: {
    istock: { environment, volumes, extra_hosts: extra },
    builder: { environment, volumes, extra_hosts: extra },
  }, networks: { tailscale: { internal: true } } }));
  compose('up', '-d');
};
const compose = (...args) => execFileSync('docker', ['compose', '-p', 'istock', '-f', OUTPUT, '-f', override, ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
const command = (...args) => attempt('exec', 'istock', '/app/istock', ...args);
/** 更新時管家要從這支程式的小伺服器下載：不能用會卡住這裡的 spawnSync。 */
const update = () => new Promise((resolve) => { execFile('docker', ['exec', 'istock', '/app/istock', 'update', '--yes'], { encoding: 'utf8', timeout: 300_000 }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, text: `${stdout}${stderr}`.trim() })); });
const serverIs = (text) => () => command('status').text.includes(`伺服器：${text}`);
const serverPid = () => sh('istock', `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q '^[^ ]*node .*src/main.ts --deployment' && basename $p; done`).text;
/** 用某個帳號連一次伺服器（或管家）的 socket，回 HTTP 的狀態或錯誤代碼。 */
const knock = (user, socket = 'server.sock') => attempt('run', '--rm', '--network', 'none', '--user', user, '-v', 'istock-sockets:/run/istock:ro', IMAGES.NODE_IMAGE, 'node', '-e',
  `require('http').get({ socketPath: '/run/istock/${socket}', path: '/' }, (r) => { console.log(r.statusCode); process.exit(); }).on('error', (e) => console.log(e.code))`).text;
const inspect = (name) => JSON.parse(docker('inspect', name))[0];

/** 第一次安裝之後：權限、互相看不看得到、開關、當掉。 */
async function checkInstall() {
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
  // 還沒登入 Tailscale：管理介面開著，但轉送的狀態不對，一律不給用。
  const manager = 'manager.sock';
  // Tailscale 那邊的狀態檔還沒寫、寫了但沒有轉送：看時機，兩種都是不給用。
  const shut = (code) => code === '503' || code === '421';
  check('給控制面板的 socket：tailscale 的帳號連得到、還沒登入時不給用，別的帳號連不到', shut(knock('10002:10010', manager)) && knock('10003:10003', manager) === 'EACCES', knock('10002:10010', manager));
  check('tailscale 的帳號放不了自己的 socket', attempt('run', '--rm', '--network', 'none', '--user', '10002:10010', '-v', 'istock-sockets:/run/istock', IMAGES.NODE_IMAGE, 'touch', '/run/istock/probe').text.includes('Permission denied'));

  const dist = `/app/versions/${commit}/apps/web/dist`;
  check('網頁 App 在，寫著這一版的代號', sh('istock', `test -f ${dist}/index.html && grep -rl ${commit.slice(0, 7)} ${dist}`).text.includes('assets/'));

  const admin = command('admin', 'status');
  check('伺服器的管理指令在容器裡能用', admin.code === 0 && admin.text.includes('只開模擬行情'), admin.text);
  const fifo = `import('/app/versions/${commit}/adapters/sinopac/src/platform/linux/index.ts').then(({ linux }) => { const s = linux.oneShotStdin('probe', '/data'); const r = require('node:child_process').spawnSync(process.execPath, ['-e', 'const f = require("node:fs"); console.log(f.fstatSync(0).isFIFO(), f.readFileSync(0, "utf8"))'], { stdio: [s.fd, 'pipe', 'pipe'], encoding: 'utf8' }); s.close(); console.log(r.stdout.trim(), require('node:fs').existsSync('/data/stdin.fifo')); })`;
  const handed = attempt('exec', 'istock', 'node', '-e', fifo);
  check('下單鎖的密鑰走得了 FIFO，檔名不留下', handed.code === 0 && handed.text === 'true probe false', handed.text);
  const keys = [command('keys'), command('keys', 'allow')];
  check('真的券商金鑰平常不准用；不在終端機裡打不開', keys[0].code === 0 && keys[0].text.includes('不准用') && keys[1].code === 1 && command('keys').text.includes('不准用'), keys.map((k) => k.text).join('｜'));
  const pair = command('pair');
  check('還沒登入 Tailscale 時配對說得出原因', pair.code === 1 && pair.text.includes('Tailscale 還沒登入'), pair.text);

  const panel = command('panel');
  check('還沒登入 Tailscale 時面板的配對碼說得出原因', panel.code === 1 && panel.text.includes('Tailscale 還沒登入'), panel.text);
  check('面板的指令：一個都沒有配對、撤銷不到、寫錯的不收', command('panels').text.includes('還沒有配對過') && command('revoke-panel', 'all').code === 1 && command('revoke-panel', '../x').code === 2, command('panels').text);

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
  check('伺服器停著，給控制面板的 socket 照樣回答', knock('10002:10010') === 'ENOENT' && shut(knock('10002:10010', manager)), `${knock('10002:10010')}｜${knock('10002:10010', manager)}`);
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
  // 前面強制結束過伺服器一次、又重開過容器：次數不能跟著不見。跑到換日的話是兩行。
  await until('看過一次用量', 120_000, () => /記憶體平均 [1-9]/.test(command('summary').text));
  const summary = command('summary');
  check('每天的摘要：量得到用量，重開容器之後次數還在', summary.code === 0 && /回答最久 [1-9]\d* 毫秒/.test(summary.text) && /自己結束 1 次、容器開過 [1-9]/.test(summary.text), summary.text);
  check('摘要問得到伺服器 K 線多快', attempt('logs', 'istock').text.includes('"cmd":"bar-times"') && summary.text.includes('沒有人打開 K 線'), summary.text);
  check('builder 的記錄有上限', inspect('istock-builder').HostConfig.LogConfig.Config['max-size'] === '5m', JSON.stringify(inspect('istock-builder').HostConfig.LogConfig));
  check('builder 只打包過一次', attempt('logs', 'istock-builder').text.split('開始打包').length === 2);
  check('builder 做完只留結果，重開過（沒有程序留下來）', sh('istock-builder', 'ls -A /build').text === `done.json\nresult.json\nweb-${commit}.json` && inspect('istock-builder').RestartCount === 1, sh('istock-builder', 'ls -A /build').text);
  const builderAt = Date.now();
  docker('stop', '-t', '10', 'istock-builder');
  check('builder 停得下來', inspect('istock-builder').State.ExitCode === 0 && Date.now() - builderAt < 8000, `${inspect('istock-builder').State.ExitCode}`);
  await checkSwitch();
}

/** 試跑完重新上傳：換成檔裡寫的真行情。假資料清掉，還沒放金鑰也開得起來，等人放。 */
async function checkSwitch() {
  userdata(setting('試跑的'));
  delete environment.ISTOCK_SOURCE;
  deploy();
  await until('換成真的行情', 180_000, serverIs('開著'));
  const status = command('status').text;
  check('換成真的行情：說得出來，試跑的資料不在了，試跑的摘要還看得到', status.includes('行情：真的') && JSON.parse(userdata())[0] === null && command('summary', '--trial').text.includes('開著約'), `${status}｜${userdata()}`);
  const admin = command('admin', 'status');
  check('還沒放金鑰：伺服器開著，沒有連券商', admin.code === 0 && !admin.text.includes('只開模擬行情') && command('keys').text.includes('不准用'), admin.text);
  const daily = command('daily');
  // 還沒有金鑰，用量問不到：其他的照樣印。
  check('每天看的一次印完，有一項問不到也接著印', ['摘要', '到價提醒各段的時間', '行情中斷', '永豐今天的用量', '全市場 1 分 K', '帳務'].every((title) => daily.text.includes(`— ${title} —`)) && !daily.text.includes('不認得的指令'), daily.text);
  // 反過來：真的資料夾誤傳了模擬行情的安裝檔。
  userdata(setting('真的'));
  environment.ISTOCK_SOURCE = 'sim';
  deploy();
  await until('說資料對不上', 60_000, () => command('status').text.includes('不能拿來跑模擬行情'));
  const start = command('start');
  await nap((BOOT_WAIT + 3) * 1000);
  check('真的資料換成模擬行情：不開，按開始也不開，資料沒有動', start.code === 1 && start.text.includes('不能拿來跑模擬行情') && serverIs('關著')() && JSON.parse(userdata())[0] === '真的', `${start.text}｜${command('status').text}｜${userdata()}`);
  delete environment.ISTOCK_SOURCE;
  deploy();
  await until('改回真的行情', 120_000, serverIs('開著'));
  check('改回來就照原本的開，資料還在', JSON.parse(userdata())[0] === '真的', userdata());
}

/** 使用者的資料庫裡的東西：看換版、換回來之後在不在。write 是另外要寫的 SQL。 */
const userdata = (write = '') => attempt('exec', 'istock', 'node', '-e', `const db = new (require('node:sqlite').DatabaseSync)('/data/userdata.sqlite'); db.exec(${JSON.stringify(write)});
  console.log(JSON.stringify([db.prepare("SELECT value FROM setting WHERE key = 'check'").get()?.value, db.prepare("SELECT value FROM meta WHERE key = 'format'").get().value]))`).text;
const setting = (value) => `INSERT OR REPLACE INTO setting VALUES ('check', '${value}', 0)`;
const versions = () => sh('istock', 'ls -A /app/versions').text.split('\n').sort().join();
const starts = () => attempt('logs', 'istock').text.split('開始，版本').length - 1;

/** 記著要用哪一版的檔；容器剛好在重開、讀不到時是空的。 */
const launched = () => { try { return JSON.parse(sh('istock', 'cat /app/launch.json').text); } catch { return {}; } };

/** 更新：裝不起來的不換；換過去開不起來的自己換回來；好的換過去、說開好了。 */
async function checkUpdate() {
  await until('安裝之後', 10_000, serverIs('開著'));
  // 換版時資料要留著的東西。
  command('stop');
  userdata(setting('換版前'));
  command('start');
  await until('再開起來', 120_000, serverIs('開著'));
  const [, format] = JSON.parse(userdata());
  const pid = serverPid();

  const same = await update();
  check('已經是最新的就不動', same.code === 0 && same.text.includes('已經是最新的版本'), same.text);
  const refused = async (name, version, why) => {
    latest = version;
    const { code, text } = await update();
    check(`${name}：說沒有成功，現在這一版照跑、沒有留下東西`, code !== 0 && why.test(text) && serverPid() === pid && versions() === commit && serverIs('開著')(), `${code}｜${text}｜${versions()}`);
  };
  cut = 'c'.repeat(40);
  await refused('下載到一半斷線', cut, /沒有成功/);
  await refused('外部套件的雜湊不對', changed({ 'pnpm-lock.yaml': (text) => text.replace(/(zod@[\d.]+:\n\s+resolution: \{integrity: sha512-)..../, '$1AAAA') }), /沒有成功/);
  await refused('網頁打包失敗', changed({ 'apps/web/vite.config.ts': (text) => `throw new Error('壞了');\n${text}` }), /沒有成功/);

  /** 換成開不起來的一版：容器重開兩次之後自己換回來。 */
  const comesBack = async (name, version, more = () => true, first = () => {}) => {
    latest = version;
    const before = starts();
    const { code, text } = await update();
    if (code !== 0) { check(name, false, text); return; }
    await first();
    await until(`${name}：換回來`, 180_000, () => command('status').text.includes(`上一次換成 ${version.slice(0, 7)} 沒有開好`) && serverIs('開著')());
    const logs = attempt('logs', 'istock').text;
    const tries = logs.split(`開始，版本 ${version.slice(0, 7)}`).length - 1;
    check(`${name}：試兩次之後換回上一版，開得起來`, command('status').text.includes(`版本：${commit.slice(0, 7)}`) && versions() === commit && more(tries), `試了 ${tries} 次，管家開過 ${before}→${starts()} 次｜${versions()}｜${userdata()}`);
  };
  await comesBack('新版的伺服器一開就當掉', changed({ 'apps/server/src/main.ts': (text) => `throw new Error('壞了');\n${text}` }), (tries) => tries === 2 && userdata() === JSON.stringify(['換版前', format]) && command('status').text.includes('伺服器開了又自己結束'));
  // 管家自己壞掉，而且壞掉之前已經把資料的格式升級、改過內容。
  const breaks = `import { DatabaseSync } from 'node:sqlite';
const broken = new DatabaseSync('/data/userdata.sqlite');
broken.exec("UPDATE meta SET value = '${Number(format) + 1}' WHERE key = 'format'; ${setting('新版改的')}");
broken.close();
// 連備份都弄壞：先還原不了。
(await import('node:child_process')).execFileSync('sh', ['-c', 'for d in /data/update-backups/*/; do [ ! -e $d/formats.json ] || mv $d/formats.json $d/hidden; done']);
throw new Error('壞了');
`;
  await comesBack('資料格式升級之後管家自己壞掉', changed({ 'apps/server/src/platform/linux/manager/main.ts': (text) => breaks + text }), (tries) => tries === 0 && userdata() === JSON.stringify(['換版前', format]) && attempt('logs', 'istock').text.includes('還原：userdata.sqlite'), async () => {
    await until('換回來、還原不了', 120_000, () => command('status').text.includes('資料還原不了'));
    command('start');
    await nap(3000);
    check('還原不了時按開始也不開：不拿舊版開升級過的資料', serverIs('關著')(), command('status').text);
    sh('istock', 'for d in /data/update-backups/*/; do mv $d/hidden $d/formats.json; done');
  });

  // 伺服器關著時換版：管家好好的，等到開伺服器時（開的當下、開之前對時鐘時）才壞掉。
  for (const [when, file, from, to] of [
    ['開伺服器時', 'supervisor.ts', 'function launch(): void {', 'function launch(): void { process.exit(7);'],
    ['對時鐘時', 'clock.ts', 'export async function waitForClock(', 'export async function waitForClock(..._: unknown[]) { process.exit(7); }\nexport async function unused('],
  ]) {
    command('stop');
    const later = changed({ [`apps/server/src/platform/linux/manager/${file}`]: (text) => text.replace(from, to) });
    latest = later;
    await update();
    await until('關著換成新版', 60_000, () => command('status').text.includes(`版本：${later.slice(0, 7)}`) && command('status').text.includes('剛換成新版'));
    await nap(3000);
    check('關著時換版：維持關著，等開了才知道好不好', serverIs('關著')() && launched().unproven && launched().trial === undefined, sh('istock', 'cat /app/launch.json').text);
    command('start');
    await until('換回來', 120_000, () => command('status').text.includes(`上一次換成 ${later.slice(0, 7)} 沒有開好`) && serverIs('開著')());
    check(`${when}管家壞掉：也換回上一版`, versions() === commit && userdata() === JSON.stringify(['換版前', format]), versions());
  }

  const good = changed({ 'AGENTS.md': (text) => `${text}\n新的一版\n` });
  latest = good;
  const { code, text } = await update();
  check('更新：說裝好了、要換過去', code === 0 && text.includes(good.slice(0, 7)), text);
  await until('換成新版', 120_000, () => command('status').text.includes(`版本：${good.slice(0, 7)}`) && serverIs('開著')());
  check('還沒確定開得好時寫得出來、不收下一次更新', command('status').text.includes('剛換成新版') && (await update()).text.includes('還在確定'), command('status').text);
  check('換版重開的不用再等、再對時鐘', !attempt('logs', 'istock').text.split(`開始，版本 ${good.slice(0, 7)}`)[1].split('伺服器好了')[0].includes('秒後開伺服器'));
  // 試的時候停容器幾次都不算它開不好。
  for (let i = 0; i < 3; i++) {
    docker('restart', '-t', '90', 'istock');
    await until('重開之後', 60_000, () => serverIs('開著')());
  }
  check('試的時候使用者停容器三次：不算它開不好', launched().trial === 1 && command('status').text.includes(`版本：${good.slice(0, 7)}`), JSON.stringify(launched()));
  // 太久沒說開好（pid1.sh 送的訊號）：伺服器先停好，算一次。
  sh('istock', "kill -USR2 $(cat /proc/1/task/1/children)");
  await until('算一次、再試', 60_000, () => launched().trial === 2 && serverIs('開著')());
  check('被當成停住時先把伺服器停好', attempt('logs', '--tail', '40', 'istock').text.split('開始，版本')[0].includes('server.stopped'));
  await until('新版說開好了', 180_000, () => serverIs('開著')() && !command('status').text.includes('剛換成新版'));
  check('換成新版、開好了，留兩版，資料都在', command('status').text.includes(`版本：${good.slice(0, 7)}`) && versions() === [commit, good].sort().join() && userdata() === JSON.stringify(['換版前', format]), `${versions()}｜${userdata()}`);

  // 待命；開機等待。
  check('待命停得下來', command('standby').code === 0 && serverIs('關著')());
  docker('restart', '-t', '90', 'istock');
  await until('管家回來', 60_000, () => command('status').code === 0);
  await nap((BOOT_WAIT + 3) * 1000);
  check('重開後維持待命', serverIs('關著')() && command('status').text.includes('待命'), command('status').text);
  command('start');
  await until('再開起來', 120_000, serverIs('開著'));
  docker('kill', 'istock');
  docker('start', 'istock');
  await until('管家回來', 60_000, () => command('status').code === 0);
  check('重開後先等一下才開伺服器', command('status').text.includes('剛開機') && serverIs('關著')(), command('status').text);
  await until('等完自己開起來', 120_000, serverIs('開著'));
}

try {
  const started = Date.now();
  deploy();
  await until('伺服器開起來', 20 * 60_000, () => {
    if (attempt('logs', 'istock').text.includes('還沒裝好')) throw new Error('沒有裝好');
    return serverIs('開著')();
  });
  console.log(`第一次安裝到伺服器開好：${Math.round((Date.now() - started) / 1000)} 秒`);
  await (part === 'install' ? checkInstall() : checkUpdate());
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
