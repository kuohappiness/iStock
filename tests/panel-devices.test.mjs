// tools/panel-devices.mjs（控制面板的「裝置」頁，經 installer/istock-devices.cmd）：產生配對碼、裝置清單、撤銷。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NAME_MAX, ago, cleanName, decodeName, readableError, run, shapeDevices } from '../tools/panel-devices.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.UTC(2026, 11, 12, 1, 0, 0);
const MIN = 60_000;
const ID = '0123456789abcdef01';
/** 伺服器給的時間是微秒（apps/server/src/server.ts 的 systemNow）。 */
const us = (ms) => ms * 1000;

/** 假的 admin-cli：記下參數，回傳給定的結果。 */
function fakeCapture(answer) {
  const calls = [];
  return { calls, capture: (cmd, args) => { calls.push(args); return answer; } };
}
const opts = (capture) => ({ capture, now: NOW, read: () => { throw new Error('沒有服務設定'); }, env: { ProgramData: 'C:\\ProgramData' } });

test('pair：經 admin-cli 的 --json 拿配對碼（到期時間是微秒），回傳碼、剩幾秒與拿到的時間；資料夾用服務的預設', () => {
  const fake = fakeCapture({ code: 0, stdout: `${JSON.stringify({ code: 'K7MP4QRW', expiresAt: us(NOW + 5 * MIN) })}\n`, stderr: '' });
  const answer = run(['pair'], opts(fake.capture));
  assert.equal(answer.ok, true);
  assert.equal(answer.result.code, 'K7MP4QRW');
  assert.equal(answer.result.seconds, 300);
  assert.equal(answer.result.issued, NOW);
  const later = fakeCapture({ code: 0, stdout: JSON.stringify({ code: 'K7MP4QRW', expiresAt: us(NOW + 287_400) }), stderr: '' });
  assert.equal(run(['pair'], opts(later.capture)).result.seconds, 287);
  const gone = fakeCapture({ code: 0, stdout: JSON.stringify({ code: 'K7MP4QRW', expiresAt: us(NOW - 1000) }), stderr: '' });
  assert.equal(run(['pair'], opts(gone.capture)).result.seconds, 0, '過期的不給負數');
  const args = fake.calls[0];
  assert.ok(args[0].endsWith('admin-cli.ts'));
  assert.deepEqual(args.slice(1, 3), ['pair', '--json']);
  assert.equal(args[args.indexOf('--data-dir') + 1], 'C:\\ProgramData\\iStock\\data\\istock');
});

test('--service 與 --data-dir：照給的；服務名稱不對就不跑', () => {
  const fake = fakeCapture({ code: 0, stdout: '[]', stderr: '' });
  run(['devices', '--service', 'istock-test', '--data-dir', 'D:\\data'], opts(fake.capture));
  assert.equal(fake.calls[0].at(-1), 'D:\\data');
  assert.deepEqual(run(['devices', 'extra'], opts(fake.capture)), { ok: false, error: '不認得的指令' }, '多的參數不收');
  assert.deepEqual(run(['revoke', ID, 'extra'], opts(fake.capture)), { ok: false, error: '不認得的指令' }, '撤銷也不收多的參數');
  const bad = run(['devices', '--service', 'other'], opts(fake.capture));
  assert.deepEqual(bad, { ok: false, error: '服務名稱不對' });
  assert.equal(fake.calls.length, 1);
});

test('devices：還能用的在前、最近連線的在前；撤銷過的只算台數', () => {
  const list = [
    { id: 'a'.repeat(18), label: 'iPad Safari', createdAt: us(NOW - 3 * 24 * 60 * MIN), lastSeenAt: us(NOW - 90 * MIN), revoked: false },
    { id: 'b'.repeat(18), label: 'iPhone 主畫面 App', createdAt: us(NOW - 24 * 60 * MIN), lastSeenAt: us(NOW - 30_000), revoked: false },
    { id: 'c'.repeat(18), label: 'iPhone Safari', createdAt: us(NOW - 5 * 24 * 60 * MIN), lastSeenAt: null, revoked: true },
  ];
  const fake = fakeCapture({ code: 0, stdout: JSON.stringify(list), stderr: '' });
  const answer = run(['devices'], opts(fake.capture));
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.result.devices.map((d) => [d.label, d.lastSeen]), [['iPhone 主畫面 App', '剛剛'], ['iPad Safari', '1 小時前']]);
  assert.equal(answer.result.revoked, 1);
  assert.match(answer.result.devices[0].paired, /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/);
  assert.equal(answer.result.devices[0].pairedMs, NOW - 24 * 60 * MIN, '配對時間換成毫秒');
  const d = new Date(NOW - 24 * 60 * MIN);
  assert.ok(answer.result.devices[0].paired.startsWith(`${d.getMonth() + 1}/${d.getDate()} `), '日期是本機時間的那一天');
  assert.deepEqual(shapeDevices([], NOW), { devices: [], revoked: 0 });
});

