// `shioaji` 程式的哨兵測試（docs/tasks/skeleton.md 6b、6-7）：只在 GitHub 的 Windows 執行機上跑（.github/workflows/probes.yml）。
// 用自編的假金鑰（哨兵）啟動鎖定版本的程式，Windows 防火牆擋掉它對外的連線（不讓它真的連到永豐），然後：
// - 在它的標準輸出、標準錯誤、SJ_LOG_DIR、SJ_HOME_PATH、工作資料夾與暫存資料夾裡找哨兵（原樣、base64、網址編碼），每一處記找到幾個；
// - 記下它在沒登入時給不給 /openapi.json、/api/v1/health、/api/v1/info，--auth 擋不擋沒帶認證的 HTTP 與 SSE，帶別的網站的 Origin 時怎樣；
// - /openapi.json 拿得到就存下來（給假的 shioaji 核對；只有路徑與欄位的名稱、型別），印出摘要。
// 印出來的只有通過與否、數字、狀態碼與欄位的名稱：執行機的 log 是公開的；哨兵是每次隨機產生的假值。
// 用法：node tools/probes/shioaji/sentinel.mjs <輸出的資料夾>
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ensureBinary } from '../../../adapters/sinopac/src/binary.ts';
import { SHIOAJI_PINS } from '../../../adapters/sinopac/src/pins.ts';

if (process.platform !== 'win32') {
  console.error('只在 Windows 的執行機上跑（要用 Windows 防火牆擋對外的連線）');
  process.exit(2);
}
const out = resolve(process.argv[2] ?? 'shioaji-probe');
const base = join(process.env.RUNNER_TEMP ?? out, 'shioaji-sentinel');
const dirs = { bin: join(base, 'bin'), home: join(base, 'home'), logs: join(base, 'logs'), work: join(base, 'work'), temp: join(base, 'temp') };
for (const dir of [out, ...Object.values(dirs)]) mkdirSync(dir, { recursive: true });
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const result = { version: '1.8.0', steps: {} };
const step = (name, value) => { result.steps[name] = value; console.log(`${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`); };

const pin = SHIOAJI_PINS['win32-x64'];
const binary = await ensureBinary({ pin, dir: dirs.bin });
step('binary', binary.ok ? 'hash ok' : `refused (${binary.reason})`);
if (!binary.ok) process.exit(1);

// 防火牆：這支程式往外的連線一律擋（往 127.0.0.1 的不算對外，照樣通）。
const rule = 'istock-shioaji-sentinel';
const fw = spawnSync(join(system32, 'netsh.exe'), ['advfirewall', 'firewall', 'add', 'rule', `name=${rule}`, 'dir=out', 'action=block', `program=${binary.path}`, 'enable=yes'], { encoding: 'utf8' });
step('firewall', fw.status === 0 ? 'outbound blocked' : `failed (${fw.status})`);
if (fw.status !== 0) process.exit(1);

const sentinel = { key: `ISTOCKSENTINELKEY${randomBytes(12).toString('hex')}`, secret: `ISTOCKSENTINELSEC${randomBytes(12).toString('hex')}` };
const port = 18000 + Math.floor(Math.random() * 1000);
const origin = `http://127.0.0.1:${port}`;
const env = {
  SJ_API_KEY: sentinel.key, SJ_SEC_KEY: sentinel.secret,
  SJ_HTTP_ADDR: `127.0.0.1:${port}`, SJ_HTTP_AUTH: 'true', SJ_HTTP_CORS: 'false', SJ_PRODUCTION: 'false',
  SJ_LOG_DIR: dirs.logs, SJ_HOME_PATH: dirs.home, SJ_AGENT_HARNESS: 'false',
  SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', TEMP: dirs.temp, TMP: dirs.temp,
};
const stdout = [];
const stderr = [];
const child = spawn(binary.path, ['server', 'start', '--auth', '--no-open'], { cwd: dirs.work, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
child.stdout.on('data', (chunk) => stdout.push(chunk));
child.stderr.on('data', (chunk) => stderr.push(chunk));
let exited;
child.on('exit', (code) => { exited = code; });

const auth = { Authorization: `Bearer ${sentinel.key}:${sentinel.secret}` };
const request = async (path, headers = {}, ms = 5_000) => {
  try {
    const response = await fetch(`${origin}${path}`, { headers, signal: AbortSignal.timeout(ms) });
    const type = response.headers.get('content-type') ?? '';
    const sse = type.includes('text/event-stream');
    const body = sse ? '' : await response.text();
    return { status: response.status, type: type.split(';')[0], body, cors: response.headers.get('access-control-allow-origin') !== null };
  } catch (error) {
    return { status: 0, error: error?.name ?? 'error' };
  }
};

// 等它聽起來（最多 60 秒）。
let healthy = false;
for (let i = 0; i < 120 && exited === undefined; i++) {
  const health = await request('/api/v1/health', {}, 1_000);
  if (health.status > 0) { healthy = true; break; }
  await new Promise((r) => setTimeout(r, 500));
}
step('listening', healthy ? 'yes' : `no (exited ${exited ?? 'still running'})`);

const shape = (text) => {
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return typeof value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v]));
  } catch { return 'not json'; }
};
if (healthy) {
  const health = await request('/api/v1/health');
  step('health (no auth)', { status: health.status, shape: shape(health.body) });
  const info = await request('/api/v1/info');
  const infoValue = (() => { try { return JSON.parse(info.body); } catch { return undefined; } })();
  step('info (no auth)', { status: info.status, shape: shape(info.body), simulation: infoValue?.simulation });
  const openNoAuth = await request('/openapi.json');
  step('openapi (no auth)', { status: openNoAuth.status });
  const open = openNoAuth.status === 200 ? openNoAuth : await request('/openapi.json', auth);
  step('openapi (auth)', { status: open.status, bytes: open.body?.length ?? 0 });
  if (open.status === 200) {
    writeFileSync(join(out, 'openapi.json'), open.body);
    // 整份印出來（gzip 再 base64）：程式本身的公開介面說明，沒有金鑰；雲端從 CI 的 log 拿回去核對假的 shioaji。
    console.log(`OPENAPI-GZIP-BASE64 ${gzipSync(open.body).toString('base64')}`);
  }
  step('usage (no auth)', { status: (await request('/api/v1/auth/usage')).status });
  step('usage (auth)', { status: (await request('/api/v1/auth/usage', auth)).status });
  step('snapshots GET (no auth)', { status: (await request('/api/v1/data/snapshots')).status });
  step('stream (no auth)', { status: (await request('/api/v1/stream/data', {}, 3_000)).status });
  const foreign = await request('/api/v1/auth/usage', { ...auth, Origin: 'https://example.com' });
  step('usage (auth, other Origin)', { status: foreign.status, corsHeader: foreign.cors });
  const docs = await request('/docs');
  step('docs page (no auth)', { status: docs.status });
}