test('ago：剛剛、幾分鐘、幾小時，超過一天寫日期；沒有連線過寫「—」', () => {
  assert.equal(ago(NOW - 10_000, NOW), '剛剛');
  assert.equal(ago(NOW - 5 * MIN, NOW), '5 分鐘前');
  assert.equal(ago(NOW - 5 * 60 * MIN, NOW), '5 小時前');
  assert.match(ago(NOW - 2 * 24 * 60 * MIN, NOW), /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/);
  assert.equal(ago(null, NOW), '—');
});

test('revoke：只收 18 個十六進位字的裝置代號，照傳給 admin-cli', () => {
  const fake = fakeCapture({ code: 0, stdout: '{"revoked":1}', stderr: '' });
  assert.deepEqual(run(['revoke', ID], opts(fake.capture)), { ok: true, result: { revoked: 1 } });
  assert.deepEqual(fake.calls[0].slice(1, 4), ['revoke', ID, '--json']);
  for (const id of ['', 'ABCDEF0123456789AB', '0123', `${ID}&calc`, '--data-dir']) {
    assert.equal(run(['revoke', id], opts(fake.capture)).ok, false, id);
  }
  assert.equal(run(['revoke'], opts(fake.capture)).ok, false, '沒給代號');
  assert.equal(run(['pair', ID], opts(fake.capture)).ok, false, 'pair 不收代號');
  assert.equal(run(['set-host'], opts(fake.capture)).ok, false, '只做這四個指令');
  assert.equal(fake.calls.length, 1);
});

/** 名字經命令列傳時的寫法（面板也是這樣編）。 */
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64url');

test('rename：名字存在這個帳號的 %APPDATA%\\iStock\\device-names.json，不叫 admin-cli；devices 帶上名字；清空就拿掉；撤銷時一起刪', () => {
  const appData = mkdtempSync(join(tmpdir(), 'istock-names-'));
  try {
    const file = join(appData, 'iStock', 'device-names.json');
    const fake = fakeCapture({ code: 0, stdout: '{"revoked":1}', stderr: '' });
    const o = { ...opts(fake.capture), env: { ProgramData: 'C:\\ProgramData', APPDATA: appData } };
    assert.deepEqual(run(['rename', ID, b64('  我的\tiPhone  ')], o), { ok: true, result: { name: '我的 iPhone' } });
    assert.equal(fake.calls.length, 0, '改名不用伺服器');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, names: { [ID]: '我的 iPhone' } });
    assert.ok(!existsSync(`${file}.tmp`));
    const other = 'b'.repeat(18);
    run(['rename', other, b64('平板')], o);
    const list = fakeCapture({ code: 0, stdout: JSON.stringify([
      { id: ID, label: 'iPhone 主畫面 App', createdAt: us(NOW - MIN), lastSeenAt: us(NOW - MIN), revoked: false },
      { id: 'c'.repeat(18), label: 'iPhone 主畫面 App', createdAt: us(NOW - 2 * MIN), lastSeenAt: us(NOW - 2 * MIN), revoked: false },
    ]), stderr: '' });
    const devices = run(['devices'], { ...o, capture: list.capture });
    assert.deepEqual(devices.result.devices.map((d) => [d.label, d.name]), [['iPhone 主畫面 App', '我的 iPhone'], ['iPhone 主畫面 App', '']]);
    // 清空：拿掉那一台
    assert.deepEqual(run(['rename', other, b64('   ')], o), { ok: true, result: { name: '' } });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).names, { [ID]: '我的 iPhone' });
    // 面板清空名字時不送名字（cmd.exe 會吃掉空參數）：一樣是拿掉
    run(['rename', other, b64('平板')], o);
    assert.deepEqual(run(['rename', other, '--service', 'istock'], o), { ok: true, result: { name: '' } });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).names, { [ID]: '我的 iPhone' });
    // 撤銷：名字跟著刪
    assert.equal(run(['revoke', ID], o).ok, true);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).names, {});
    // 壞掉的檔當沒有；不合格的項目不收
    writeFileSync(file, '{not json');
    assert.equal(run(['devices'], { ...o, capture: list.capture }).result.devices[0].name, '');
    writeFileSync(file, JSON.stringify({ version: 1, names: { [ID]: 'ok', NOTHEX: 'x', ['d'.repeat(18)]: 5 } }));
    assert.equal(run(['devices'], { ...o, capture: list.capture }).result.devices[0].name, 'ok');
    // 伺服器標成撤銷的（例如用 istock-admin 撤銷的）：讀清單時名字順手刪掉；清單裡沒有的（可能是別的服務的）留著
    run(['rename', 'e'.repeat(18), b64('舊的')], o);
    run(['rename', 'f'.repeat(18), b64('別的服務')], o);
    const withRevoked = fakeCapture({ code: 0, stdout: JSON.stringify([
      { id: ID, label: 'iPhone 主畫面 App', createdAt: us(NOW - MIN), lastSeenAt: us(NOW - MIN), revoked: false },
      { id: 'e'.repeat(18), label: 'iPad Safari', createdAt: us(NOW - 3 * MIN), lastSeenAt: null, revoked: true },
    ]), stderr: '' });
    run(['devices'], { ...o, capture: withRevoked.capture });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).names, { [ID]: 'ok', ['f'.repeat(18)]: '別的服務' });
    // 沒有 APPDATA：改名說清楚，列清單照常
    assert.equal(run(['rename', ID, b64('x')], opts(fake.capture)).error, '找不到存名字的資料夾');
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('rename 的參數：代號要合格；名字只收 base64url（cmd.exe 的特殊字元進不來）、要是 UTF-8；整理掉控制字元、最多 20 個字', () => {
  const fake = fakeCapture({ code: 0, stdout: '', stderr: '' });
  const appData = mkdtempSync(join(tmpdir(), 'istock-names-'));
  try {
    const o = { ...opts(fake.capture), env: { APPDATA: appData } };
    for (const args of [['rename'], ['rename', 'XYZ', b64('a')], ['rename', ID, 'a&calc'], ['rename', ID, 'a b'], ['rename', ID, 'YQ=='], ['rename', ID, '_-8'], ['rename', ID, b64('a'), 'extra']]) {
      assert.equal(run(args, o).ok, false, args.join(' '));
    }
    assert.equal(fake.calls.length, 0);
    assert.equal(cleanName('a\u0000b\u200bc\nd'), 'abc d');
    for (const text of ['a \u200b b', ' x\u0007\t\u0007y ', '\u200b', 'a\u2028b']) assert.equal(cleanName(cleanName(text)), cleanName(text), `整理兩次一樣：${JSON.stringify(text)}`);
    assert.equal([...cleanName('字'.repeat(30))].length, NAME_MAX);
    assert.equal(cleanName('😀'.repeat(25)), '😀'.repeat(NAME_MAX), '不切到半個字');
    assert.equal(decodeName(b64('備用 iPhone')), '備用 iPhone');
    assert.equal(decodeName('x'.repeat(201)), undefined, '太長');
    assert.equal(run(['rename', ID, b64('字'.repeat(30))], o).result.name, '字'.repeat(NAME_MAX));
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('admin-cli 失敗：回它印的第一行錯誤；像路徑或堆疊的不轉；看不懂的回應不當成功', () => {
  assert.equal(readableError(1, '資料夾不能用：資料夾要寫完整的路徑\n'), '資料夾不能用：資料夾要寫完整的路徑');
  for (const line of ['file:///C:/Users/someone/istock/apps/server/src/admin-cli.ts:12', 'node:internal/modules/run_main:123', 'Error: EACCES C:\\Users\\someone\\x', '    at main (/home/someone/istock/x.ts:1:1)']) {
    assert.equal(readableError(1, `${line}\n`), '伺服器沒有回應（代碼 1）', line);
  }
  assert.equal(readableError(13, '資料夾不能用\n'), '伺服器沒有回應（代碼 13）', '不是 admin-cli 自己的結束代碼');
  const down = run(['pair'], opts(fakeCapture({ code: 1, stdout: '', stderr: '伺服器沒在跑（找不到管理通道的通行碼），或這個帳號讀不到它\n' }).capture));
  assert.deepEqual(down, { ok: false, error: '伺服器沒在跑（找不到管理通道的通行碼），或這個帳號讀不到它' });
  assert.equal(run(['pair'], opts(fakeCapture({ code: 1, stdout: '', stderr: '' }).capture)).error, '伺服器沒有回應（代碼 1）');
  assert.equal(run(['pair'], opts(fakeCapture({ code: 0, stdout: 'not json', stderr: '' }).capture)).ok, false);
  assert.equal(run(['pair'], opts(fakeCapture({ code: 0, stdout: '{"code":5}', stderr: '' }).capture)).ok, false);
  assert.equal(run(['devices'], opts(fakeCapture({ code: 0, stdout: '{}', stderr: '' }).capture)).ok, false);
});

test('直接執行：印一行 JSON；伺服器沒在跑時 ok 是 false、結束代碼 1', () => {
  const dir = join(REPO, 'no-such-data-dir-for-test');
  const result = spawnSync(process.execPath, [join(REPO, 'tools', 'panel-devices.mjs'), 'devices', '--data-dir', dir], { cwd: REPO, encoding: 'utf8', timeout: 60_000 });
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1, result.stdout);
  const answer = JSON.parse(lines[0]);
  assert.equal(answer.ok, false);
  assert.ok(!answer.error.includes(dir), '不印路徑');
  assert.equal(result.status, 1);
});

const windowsOnly = { skip: process.platform !== 'win32' && '只在 Windows 跑' };

test('installer/istock-devices.cmd：接上固定版本的 Node、跑到 tools/panel-devices.mjs，只印一行 JSON', windowsOnly, () => {
  const result = spawnSync('cmd.exe', ['/d', '/c', join(REPO, 'installer', 'istock-devices.cmd'), 'devices', '--service', 'istock-not-installed'], { cwd: REPO, encoding: 'utf8', timeout: 120_000 });
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `${result.stdout}\n${result.stderr}`);
  assert.equal(JSON.parse(lines[0]).ok, false, result.stdout);
  assert.equal(result.status, 1);
});