// 停掉：先請它自己停，再整棵程序樹結束。
spawnSync(binary.path, ['server', 'stop'], { cwd: dirs.work, env, timeout: 15_000, windowsHide: true });
spawnSync(join(system32, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
await new Promise((r) => setTimeout(r, 1_000));

// 找哨兵：原樣、base64（金鑰、密鑰各自，與「金鑰:密鑰」）、網址編碼。
const needles = [];
for (const value of [sentinel.key, sentinel.secret, `${sentinel.key}:${sentinel.secret}`]) {
  needles.push(value, Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url'), encodeURIComponent(value));
}
const count = (data) => {
  const text = data.toString('latin1');
  const wide = data.toString('utf16le');
  let n = 0;
  for (const needle of new Set(needles)) {
    for (const hay of [text, wide]) { let at = hay.indexOf(needle); while (at >= 0) { n++; at = hay.indexOf(needle, at + 1); } }
  }
  return n;
};
const scanDir = (dir) => {
  let files = 0;
  let found = 0;
  let unreadable = 0;
  const walk = (d) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { unreadable++; return; }
    for (const entry of entries) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      files++;
      try { if (statSync(path).size < 200_000_000) found += count(readFileSync(path)); } catch { unreadable++; }
    }
  };
  walk(dir);
  return { files, found, unreadable };
};
step('sentinel stdout', { found: count(Buffer.concat(stdout)) });
step('sentinel stderr', { found: count(Buffer.concat(stderr)) });
for (const name of ['logs', 'home', 'work', 'temp']) step(`sentinel ${name}`, scanDir(dirs[name]));
step('env file in work dir', readdirSync(dirs.work).some((name) => name === '.env') ? 'yes' : 'no');

// 它為什麼停下來：輸出與 log 的最後幾行（哨兵換成記號；這裡的值都是假的，執行機用完就丟）。
const redact = (text) => {
  let outText = text;
  for (const needle of new Set(needles)) outText = outText.split(needle).join('<SENTINEL>');
  return outText.split(/\r?\n/).filter(Boolean).slice(-25).join('\n');
};
console.log(`--- stdout ---\n${redact(Buffer.concat(stdout).toString('utf8'))}`);
console.log(`--- stderr ---\n${redact(Buffer.concat(stderr).toString('utf8'))}`);
for (const name of readdirSync(dirs.logs)) {
  try { console.log(`--- log ---\n${redact(readFileSync(join(dirs.logs, name), 'utf8'))}`); } catch { /* 讀不到 */ }
}

// 第二次：不給金鑰、不加 --auth，只看沒登入時它聽不聽、給不給 /openapi.json（給的話存下來）。
if (!healthy) {
  const plain = { ...env, SJ_HTTP_AUTH: 'false' };
  delete plain.SJ_API_KEY;
  delete plain.SJ_SEC_KEY;
  const second = spawn(binary.path, ['server', 'start', '--no-open'], { cwd: dirs.work, env: plain, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const out2 = [];
  second.stdout.on('data', (c) => out2.push(c));
  second.stderr.on('data', (c) => out2.push(c));
  let exited2;
  second.on('exit', (code) => { exited2 = code; });
  let up = false;
  for (let i = 0; i < 60 && exited2 === undefined; i++) {
    if ((await request('/api/v1/health', {}, 1_000)).status > 0) { up = true; break; }
    await new Promise((r) => setTimeout(r, 500));
  }
  step('without keys: listening', up ? 'yes' : `no (exited ${exited2 ?? 'still running'})`);
  if (up) {
    const info = await request('/api/v1/info');
    step('without keys: info', { status: info.status, shape: shape(info.body) });
    const open = await request('/openapi.json');
    step('without keys: openapi', { status: open.status, bytes: open.body?.length ?? 0 });
    if (open.status === 200) {
      writeFileSync(join(out, 'openapi.json'), open.body);
      console.log(`OPENAPI-GZIP-BASE64 ${gzipSync(open.body).toString('base64')}`);
    }
  }
  spawnSync(join(system32, 'taskkill.exe'), ['/PID', String(second.pid), '/T', '/F'], { windowsHide: true });
  console.log(`--- second run output ---\n${redact(Buffer.concat(out2).toString('utf8'))}`);
}
spawnSync(join(system32, 'netsh.exe'), ['advfirewall', 'firewall', 'delete', 'rule', `name=${rule}`]);

writeFileSync(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
console.log('done');
